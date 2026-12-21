/**
 * Luồng gửi từ vựng / thành ngữ / câu dịch và chấm bài dịch.
 * Dùng chung cho lệnh (/vocab, /idiom, /translate, /more) và cron.
 */
import type { Api } from "grammy";
import { ClaudeError, enrichVocab, gradeTranslation } from "./claude";
import { type DailyPlan, type Env, loadConfig } from "./env";
import {
  answerBlock,
  answerKeyboard,
  drillCard,
  drillKeyboard,
  esc,
  expressionCard,
  expressionKeyboard,
  gradeCard,
  vocabCard,
  vocabKeyboard,
} from "./format";
import { lastFinished } from "./quiz";
import * as repo from "./repo";
import { addLocalDays, isoWeekLabel, isoWeekStart, localDayStartUtc, localTime, utcOffsetMinutes } from "./time";

export const AWAITING_TRANSLATION = "awaiting_translation";
const TRANSLATION_TTL_HOURS = 12;

export interface DeliverOptions {
  trigger: "schedule" | "command";
  slot?: string | null;
  /** Bỏ qua quota trong ngày (học thêm, hoặc cron đã tự tính quota). */
  force?: boolean;
  /** Từ vựng / thành ngữ: auto = mục đến hạn ôn trước rồi mục mới; review = chỉ mục đến hạn; new = chỉ mục mới. */
  mode?: "auto" | "review" | "new";
  /** Thời điểm gửi (cron truyền thời điểm theo lịch; mặc định là bây giờ). */
  now?: Date;
  /** Từ vựng (cron): từ đang học chỉ gửi lại khi đã tới giờ nhắc; chưa tới thì trả "waiting". */
  onlyIfDue?: boolean;
}

export type DeliverResult =
  | { status: "sent"; isReview: boolean }
  | { status: "quota_reached"; quota: number }
  | { status: "empty" }
  | { status: "waiting" };

/** Số giờ chờ rồi nhắc lại mục chưa phản hồi (0 = tắt): giá trị bạn đặt qua /settings, không có thì mặc định. */
export async function getRemindHours(env: Env): Promise<{ hours: number; custom: boolean; defaults: number }> {
  const defaults = loadConfig(env).defaultRemindHours;
  return { ...(await repo.getRemindHours(env.DB, defaults)), defaults };
}

/** Kế hoạch ngày đang áp dụng: giá trị bạn đặt qua /settings, không có thì mặc định. */
export async function getPlan(env: Env): Promise<{ plan: DailyPlan; custom: Set<repo.PlanKey>; defaults: DailyPlan }> {
  const defaults = loadConfig(env).defaultPlan;
  const { plan, custom } = await repo.getDailyPlan(env.DB, defaults);
  return { plan, custom, defaults };
}

async function currentTopic(env: Env, now: Date): Promise<repo.Topic | null> {
  const config = loadConfig(env);
  const week = isoWeekLabel(localTime(now, config.timezone).date);
  return (await repo.getWeekTopic(env.DB, week))?.topic ?? null;
}

async function topicName(env: Env, topicId: number | null): Promise<string | undefined> {
  if (topicId === null) return undefined;
  return (await repo.getTopic(env.DB, topicId))?.name;
}

/** Lệnh gọi tay: đủ quota ngày thì hỏi trước (trừ khi force). */
async function quotaReached(env: Env, type: repo.PlanKey, localDate: string, opts: DeliverOptions): Promise<number | null> {
  if (opts.force) return null;
  const { plan } = await getPlan(env);
  const sent = await repo.countSentToday(env.DB, localDate, type);
  return sent >= plan[type] ? plan[type] : null;
}

// ------------------------------------------------------------------ từ vựng

/**
 * Từ vựng học từng từ một: còn từ đang học (gửi rồi, chưa bấm Đã nhớ) thì gửi lại từ đó (🔔 nhắc);
 * không còn thì gửi 1 từ mới theo chủ đề tuần. Không giới hạn số từ mỗi ngày.
 */
export async function deliverVocab(env: Env, api: Api, chatId: number, opts: DeliverOptions): Promise<DeliverResult> {
  const now = opts.now ?? new Date();
  const active = await repo.getActiveVocab(env.DB);
  if (active) {
    // next_review_at NULL = đã tắt nhắc (/settings remind 0): cron không gửi lại, chỉ /vocab mới gửi.
    if (opts.onlyIfDue && (active.next_review_at === null || active.next_review_at > repo.isoNow(now))) return { status: "waiting" };
    const { next_review_at: _, ...word } = active;
    await sendCard(env, api, chatId, { type: "vocab", item: word }, opts, true);
    return { status: "sent", isReview: true };
  }
  // Từ sai lúc ôn tuần được học lại trước từ mới.
  const relearn = await repo.pickRelearnVocab(env.DB);
  if (relearn) {
    await sendCard(env, api, chatId, { type: "vocab", item: relearn }, opts, true);
    return { status: "sent", isReview: true };
  }
  const topic = await currentTopic(env, now);
  let word = await repo.pickNewVocab(env.DB, topic?.id ?? null);
  if (!word) return { status: "empty" };

  // Từ lấy từ PDF chưa có ví dụ: nhờ Claude điền rồi lưu lại, lần sau khỏi gọi.
  if (!word.example_en && env.ANTHROPIC_API_KEY) {
    try {
      const extra = await enrichVocab(env, word.word, word.pos, word.meaning_vi);
      await repo.saveVocabEnrichment(env.DB, word.id, extra);
      word = { ...word, usage_note: word.usage_note || extra.usage_note, example_en: extra.example_en, example_vi: extra.example_vi };
    } catch (err) {
      console.warn("enrich failed", word.word, (err as Error).message);
    }
  }

  await sendCard(env, api, chatId, { type: "vocab", item: word }, opts, false);
  return { status: "sent", isReview: false };
}

type CardItem = { type: "vocab"; item: repo.Vocab } | { type: "expression"; item: repo.Expression };

/**
 * Gửi thẻ từ vựng / thành ngữ và ghi nhận. Mục đang chờ phản hồi (gửi rồi chưa bấm nút)
 * được đánh dấu 🔔 nhắc lại; mục đã phản hồi mà đến hạn là 🔁 ôn tập.
 */
async function sendCard(env: Env, api: Api, chatId: number, card: CardItem, opts: DeliverOptions, isReview: boolean): Promise<void> {
  const config = loadConfig(env);
  const now = opts.now ?? new Date();
  const local = localTime(now, config.timezone);
  const { item } = card;
  const review = await repo.getReview(env.DB, card.type, item.id);
  const isReminder = isReview && review?.status === "learning" && review.awaiting_since !== null;
  const fav = review?.is_favorite === 1;
  const cardOpts = { isReview: isReview && !isReminder, isReminder, topicName: await topicName(env, item.topic_id) };
  const msg =
    card.type === "vocab"
      ? await api.sendMessage(chatId, vocabCard(card.item, cardOpts), { parse_mode: "HTML", reply_markup: vocabKeyboard(item.id, fav) })
      : await api.sendMessage(chatId, expressionCard(card.item, cardOpts), {
          parse_mode: "HTML",
          reply_markup: expressionKeyboard(item.id, fav),
        });
  await repo.recordSend(
    env.DB,
    { itemType: card.type, itemId: item.id, localDate: local.date, slot: opts.slot ?? null, trigger: opts.trigger, isReview, messageId: msg.message_id },
    now,
    (await getRemindHours(env)).hours,
  );
}

/**
 * Gửi mục (từ vựng hoặc thành ngữ) đến hạn sớm nhất: lịch ôn tới hạn hoặc tới giờ nhắc lại.
 * awaitingOnly: chỉ nhắc mục chưa phản hồi.
 */
export async function deliverDue(
  env: Env,
  api: Api,
  chatId: number,
  opts: DeliverOptions & { awaitingOnly?: boolean },
): Promise<DeliverResult> {
  const now = opts.now ?? new Date();
  const due = await repo.pickDue(env.DB, repo.isoNow(now), { awaitingOnly: opts.awaitingOnly });
  if (!due) return { status: "empty" };
  return deliverItem(env, api, chatId, due.item_type, due.item_id, opts, true);
}

/** Gửi đúng một mục đã biết (vd bấm 📖 Học lại trong /saved). */
export async function deliverItem(
  env: Env,
  api: Api,
  chatId: number,
  type: "vocab" | "expression",
  id: number,
  opts: DeliverOptions,
  isReview = true,
): Promise<DeliverResult> {
  if (type === "vocab") {
    const v = await repo.getVocab(env.DB, id);
    if (!v) return { status: "empty" };
    await sendCard(env, api, chatId, { type, item: v }, opts, isReview);
  } else {
    const e = await repo.getExpression(env.DB, id);
    if (!e) return { status: "empty" };
    await sendCard(env, api, chatId, { type, item: e }, opts, isReview);
  }
  return { status: "sent", isReview };
}

// ------------------------------------------------------------------ thành ngữ

/** Thành ngữ: như từ vựng — mục đến hạn ôn / nhắc lại trước (không tính quota), rồi mục mới. */
export async function deliverExpression(env: Env, api: Api, chatId: number, opts: DeliverOptions): Promise<DeliverResult> {
  const config = loadConfig(env);
  const now = opts.now ?? new Date();
  const local = localTime(now, config.timezone);
  const mode = opts.mode ?? "auto";

  let expr = mode === "new" ? null : await repo.pickDueExpression(env.DB, repo.isoNow(now));
  const isReview = expr !== null;
  if (!expr) {
    if (mode === "review") return { status: "empty" };
    const quota = await quotaReached(env, "expression", local.date, opts);
    if (quota !== null) return { status: "quota_reached", quota };
    const topic = await currentTopic(env, now);
    expr = await repo.pickExpression(env.DB, topic?.id ?? null);
  }
  if (!expr) return { status: "empty" };

  await sendCard(env, api, chatId, { type: "expression", item: expr }, opts, isReview);
  return { status: "sent", isReview };
}

// ------------------------------------------------------------------ câu dịch

export async function deliverDrill(env: Env, api: Api, chatId: number, opts: DeliverOptions): Promise<DeliverResult> {
  const config = loadConfig(env);
  const now = opts.now ?? new Date();
  const local = localTime(now, config.timezone);
  const quota = await quotaReached(env, "drill", local.date, opts);
  if (quota !== null) return { status: "quota_reached", quota };

  const topic = await currentTopic(env, now);
  const drill = await repo.pickDrill(env.DB, topic?.id ?? null);
  if (!drill) return { status: "empty" };

  const msg = await api.sendMessage(chatId, drillCard(drill, { topicName: await topicName(env, drill.topic_id) }), {
    parse_mode: "HTML",
    reply_markup: drillKeyboard(drill.id),
  });
  await repo.recordSend(
    env.DB,
    { itemType: "drill", itemId: drill.id, localDate: local.date, slot: opts.slot ?? null, trigger: opts.trigger, isReview: false, messageId: msg.message_id },
    now,
  );
  // Tin nhắn tiếp theo của bạn sẽ được coi là bản dịch cho câu này.
  await repo.setState(env.DB, chatId, AWAITING_TRANSLATION, { drill_id: drill.id }, TRANSLATION_TTL_HOURS, now);
  return { status: "sent", isReview: false };
}

/** Chấm bản dịch bạn vừa gửi. Không gọi được Claude thì vẫn hiện đáp án mẫu. */
export async function gradeAnswer(env: Env, api: Api, chatId: number, drillId: number, attempt: string): Promise<void> {
  await repo.clearState(env.DB, chatId);
  const drill = await repo.getDrill(env.DB, drillId);
  if (!drill) {
    await api.sendMessage(chatId, "Không tìm thấy câu dịch này nữa. Gõ /translate để làm câu khác.");
    return;
  }
  const next = answerKeyboard(drill.id);
  try {
    await api.sendChatAction(chatId, "typing");
    const grade = await gradeTranslation(env, drill, attempt);
    await repo.saveAttempt(env.DB, {
      kind: "translate",
      itemType: "drill",
      itemId: drill.id,
      userText: attempt,
      score: grade.score,
      feedback: JSON.stringify(grade),
    });
    // Điểm thấp: hẹn làm lại câu này sau 1 ngày; điểm cao: giãn lịch như từ vựng.
    await repo.applyReviewResponse(env.DB, "drill", drill.id, grade.score >= 7 ? "remembered" : "later");
    await api.sendMessage(chatId, gradeCard(drill, attempt, grade), { parse_mode: "HTML", reply_markup: next });
  } catch (err) {
    const reason = err instanceof ClaudeError ? err.message : "lỗi không xác định";
    console.warn("grade failed", reason);
    await repo.saveAttempt(env.DB, { kind: "translate", itemType: "drill", itemId: drill.id, userText: attempt, score: null, feedback: "" });
    await api.sendMessage(
      chatId,
      `⚠️ Chưa chấm được (${esc(reason)}). Bạn tự so với đáp án nhé:\n\n✍️ Bạn: <i>${esc(attempt)}</i>\n${answerBlock(drill)}`,
      { parse_mode: "HTML", reply_markup: next },
    );
  }
}

// ------------------------------------------------------------------ thống kê (/stats)

export interface Stats {
  today: string;
  week: string;
  weekTopic: { name: string; chosen: boolean } | null;
  plan: DailyPlan;
  sentToday: Record<repo.PlanKey, number>;
  reviewedToday: number;
  weekStats: repo.WeekStats;
  totals: repo.TotalStats;
  /** Từ đang học (chưa bấm Đã nhớ) và số lần đã nhắc lại; null nếu chưa có. */
  activeWord: { text: string; meaning_vi: string; reminders: number } | null;
  /** Lần ôn tập tuần gần nhất đã xong. */
  lastQuiz: { week: string; correct: number; total: number } | null;
  streak: { days: number; activeToday: boolean };
}

/**
 * Chuỗi ngày học: đếm lùi các ngày liên tiếp có phản hồi. Hôm nay chưa học thì vẫn
 * tính chuỗi đến hôm qua (chuỗi chưa đứt cho tới hết ngày hôm nay).
 */
export function computeStreak(activeDates: Iterable<string>, today: string): { days: number; activeToday: boolean } {
  const set = new Set(activeDates);
  const activeToday = set.has(today);
  let day = activeToday ? today : addLocalDays(today, -1);
  let days = 0;
  while (set.has(day)) {
    days++;
    day = addLocalDays(day, -1);
  }
  return { days, activeToday };
}


export async function getStats(env: Env, now: Date = new Date()): Promise<Stats> {
  const config = loadConfig(env);
  const tz = config.timezone;
  const today = localTime(now, tz).date;
  const week = isoWeekLabel(today);
  const monday = isoWeekStart(today);
  const utc = (localDate: string) => repo.isoNow(localDayStartUtc(localDate, tz));

  const [{ plan }, vocab, expression, drill, reviewedToday, weekStats, totals, active, dates, weekTopic] =
    await Promise.all([
      getPlan(env),
      repo.countSentToday(env.DB, today, "vocab"),
      repo.countSentToday(env.DB, today, "expression"),
      repo.countSentToday(env.DB, today, "drill"),
      repo.countReviewedToday(env.DB, today),
      repo.getWeekStats(env.DB, {
        fromDate: monday,
        toDate: addLocalDays(monday, 6),
        fromUtc: utc(monday),
        toUtc: utc(addLocalDays(monday, 7)),
      }),
      repo.getTotalStats(env.DB),
      repo.getActiveVocab(env.DB),
      repo.listActivityDates(env.DB, utcOffsetMinutes(now, tz)),
      repo.getWeekTopic(env.DB, week),
    ]);
  const lastQuiz = await lastFinished(env.DB);

  return {
    today,
    week,
    weekTopic: weekTopic ? { name: weekTopic.topic.name_vi || weekTopic.topic.name, chosen: weekTopic.chosen } : null,
    plan,
    sentToday: { vocab, expression, drill },
    reviewedToday,
    weekStats,
    totals,
    lastQuiz,
    activeWord: active
      ? { text: active.word, meaning_vi: active.meaning_vi, reminders: (await repo.getReview(env.DB, "vocab", active.id))?.nag_count ?? 0 }
      : null,
    streak: computeStreak(dates, today),
  };
}
