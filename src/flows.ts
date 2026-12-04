/**
 * Luồng gửi từ vựng / thành ngữ / câu dịch và chấm bài dịch.
 * Dùng chung cho lệnh (/vocab, /idiom, /translate, /more) và cron.
 */
import type { Api } from "grammy";
import { InlineKeyboard } from "grammy";
import { ClaudeError, enrichVocab, gradeTranslation } from "./claude";
import { type DailyPlan, type Env, loadConfig } from "./env";
import {
  answerBlock,
  drillCard,
  drillKeyboard,
  esc,
  expressionCard,
  expressionKeyboard,
  gradeCard,
  vocabCard,
  vocabKeyboard,
} from "./format";
import * as repo from "./repo";
import { isoWeekLabel, localTime } from "./time";

export const AWAITING_TRANSLATION = "awaiting_translation";
const TRANSLATION_TTL_HOURS = 12;

export interface DeliverOptions {
  trigger: "schedule" | "command";
  slot?: string | null;
  /** Bỏ qua quota trong ngày (học thêm, hoặc cron đã tự tính quota). */
  force?: boolean;
  /** Từ vựng: auto = từ đến hạn ôn trước rồi từ mới; review = chỉ từ đến hạn; new = chỉ từ mới. */
  mode?: "auto" | "review" | "new";
  /** Thời điểm gửi (cron truyền thời điểm theo lịch; mặc định là bây giờ). */
  now?: Date;
}

export type DeliverResult =
  | { status: "sent"; isReview: boolean }
  | { status: "quota_reached"; quota: number }
  | { status: "empty" };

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

export async function deliverVocab(env: Env, api: Api, chatId: number, opts: DeliverOptions): Promise<DeliverResult> {
  const config = loadConfig(env);
  const now = opts.now ?? new Date();
  const local = localTime(now, config.timezone);
  const mode = opts.mode ?? "auto";

  let word = mode === "new" ? null : await repo.pickDueVocab(env.DB, repo.isoNow(now));
  const isReview = word !== null;
  if (!word) {
    if (mode === "review") return { status: "empty" };
    const quota = await quotaReached(env, "vocab", local.date, opts);
    if (quota !== null) return { status: "quota_reached", quota };
    const topic = await currentTopic(env, now);
    word = await repo.pickNewVocab(env.DB, topic?.id ?? null);
  }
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

  const review = await repo.getReview(env.DB, "vocab", word.id);
  const msg = await api.sendMessage(chatId, vocabCard(word, { isReview, topicName: await topicName(env, word.topic_id) }), {
    parse_mode: "HTML",
    reply_markup: vocabKeyboard(word.id, review?.is_favorite === 1),
  });
  await repo.recordSend(
    env.DB,
    { itemType: "vocab", itemId: word.id, localDate: local.date, slot: opts.slot ?? null, trigger: opts.trigger, isReview, messageId: msg.message_id },
    now,
  );
  return { status: "sent", isReview };
}

// ------------------------------------------------------------------ thành ngữ

export async function deliverExpression(env: Env, api: Api, chatId: number, opts: DeliverOptions): Promise<DeliverResult> {
  const config = loadConfig(env);
  const now = opts.now ?? new Date();
  const local = localTime(now, config.timezone);
  const quota = await quotaReached(env, "expression", local.date, opts);
  if (quota !== null) return { status: "quota_reached", quota };

  const topic = await currentTopic(env, now);
  const expr = await repo.pickExpression(env.DB, topic?.id ?? null);
  if (!expr) return { status: "empty" };

  const review = await repo.getReview(env.DB, "expression", expr.id);
  const msg = await api.sendMessage(chatId, expressionCard(expr, { topicName: await topicName(env, expr.topic_id) }), {
    parse_mode: "HTML",
    reply_markup: expressionKeyboard(expr.id, review?.is_favorite === 1),
  });
  await repo.recordSend(
    env.DB,
    { itemType: "expression", itemId: expr.id, localDate: local.date, slot: opts.slot ?? null, trigger: opts.trigger, isReview: false, messageId: msg.message_id },
    now,
  );
  return { status: "sent", isReview: false };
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
  const next = new InlineKeyboard().text("📝 Câu khác", "more:d");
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
