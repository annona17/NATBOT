import { Bot, type Context, GrammyError, InlineKeyboard } from "grammy";
import { analyzeAddition, ClaudeError } from "./claude";
import { type Env, loadConfig, PLAN_LIMITS, REMIND_HOURS_LIMIT } from "./env";
import {
  AWAITING_TRANSLATION,
  deliverDrill,
  deliverDue,
  deliverExpression,
  deliverItem,
  deliverVocab,
  type DeliverResult,
  getPlan,
  getRemindHours,
  getStats,
  gradeAnswer,
} from "./flows";
import {
  answerKeyboard,
  esc,
  expressionCard,
  favOnlyKeyboard,
  hoursLabel,
  topicKeyboard,
  topicLabel,
  vocabCard,
  vocabKeyboard,
  expressionKeyboard,
  answerBlock,
  moreKeyboard,
  planKeyboard,
  planText,
  savedKeyboard,
  savedText,
  statsKeyboard,
  statsText,
  type ShortType,
} from "./format";
import * as quiz from "./quiz";
import * as repo from "./repo";
import { withinHours } from "./scheduler";
import { isoWeekLabel, localTime } from "./time";
import { sendSpeech, type SpeechType, TtsError } from "./tts";

export type BotInfo = Bot["botInfo"];

const HELP = [
  "<b>NABOT</b> — học tiếng Anh mỗi ngày",
  "",
  "/topic — chọn hoặc xem chủ đề tuần",
  "/vocab — xem lại từ đang học (chưa có thì nhận từ mới)",
  "/idiom — nhận 1 thành ngữ / câu hay",
  "/translate — luyện dịch Việt → Anh (nhắn bản dịch, Claude chấm)",
  "/add &lt;từ hoặc câu&gt; #chủ_đề — thêm vào kho cá nhân",
  "/more — học thêm ngoài kế hoạch ngày",
  "/settings — chỉnh số thành ngữ / câu dịch mỗi ngày và giờ nhắc lại",
  "/review — ôn tập tuần (trắc nghiệm các từ đã nhớ; Chủ nhật 09:00 bot tự mời)",
  "/stats — xem tiến độ: hôm nay, tuần này, từ đang học, chuỗi ngày học",
  "",
  "📘 <b>Từ vựng học từng từ một</b>: bot gửi 1 từ rồi 🔔 nhắc lại mỗi giờ (07:00–22:00)",
  "cho tới khi bạn bấm <b>✅ Đã nhớ</b>, khi đó mới gửi từ mới.",
  "Mỗi ngày bot còn gửi <b>1 thành ngữ và 1 câu dịch</b> theo khung giờ.",
  "<b>🔊 Nghe</b> để nghe phát âm từ và câu ví dụ.",
].join("\n");

// Giữ thông tin bot giữa các request trong cùng isolate để khỏi gọi getMe mỗi lần.
let cachedBotInfo: BotInfo | undefined;

const TYPE_MAP: Record<ShortType, "vocab" | "expression"> = { v: "vocab", e: "expression" };

/** Số mục tối đa hiện trong /saved (mỗi mục một nút). */
const SAVED_LIMIT = 20;

/** botInfo: truyền vào khi chạy thử để khỏi gọi getMe. */
export async function createBot(env: Env, botInfo?: BotInfo): Promise<Bot> {
  const config = loadConfig(env);
  if (botInfo) cachedBotInfo = botInfo;
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN, cachedBotInfo ? { botInfo: cachedBotInfo } : {});
  if (!cachedBotInfo) {
    await bot.init();
    cachedBotInfo = bot.botInfo;
  }

  // Bot cá nhân: bỏ qua mọi người khác chủ sở hữu.
  bot.use(async (ctx, next) => {
    if (!config.ownerId || ctx.from?.id !== config.ownerId) return;
    await next();
  });

  // Webhook không dùng bot.catch (chỉ dành cho polling): bắt lỗi bằng errorBoundary.
  const b = bot.errorBoundary(async (err) => {
    // Bấm lại nút đang chọn / bấm 2 lần: Telegram từ chối sửa tin thành nội dung y hệt. Không phải lỗi thật.
    if (err.error instanceof GrammyError && err.error.description.includes("message is not modified")) {
      if (err.ctx.callbackQuery) await err.ctx.answerCallbackQuery().catch(() => {});
      return;
    }
    console.error("Bot error", err.error);
    const msg = err.error instanceof ClaudeError ? err.error.message : "Có lỗi xảy ra, thử lại sau nhé.";
    try {
      await err.ctx.reply(`⚠️ ${msg}`);
    } catch {
      /* bỏ qua */
    }
  });

  const weekLabel = () => isoWeekLabel(localTime(new Date(), config.timezone).date);

  /** Nội dung + bàn phím của tin /settings. */
  const settingsMessage = async () => {
    const [{ plan, custom, defaults }, remind] = await Promise.all([getPlan(env), getRemindHours(env)]);
    return [
      planText(plan, custom, defaults, config.sendSlots, remind, hoursLabel(config.vocabHours)),
      { parse_mode: "HTML" as const, reply_markup: planKeyboard(plan, remind.hours) },
    ] as const;
  };

  // ---------------------------------------------------------------- lệnh

  b.command(["start", "help"], (ctx) => ctx.reply(HELP, { parse_mode: "HTML" }));

  /** Nội dung tin /topic: chủ đề tuần hiện tại (kèm nhóm) và lời mời chọn. */
  function topicText(week: string, topic: repo.Topic, chosen: boolean, topics: repo.Topic[], tail: string): string {
    return (
      `Chủ đề tuần ${week}: <b>${esc(topicLabel(topic, topics))}</b>` +
      (chosen ? "" : " <i>(mặc định, chưa chọn)</i>") +
      (topic.description ? `\n${esc(topic.description)}` : "") +
      `\n\n${tail}`
    );
  }

  b.command("topic", async (ctx) => {
    const week = weekLabel();
    const [current, topics] = await Promise.all([repo.getWeekTopic(env.DB, week), repo.listTopics(env.DB)]);
    const text = current
      ? topicText(week, current.topic, current.chosen, topics, "Chọn nhóm rồi chọn chủ đề:")
      : "Chưa có chủ đề nào. Hãy chạy đồng bộ nội dung trước.";
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: topicKeyboard(topics, current?.topic.id ?? null) });
  });

  b.command("review", async (ctx) => {
    if (!(await quiz.startOrContinue(env, ctx.api, ctx.chat.id))) {
      await ctx.reply("Tuần này chưa có từ nào để ôn. Bấm ✅ Đã nhớ trên thẻ từ, từ đó sẽ vào lượt ôn Chủ nhật.");
    }
  });

  b.command("vocab", async (ctx) => {
    await ctx.replyWithChatAction("typing");
    await replyDeliver(ctx, await deliverVocab(env, ctx.api, ctx.chat.id, { trigger: "command" }), "từ vựng");
  });

  b.command("idiom", async (ctx) => {
    await replyDeliver(ctx, await deliverExpression(env, ctx.api, ctx.chat.id, { trigger: "command" }), "thành ngữ");
  });

  b.command("translate", async (ctx) => {
    await replyDeliver(ctx, await deliverDrill(env, ctx.api, ctx.chat.id, { trigger: "command" }), "câu dịch");
  });

  b.command("more", async (ctx) => {
    await ctx.reply("📚 Học thêm ngoài kế hoạch ngày (không giới hạn, không làm giảm phần bot tự gửi):", {
      reply_markup: moreKeyboard(),
    });
  });

  b.command("settings", async (ctx) => {
    // Cho phép gõ nhanh: /settings idiom 2 | /settings remind 4 | /settings reset
    const [key, value] = ctx.match.trim().toLowerCase().split(/\s+/);
    const alias: Record<string, repo.PlanKey> = {
      idiom: "expression", expression: "expression", "thành_ngữ": "expression",
      drill: "drill", translate: "drill", "dịch": "drill",
    };
    if (key === "reset") await repo.resetPlan(env.DB);
    else if (key && ["remind", "nhắc", "nhac"].includes(key) && value !== undefined) {
      const n = Number.parseInt(value, 10);
      if (Number.isNaN(n) || n < 0 || n > REMIND_HOURS_LIMIT) {
        await ctx.reply(`Số giờ nhắc lại phải từ 0 (tắt) đến ${REMIND_HOURS_LIMIT}.`);
        return;
      }
      await repo.setRemindHours(env.DB, n);
    } else if (key && alias[key] && value !== undefined) {
      const n = Number.parseInt(value, 10);
      const k = alias[key];
      if (Number.isNaN(n) || n < 0 || n > PLAN_LIMITS[k]) {
        await ctx.reply(`Giá trị phải từ 0 đến ${PLAN_LIMITS[k]}.`);
        return;
      }
      await repo.setPlanValue(env.DB, k, n);
    }
    await ctx.reply(...(await settingsMessage()));
  });

  b.command("add", async (ctx) => {
    const raw = ctx.match.trim();
    if (!raw) {
      await ctx.reply(
        "Cách dùng: <code>/add take ownership #work</code>\n" +
          "Gõ từ, cụm từ hoặc cả câu (tiếng Anh hoặc tiếng Việt). Thẻ <code>#...</code> là chủ đề (không bắt buộc).",
        { parse_mode: "HTML" },
      );
      return;
    }
    await handleAdd(ctx, env, raw, weekLabel());
  });

  b.command("saved", async (ctx) => {
    const { total, items } = await repo.listSaved(env.DB, SAVED_LIMIT);
    await ctx.reply(savedText(total, items), { parse_mode: "HTML", reply_markup: savedKeyboard(items) });
  });

  b.command("stats", async (ctx) => {
    const stats = await getStats(env);
    await ctx.reply(statsText(stats), { parse_mode: "HTML", reply_markup: statsKeyboard(stats) });
  });

  // ---------------------------------------------------------------- nút bấm

  // Mở một nhóm chủ đề (tg:<id>) hoặc quay về danh sách nhóm (tg:0): chỉ đổi bàn phím.
  b.callbackQuery(/^tg:(\d+)$/, async (ctx) => {
    const groupId = Number(ctx.match[1]) || null;
    const [current, topics] = await Promise.all([repo.getWeekTopic(env.DB, weekLabel()), repo.listTopics(env.DB)]);
    await ctx.editMessageReplyMarkup({ reply_markup: topicKeyboard(topics, current?.topic.id ?? null, groupId) });
    await ctx.answerCallbackQuery();
  });

  b.callbackQuery(/^topic:(\d+)$/, async (ctx) => {
    const topic = await repo.getTopic(env.DB, Number(ctx.match[1]));
    if (!topic) return ctx.answerCallbackQuery("Không tìm thấy chủ đề");
    const week = weekLabel();
    await repo.setWeekTopic(env.DB, week, topic.id);
    const topics = await repo.listTopics(env.DB);
    await ctx.editMessageText(topicText(week, topic, true, topics, "Đổi chủ đề:"), {
      parse_mode: "HTML",
      reply_markup: topicKeyboard(topics, topic.id, topic.parent_id),
    });
    await ctx.answerCallbackQuery(`Đã chọn: ${topicLabel(topic, topics)}`);
  });

  b.callbackQuery(/^rv:(v|e):(\d+):(rem|later)$/, async (ctx) => {
    const type = TYPE_MAP[ctx.match[1] as ShortType];
    const id = Number(ctx.match[2]);
    const response = ctx.match[3] === "rem" ? "remembered" : "later";
    // Từ vựng Đã nhớ: vào lượt ôn Chủ nhật của tuần này.
    const today = localTime(new Date(), config.timezone).date;
    const checkDue = type === "vocab" && response === "remembered" ? quiz.weekSunday(today) : null;
    const result = await repo.applyReviewResponse(env.DB, type, id, response, new Date(), checkDue);
    const status =
      result.status === "remembered"
        ? "✅ Đã nhớ — không nhắc lại nữa"
        : `🔁 Sẽ ôn lại sau ${result.nextInDays} ngày`; // nút cũ trên tin đã gửi trước đây
    await rerenderCard(ctx, env, ctx.match[1] as ShortType, id, status);
    await ctx.answerCallbackQuery(status);
    // Nhớ xong từ đang học thì gửi luôn từ mới (trong khung giờ từ vựng; ngoài giờ thì sáng mai cron gửi).
    if (type === "vocab" && result.status === "remembered") {
      const minutes = localTime(new Date(), config.timezone).minutes;
      if (withinHours(minutes, config.vocabHours)) {
        await replyDeliver(ctx, await deliverVocab(env, ctx.api, ctx.chat!.id, { trigger: "command" }), "từ vựng");
      } else {
        await ctx.reply(`🌙 Từ mới sẽ được gửi lúc ${hoursLabel(config.vocabHours).split("–")[0]} sáng mai.`);
      }
    }
  });

  // 📌 Học sau: cất vào danh sách, thôi nhắc.
  b.callbackQuery(/^sv:(v|e):(\d+)$/, async (ctx) => {
    const short = ctx.match[1] as ShortType;
    const id = Number(ctx.match[2]);
    await repo.saveForLater(env.DB, TYPE_MAP[short], id);
    const status = "📌 Đã cất vào Học sau — bot thôi nhắc. Xem lại: /saved";
    await rerenderCard(ctx, env, short, id, status);
    await ctx.answerCallbackQuery("Đã cất vào Học sau");
  });

  // Lấy ra khỏi Học sau và gửi thẻ ngay để học lại.
  b.callbackQuery(/^ul:(v|e):(\d+)$/, async (ctx) => {
    const type = TYPE_MAP[ctx.match[1] as ShortType];
    const id = Number(ctx.match[2]);
    if (!(await repo.unsave(env.DB, type, id))) return ctx.answerCallbackQuery("Mục này không còn trong Học sau");
    await ctx.answerCallbackQuery("Học lại mục này");
    await deliverItem(env, ctx.api, ctx.chat!.id, type, id, { trigger: "command", force: true }, false);
    // Cập nhật lại danh sách trong tin /saved.
    const { total, items } = await repo.listSaved(env.DB, SAVED_LIMIT);
    await ctx.editMessageText(savedText(total, items), { parse_mode: "HTML", reply_markup: savedKeyboard(items) });
  });

  // Ôn tập tuần: ▶️ Bắt đầu / Làm tiếp.
  b.callbackQuery(/^qz:go:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup({ reply_markup: undefined });
    if (!(await quiz.continueSessionById(env, ctx.api, ctx.chat!.id, Number(ctx.match[1])))) await ctx.reply("Không tìm thấy phiên ôn này.");
  });

  // Ôn tập tuần: chọn đáp án -> sửa tin thành kết quả, gửi câu tiếp (hoặc tổng kết).
  b.callbackQuery(/^qa:(\d+):(\d+)$/, async (ctx) => {
    const res = await quiz.answer(env, Number(ctx.match[1]), Number(ctx.match[2]));
    if (res.status === "stale") return ctx.answerCallbackQuery("Câu này đã trả lời rồi");
    await ctx.answerCallbackQuery(res.correct ? "✅ Đúng!" : "❌ Chưa đúng");
    await ctx.editMessageText(res.text, { parse_mode: "HTML", reply_markup: res.keyboard });
    const chatId = ctx.chat!.id;
    if (res.finished) {
      await ctx.reply(await quiz.summaryText(env, res.session), { parse_mode: "HTML" });
      // Xong ôn tập: tiếp tục vòng từ vựng (từ sai được học lại trước).
      if (withinHours(localTime(new Date(), config.timezone).minutes, config.vocabHours)) {
        await replyDeliver(ctx, await deliverVocab(env, ctx.api, chatId, { trigger: "command" }), "từ vựng");
      }
    } else await quiz.sendCurrentQuestion(env, ctx.api, chatId, res.session);
  });

  // 🔊 Nghe: gửi tin thoại phát âm ngay dưới thẻ.
  b.callbackQuery(/^tts:(v|e|d):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery("🔊 Đang chuẩn bị âm thanh…");
    try {
      await sendSpeech(env, ctx.api, ctx.chat!.id, ctx.match[1] as SpeechType, Number(ctx.match[2]), ctx.callbackQuery.message?.message_id);
    } catch (err) {
      if (!(err instanceof TtsError)) throw err;
      await ctx.reply(`⚠️ ${err.message}`);
    }
  });

  b.callbackQuery(/^fav:(v|e):(\d+)$/, async (ctx) => {
    const short = ctx.match[1] as ShortType;
    const id = Number(ctx.match[2]);
    const fav = await repo.toggleFavorite(env.DB, TYPE_MAP[short], id);
    // Giữ nguyên các nút khác, chỉ đổi nhãn nút yêu thích.
    const old = ctx.callbackQuery.message?.reply_markup?.inline_keyboard ?? [];
    const kb = new InlineKeyboard(
      old.map((row) =>
        row.map((btn) =>
          "callback_data" in btn && btn.callback_data === `fav:${short}:${id}`
            ? { ...btn, text: fav ? "★ Đã lưu" : "⭐ Lưu" }
            : btn,
        ),
      ),
    );
    await ctx.editMessageReplyMarkup({ reply_markup: kb });
    await ctx.answerCallbackQuery(fav ? "Đã lưu vào yêu thích" : "Đã bỏ khỏi yêu thích");
  });

  // Học thêm: bỏ qua quota ngày.
  b.callbackQuery(/^more:(v|e|d|r)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const chatId = ctx.chat!.id;
    const opts = { trigger: "command" as const, force: true };
    const kind = ctx.match[1];
    // Nút trong tin "đã đủ quota" thì gỡ đi; nút trong menu /more thì giữ để bấm tiếp.
    if (ctx.callbackQuery.message?.text?.startsWith("Hôm nay")) await ctx.editMessageReplyMarkup({ reply_markup: undefined });
    if (kind === "v") await replyDeliver(ctx, await deliverVocab(env, ctx.api, chatId, opts), "từ vựng");
    else if (kind === "e") await replyDeliver(ctx, await deliverExpression(env, ctx.api, chatId, opts), "thành ngữ");
    else if (kind === "d") await replyDeliver(ctx, await deliverDrill(env, ctx.api, chatId, opts), "câu dịch");
    else {
      const res = await deliverDue(env, ctx.api, chatId, opts);
      if (res.status === "empty") await ctx.reply("Không còn mục nào đến hạn ôn 👏");
    }
  });

  // Chỉnh kế hoạch ngày bằng nút.
  b.callbackQuery(/^plan:(vocab|expression|drill|remind):([+=-])$|^plan:reset$/, async (ctx) => {
    const { plan } = await getPlan(env);
    if (ctx.match[0] === "plan:reset") await repo.resetPlan(env.DB);
    else if (ctx.match[1] === "remind") {
      const delta = ctx.match[2] === "+" ? 1 : ctx.match[2] === "-" ? -1 : 0;
      if (delta === 0) return ctx.answerCallbackQuery("Bấm ➖ / ➕ để chỉnh số giờ (0 = tắt)");
      const cur = (await getRemindHours(env)).hours;
      const n = Math.max(0, Math.min(REMIND_HOURS_LIMIT, cur + delta));
      if (n === cur) return ctx.answerCallbackQuery(`Giới hạn 0–${REMIND_HOURS_LIMIT} giờ`);
      await repo.setRemindHours(env.DB, n);
    } else {
      const k = ctx.match[1] as repo.PlanKey;
      const delta = ctx.match[2] === "+" ? 1 : ctx.match[2] === "-" ? -1 : 0;
      if (delta === 0) return ctx.answerCallbackQuery("Bấm ➖ / ➕ để chỉnh");
      const n = Math.max(0, Math.min(PLAN_LIMITS[k], plan[k] + delta));
      if (n === plan[k]) return ctx.answerCallbackQuery(`Giới hạn 0–${PLAN_LIMITS[k]}`);
      await repo.setPlanValue(env.DB, k, n);
    }
    await ctx.editMessageText(...(await settingsMessage()));
    await ctx.answerCallbackQuery("Đã lưu");
  });

  // Câu dịch: xem đáp án / bỏ qua.
  b.callbackQuery(/^dr:(show|skip):(\d+)$/, async (ctx) => {
    const drill = await repo.getDrill(env.DB, Number(ctx.match[2]));
    const state = await repo.getState(env.DB, ctx.chat!.id);
    if (state?.state === AWAITING_TRANSLATION && state.payload.drill_id === drill?.id) await repo.clearState(env.DB, ctx.chat!.id);
    await ctx.editMessageReplyMarkup({ reply_markup: undefined });
    if (!drill) return ctx.answerCallbackQuery("Không tìm thấy câu này");
    if (ctx.match[1] === "show") {
      await repo.applyReviewResponse(env.DB, "drill", drill.id, "later");
      await ctx.reply(answerBlock(drill), { parse_mode: "HTML", reply_markup: answerKeyboard(drill.id) });
      await ctx.answerCallbackQuery();
    } else {
      await ctx.answerCallbackQuery("Đã bỏ qua");
    }
  });

  b.callbackQuery(/^undo:(v|e):(\d+)$/, async (ctx) => {
    const ok = await repo.deleteUserItem(env.DB, TYPE_MAP[ctx.match[1] as ShortType], Number(ctx.match[2]));
    await ctx.editMessageReplyMarkup({ reply_markup: undefined });
    await ctx.answerCallbackQuery(ok ? "Đã xóa" : "Không xóa được (mục không phải do bạn thêm)");
    if (ok) await ctx.reply("🗑 Đã xóa mục vừa thêm.");
  });

  // ---------------------------------------------------------------- tin nhắn thường

  b.on("message:text", async (ctx) => {
    // Đang chờ bản dịch: tin nhắn này là bài làm.
    const state = await repo.getState(env.DB, ctx.chat.id);
    if (state?.state === AWAITING_TRANSLATION && typeof state.payload.drill_id === "number") {
      await gradeAnswer(env, ctx.api, ctx.chat.id, state.payload.drill_id, ctx.message.text.trim());
      return;
    }
    await ctx.reply("Gõ /help để xem các lệnh. Muốn lưu từ mới thì dùng <code>/add từ_cần_lưu</code>.", {
      parse_mode: "HTML",
    });
  });

  return bot;
}

const MORE_FOR: Record<string, { code: string; unit: string }> = {
  "từ vựng": { code: "v", unit: "từ mới" },
  "thành ngữ": { code: "e", unit: "thành ngữ" },
  "câu dịch": { code: "d", unit: "câu dịch" },
};

async function replyDeliver(ctx: Context, result: DeliverResult, what: string): Promise<void> {
  if (result.status === "quota_reached") {
    const m = MORE_FOR[what] ?? { code: "v", unit: what };
    await ctx.reply(`Hôm nay bạn đã học đủ ${result.quota} ${m.unit} theo kế hoạch 👏 Muốn học thêm không?`, {
      reply_markup: new InlineKeyboard().text(`➕ Thêm 1 ${m.unit}`, `more:${m.code}`),
    });
  } else if (result.status === "empty") {
    await ctx.reply(`Hết ${what} để gửi rồi. Thêm nội dung vào CSV hoặc dùng /add nhé.`);
  }
}

/** Vẽ lại thẻ từ dữ liệu mới nhất, thêm dòng trạng thái, chỉ giữ nút yêu thích. */
async function rerenderCard(ctx: Context, env: Env, short: ShortType, id: number, status: string): Promise<void> {
  const review = await repo.getReview(env.DB, TYPE_MAP[short], id);
  const fav = review?.is_favorite === 1;
  let body: string | null = null;
  if (short === "v") {
    const v = await repo.getVocab(env.DB, id);
    if (v) body = vocabCard(v, { topicName: v.topic_id ? (await repo.getTopic(env.DB, v.topic_id))?.name : undefined });
  } else {
    const e = await repo.getExpression(env.DB, id);
    if (e) body = expressionCard(e);
  }
  if (!body) return;
  await ctx.editMessageText(`${body}\n\n<b>${esc(status)}</b>`, {
    parse_mode: "HTML",
    reply_markup: favOnlyKeyboard(short, id, fav),
  });
}

/** Tách thẻ #chủ_đề và khớp với key / tên chủ đề. */
function matchTopic(tags: string[], topics: repo.Topic[]): repo.Topic | undefined {
  for (const tag of tags) {
    const t = tag.toLowerCase();
    const hit = topics.find(
      (tp) =>
        tp.key.toLowerCase().startsWith(t) ||
        tp.key.toLowerCase().includes(t) ||
        tp.name.toLowerCase().replace(/[^a-z]/g, "").includes(t.replace(/[^a-z]/g, "")) ||
        tp.name_vi.toLowerCase().includes(t),
    );
    if (hit) return hit;
  }
  return undefined;
}

async function handleAdd(ctx: Context, env: Env, raw: string, week: string): Promise<void> {
  const tags = [...raw.matchAll(/#([\p{L}\p{N}_-]+)/gu)].map((m) => m[1]);
  const text = raw.replace(/#[\p{L}\p{N}_-]+/gu, "").replace(/\s+/g, " ").trim();
  if (!text) {
    await ctx.reply("Bạn chưa nhập từ cần lưu.");
    return;
  }

  // Đã có trong kho? (so khớp trước khi tốn lượt gọi Claude)
  const existing = (await repo.findVocabByKey(env.DB, text)) ?? null;
  const existingExpr = existing ? null : await repo.findExpressionByKey(env.DB, text);
  if (existing || existingExpr) {
    await showExisting(ctx, env, existing, existingExpr);
    return;
  }

  await ctx.replyWithChatAction("typing");
  const topics = await repo.listTopics(env.DB);
  const tagged = matchTopic(tags, topics);
  const info = await analyzeAddition(env, text, topics.map((t) => t.key), "");
  const topic = tagged ?? topics.find((t) => t.key === info.topic_key) ?? (await repo.getWeekTopic(env.DB, week))?.topic;

  if (info.kind === "vocab") {
    const dup = await repo.findVocabByKey(env.DB, info.text);
    if (dup) return showExisting(ctx, env, dup, null);
    const id = await repo.insertUserVocab(env.DB, {
      topic_id: topic?.id ?? null,
      word: info.text,
      ipa: info.ipa,
      pos: info.pos,
      meaning_vi: info.meaning_vi,
      usage_note: info.usage_note,
      example_en: info.example_en,
      example_vi: info.example_vi,
      category: "User",
    });
    const v = (await repo.getVocab(env.DB, id))!;
    await ctx.reply(`➕ Đã thêm vào kho từ vựng:\n\n${vocabCard(v, { topicName: topic?.name })}`, {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().text("↩️ Hoàn tác", `undo:v:${id}`),
    });
  } else {
    const dup = await repo.findExpressionByKey(env.DB, info.text);
    if (dup) return showExisting(ctx, env, null, dup);
    const id = await repo.insertUserExpression(env.DB, {
      topic_id: topic?.id ?? null,
      phrase: info.text,
      kind: info.expression_kind,
      tone: info.tone,
      meaning_vi: info.meaning_vi,
      usage_note: info.usage_note,
      example_en: info.example_en,
      example_vi: info.example_vi,
    });
    // Mục tự thêm luôn được đánh dấu yêu thích.
    await repo.toggleFavorite(env.DB, "expression", id);
    const e = (await repo.getExpression(env.DB, id))!;
    await ctx.reply(`➕ Đã thêm vào kho thành ngữ:\n\n${expressionCard(e, { topicName: topic?.name })}`, {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().text("↩️ Hoàn tác", `undo:e:${id}`),
    });
  }
}

async function showExisting(ctx: Context, env: Env, v: repo.Vocab | null, e: repo.Expression | null): Promise<void> {
  if (v) {
    const review = await repo.getReview(env.DB, "vocab", v.id);
    await ctx.reply(`Từ này đã có trong kho:\n\n${vocabCard(v)}`, {
      parse_mode: "HTML",
      reply_markup: vocabKeyboard(v.id, review?.is_favorite === 1),
    });
  } else if (e) {
    const review = await repo.getReview(env.DB, "expression", e.id);
    await ctx.reply(`Mục này đã có trong kho:\n\n${expressionCard(e)}`, {
      parse_mode: "HTML",
      reply_markup: expressionKeyboard(e.id, review?.is_favorite === 1),
    });
  }
}
