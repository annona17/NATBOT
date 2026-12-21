/**
 * Chạy thử bot không cần Cloudflare/Telegram/Claude:
 * - D1 giả lập bằng node:sqlite (cùng engine SQLite với D1)
 * - Telegram giả lập bằng cách chặn mọi lệnh gọi API của grammY
 *
 *   npm run sync:sql && npm test
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Update } from "grammy/types";
import { Api, InputFile } from "grammy";
import { type BotInfo, createBot } from "../src/bot";
import { daySequence, runScheduled, targetUpTo } from "../src/scheduler";
import type { Env } from "../src/env";
import { esc } from "../src/format";
import { isoNow } from "../src/repo";
import { addLocalDays, isoWeekStart, localTime } from "../src/time";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ------------------------------------------------------------------ D1 giả lập

class Stmt {
  constructor(
    private db: DatabaseSync,
    private sql: string,
    private params: SQLInputValue[] = [],
  ) {}
  bind(...params: unknown[]): Stmt {
    return new Stmt(this.db, this.sql, params.map((p) => (p === undefined ? null : (p as SQLInputValue))));
  }
  async first<T>(): Promise<T | null> {
    return ((this.db.prepare(this.sql).get(...this.params) as T) ?? null) as T | null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.params) as T[] };
  }
  async run() {
    const r = this.db.prepare(this.sql).run(...this.params);
    return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
  }
}

function fakeD1(db: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => new Stmt(db, sql),
    batch: async (stmts: Stmt[]) => {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  } as unknown as D1Database;
}

// ------------------------------------------------------------------ chuẩn bị

const sqlite = new DatabaseSync(":memory:");
for (const f of readdirSync(join(ROOT, "migrations")).filter((n) => n.endsWith(".sql")).sort()) {
  sqlite.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
}
sqlite.exec(readFileSync(join(ROOT, "data", "build", "sync.sql"), "utf8"));

const OWNER = 111;

/** Workers AI giả: ghi lại lệnh gọi, trả về vài byte "OGG". failAi = true thì báo lỗi (vd hết hạn mức). */
const aiCalls: { model: string; inputs: Record<string, unknown>; options?: Record<string, unknown> }[] = [];
let failAi = false;
const fakeAi = {
  async run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>) {
    aiCalls.push({ model, inputs, options });
    if (failAi) throw new Error("3036: Account limited: daily free allocation exceeded");
    return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]));
  },
};
const ALL_DAY = "00:00-23:59";
/** Khung ngược (bắt đầu sau kết thúc) = luôn ngoài giờ. */
const NEVER = "23:59-00:00";
const env: Env = {
  DB: fakeD1(sqlite),
  TIMEZONE: "Asia/Ho_Chi_Minh",
  SEND_SLOTS: "08:00,11:30,14:00,17:30,21:00",
  DAILY_VOCAB_QUOTA: "0",
  DAILY_EXPRESSION_QUOTA: "1",
  DAILY_DRILL_QUOTA: "1",
  // Kịch bản lệnh / nút chạy giờ nào cũng được: mở khung từ vựng cả ngày; kịch bản cron tự đặt lại.
  VOCAB_HOURS: ALL_DAY,
  ANTHROPIC_MODEL: "claude-haiku-5-5",
  TELEGRAM_BOT_TOKEN: "123:TEST",
  OWNER_TELEGRAM_ID: String(OWNER),
  WEBHOOK_SECRET: "s",
  ANTHROPIC_API_KEY: "", // không gọi Claude thật
  AI: fakeAi,
};

interface Call {
  method: string;
  payload: Record<string, any>;
}
const calls: Call[] = [];
let nextMsgId = 1000;

const botInfo = {
  id: 1,
  is_bot: true,
  first_name: "NABOT",
  username: "nabot_test_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as BotInfo;

/** Đặt chuỗi này thì lần editMessageText kế tiếp bị Telegram giả từ chối với mô tả đó. */
let failNextEdit: string | null = null;

function fakeTelegram(api: Api) {
  api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, any> });
    if (method === "editMessageText" && failNextEdit) {
      const description = failNextEdit;
      failNextEdit = null;
      return { ok: false, error_code: 400, description } as any;
    }
    const result =
      method === "sendMessage"
        ? { message_id: nextMsgId++, date: 0, chat: { id: OWNER, type: "private" } }
        : method === "sendVoice"
          ? { message_id: nextMsgId++, date: 0, chat: { id: OWNER, type: "private" }, voice: { file_id: `VOICE_${nextMsgId}`, file_unique_id: "u", duration: 2 } }
          : true;
    return { ok: true, result } as any;
  });
}

let updateId = 1;
async function send(update: Partial<Update>): Promise<Call[]> {
  const bot = await createBot(env, botInfo);
  fakeTelegram(bot.api);
  const start = calls.length;
  await bot.handleUpdate({ update_id: updateId++, ...update } as Update);
  return calls.slice(start);
}

const chat = { id: OWNER, type: "private" as const, first_name: "Me" };
const me = { id: OWNER, is_bot: false, first_name: "Me" };

function command(text: string, from = me) {
  const cmd = text.split(" ")[0];
  return send({
    message: {
      message_id: nextMsgId++,
      date: 0,
      chat,
      from,
      text,
      entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: cmd.length }] : [],
    } as any,
  });
}

function press(data: string, keyboard: any = undefined) {
  return send({
    callback_query: {
      id: String(updateId),
      from: me,
      chat_instance: "x",
      data,
      message: { message_id: 1, date: 0, chat, text: "card", reply_markup: keyboard },
    } as any,
  });
}

const textOf = (cs: Call[]) => cs.filter((c) => c.payload.text).map((c) => c.payload.text as string).join("\n---\n");
const buttons = (c: Call) =>
  ((c.payload.reply_markup?.inline_keyboard ?? []) as any[][]).flat().map((b) => b.callback_data as string);
const q = <T>(sql: string, ...p: SQLInputValue[]) => sqlite.prepare(sql).get(...p) as T;

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✔ ${name}`);
  } catch (err) {
    console.error(`✘ ${name}`);
    throw err;
  }
}

// ------------------------------------------------------------------ kịch bản

await test("/start trả về hướng dẫn", async () => {
  const out = await command("/start");
  assert.match(textOf(out), /NABOT/);
});

await test("người lạ bị bỏ qua", async () => {
  const out = await command("/vocab", { id: 999, is_bot: false, first_name: "X" });
  assert.equal(out.length, 0);
});

await test("/topic hiện các nhóm; mở nhóm ra chủ đề con (theo PDF TOEIC), bấm chọn thì lưu cho tuần này", async () => {
  const out = await command("/topic");
  const msg = out.find((c) => c.method === "sendMessage")!;
  const groups = q<{ n: number }>("SELECT COUNT(*) AS n FROM topics WHERE parent_id IS NULL AND is_active = 1").n;
  assert.ok(groups >= 10, "đủ các nhóm");
  assert.equal(buttons(msg).length, groups);
  assert.match(msg.payload.text, /mặc định, chưa chọn/);
  assert.ok(q<{ n: number }>("SELECT COUNT(*) AS n FROM topics WHERE parent_id IS NOT NULL").n >= 44, "mỗi nhóm PDF là 1 chủ đề");
  // Từ vựng không còn dồn vào vài chủ đề lớn: mỗi nhóm trong PDF có từ riêng.
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM vocabulary v JOIN topics t ON t.id = v.topic_id WHERE t.key = 'contracts'").n, 18);
  const tech = q<{ id: number }>("SELECT id FROM topics WHERE key = 'tech'");
  const sw = q<{ id: number }>("SELECT id FROM topics WHERE key = 'software'");
  const opened = await press(`tg:${tech.id}`);
  const markup = opened.find((c) => c.method === "editMessageReplyMarkup")!;
  const sub = markup.payload.reply_markup.inline_keyboard.flat().map((b: { callback_data: string }) => b.callback_data);
  assert.ok(sub.includes(`topic:${sw.id}`));
  assert.equal(sub.at(-1), "tg:0");
  const after = await press(`topic:${sw.id}`);
  assert.ok(after.some((c) => c.method === "editMessageText" && /Công nghệ › Phần mềm/.test(c.payload.text)));
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM topic_weeks").n, 1);
});

await test("bấm lại chủ đề đang chọn: không báo lỗi, chỉ tắt vòng xoay của nút", async () => {
  const wp = q<{ id: number }>("SELECT id FROM topics WHERE key = 'software'");
  failNextEdit = "Bad Request: message is not modified: specified new message content and reply markup are exactly the same";
  const out = await press(`topic:${wp.id}`);
  assert.equal(failNextEdit, null, "Telegram giả đã từ chối lần sửa tin");
  assert.ok(!out.some((c) => c.method === "sendMessage"), "không gửi tin ⚠️ lỗi");
  assert.ok(out.some((c) => c.method === "answerCallbackQuery"));
});

// ------------------------------------------------------------------ helpers

const cronApi = () => {
  const api = new Api(env.TELEGRAM_BOT_TOKEN);
  fakeTelegram(api);
  return api;
};
/** Giờ Việt Nam -> Date. */
const vn = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+07:00`);
const reviewRow = (type: string, id: number) =>
  q<{ status: string; next_review_at: string | null; awaiting_since: string | null; nag_count: number }>(
    "SELECT status, next_review_at, awaiting_since, nag_count FROM review_items WHERE item_type=? AND item_id=?",
    type,
    id,
  );
const makeDue = (type: string, id: number) =>
  sqlite.prepare("UPDATE review_items SET next_review_at = '2000-01-01T00:00:00Z' WHERE item_type=? AND item_id=?").run(type, id);
const resetLearning = () =>
  sqlite.exec("DELETE FROM send_log; DELETE FROM review_items; DELETE FROM attempts; DELETE FROM settings; DELETE FROM slot_runs; DELETE FROM conversation_state;");
const cardId = (c: Call) => Number(buttons(c)[0].split(":")[2]);
const vocabCards = (cs: Call[]) => cs.filter((c) => c.method === "sendMessage" && /📘/.test(c.payload.text ?? ""));
const lastVocabId = () => q<{ item_id: number }>("SELECT item_id FROM send_log WHERE item_type='vocab' ORDER BY id DESC LIMIT 1").item_id;

// ------------------------------------------------------------------ từ vựng: từng từ một

const vocabIds: number[] = [];
await test("/vocab: 1 từ đúng chủ đề tuần; gõ lại vẫn là từ đó (🔔), chưa bấm Đã nhớ thì không sang từ mới", async () => {
  const first = vocabCards(await command("/vocab"))[0];
  assert.match(first.payload.text, /#Software/);
  const id = cardId(first);
  assert.deepEqual(buttons(first), [`rv:v:${id}:rem`, `fav:v:${id}`, `tts:v:${id}`], "không còn Ôn lại sau / Học sau");
  for (let i = 0; i < 4; i++) {
    const again = vocabCards(await command("/vocab"))[0];
    assert.equal(cardId(again), id, "vẫn là từ đang học");
    assert.match(again.payload.text, /🔔 Nhắc lại/);
  }
  assert.equal(q<{ n: number }>("SELECT COUNT(DISTINCT item_id) AS n FROM send_log WHERE item_type='vocab'").n, 1);
  assert.equal(reviewRow("vocab", id).nag_count, 4);
  vocabIds.push(id);
});

await test("bấm Đã nhớ: thôi nhắc, gửi ngay từ mới; Đã nhớ là xong (không ôn giãn cách)", async () => {
  const a = vocabIds[0];
  const out = await press(`rv:v:${a}:rem`);
  const edit = out.find((c) => c.method === "editMessageText")!;
  assert.match(edit.payload.text, /Đã nhớ — không nhắc lại nữa/);
  assert.deepEqual(buttons(edit), [`fav:v:${a}`, `tts:v:${a}`]);
  const row = reviewRow("vocab", a);
  assert.equal(row.status, "remembered");
  assert.equal(row.next_review_at, null);
  assert.equal(row.awaiting_since, null);
  const next = vocabCards(out);
  assert.equal(next.length, 1, "gửi luôn 1 từ mới");
  const b = cardId(next[0]);
  assert.notEqual(b, a);
  vocabIds.push(b);

  // Ngoài khung giờ từ vựng: bấm Đã nhớ thì hẹn sáng mai, không gửi từ mới lúc đêm.
  env.VOCAB_HOURS = NEVER;
  const night = await press(`rv:v:${b}:rem`);
  env.VOCAB_HOURS = ALL_DAY;
  assert.equal(vocabCards(night).length, 0);
  assert.match(textOf(night), /Từ mới sẽ được gửi lúc 23:59 sáng mai/);
  // /vocab lúc đó thì nhận từ mới.
  const c = cardId(vocabCards(await command("/vocab"))[0]);
  assert.ok(![a, b].includes(c));
  vocabIds.push(c);
});

await test("yêu thích bật/tắt và đổi nhãn nút", async () => {
  const id = vocabIds[0];
  const kb = { inline_keyboard: [[{ text: "⭐ Lưu", callback_data: `fav:v:${id}` }]] };
  const on = await press(`fav:v:${id}`, kb);
  assert.equal(on.find((c) => c.method === "editMessageReplyMarkup")!.payload.reply_markup.inline_keyboard[0][0].text, "★ Đã lưu");
  await press(`fav:v:${id}`, kb);
  assert.equal(q<{ f: number }>("SELECT is_favorite AS f FROM review_items WHERE item_type='vocab' AND item_id=?", id).f, 0);
});

await test("/idiom: 1 thành ngữ/ngày (mặc định), không nhắc lại; đủ thì hỏi học thêm", async () => {
  const msg = (await command("/idiom")).find((c) => c.method === "sendMessage")!;
  assert.match(msg.payload.text, /💬|🗣/);
  const id = cardId(msg);
  assert.deepEqual(buttons(msg), [`rv:e:${id}:rem`, `fav:e:${id}`, `tts:e:${id}`]);
  const row = reviewRow("expression", id);
  assert.equal(row.awaiting_since, null, "thành ngữ không vào vòng nhắc");
  assert.equal(row.next_review_at, null);
  const out = await command("/idiom");
  assert.match(textOf(out), /đủ 1 thành ngữ/);
  assert.deepEqual(buttons(out.find((c) => c.method === "sendMessage")!), ["more:e"]);
});

await test("/add từ đã có thì không gọi Claude", async () => {
  const out = await command("/add Deploy");
  assert.match(textOf(out), /đã có trong kho/);
});

await test("/add từ mới khi chưa có API key thì báo lỗi rõ ràng", async () => {
  const out = await command("/add take ownership #work");
  assert.match(textOf(out), /ANTHROPIC_API_KEY/);
});

await test("/add không có nội dung thì hiện hướng dẫn", async () => {
  assert.match(textOf(await command("/add")), /Cách dùng/);
});

await test("Hoàn tác không xóa được mục từ CSV", async () => {
  const out = await press(`undo:v:${vocabIds[1]}`);
  assert.ok(out.some((c) => c.method === "answerCallbackQuery" && /Không xóa được/.test(c.payload.text)));
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM vocabulary WHERE id=?", vocabIds[1]).n, 1);
});

await test("/settings: từ vựng học từng từ; mặc định 1 thành ngữ – 1 câu dịch, chỉnh bằng nút và lệnh, reset", async () => {
  const out = await command("/settings");
  const msg = out.find((c) => c.method === "sendMessage")!;
  assert.match(msg.payload.text, /Từ vựng: <b>từng từ một<\/b>/);
  assert.match(msg.payload.text, /Thành ngữ: <b>1<\/b> <i>\(mặc định\)/);
  assert.match(msg.payload.text, /Câu dịch: <b>1<\/b>/);
  assert.ok(!buttons(msg).some((b) => b.startsWith("plan:vocab")), "không chỉnh số từ/ngày nữa");
  const plus = await press("plan:expression:+");
  assert.match(plus.find((c) => c.method === "editMessageText")!.payload.text, /Thành ngữ: <b>2<\/b> <i>\(tự đặt, mặc định 1\)/);
  await command("/settings drill 2");
  assert.equal(q<{ value: string }>("SELECT value FROM settings WHERE key='plan.drill'").value, "2");
  assert.match(textOf(await command("/settings drill 99")), /từ 0 đến 10/);
  await press("plan:expression:-");
  await press("plan:expression:-");
  const floor = await press("plan:expression:-");
  assert.ok(floor.some((c) => c.method === "answerCallbackQuery" && /Giới hạn/.test(c.payload.text)), "không xuống dưới 0");
  await command("/settings reset");
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM settings").n, 0);
});

await test("/translate gửi câu dịch, tin nhắn tiếp theo là bài làm (chưa có API key thì vẫn hiện đáp án)", async () => {
  const out = await command("/translate");
  const msg = out.find((c) => c.method === "sendMessage")!;
  assert.match(msg.payload.text, /Dịch sang tiếng Anh/);
  assert.ok(buttons(msg).some((b) => b.startsWith("dr:show:")));
  const drillId = Number(buttons(msg)[0].split(":")[2]);
  assert.ok(q<{ level: number }>("SELECT level FROM translation_drills WHERE id=?", drillId).level >= 2, "ưu tiên câu mức 2–3");
  const reply = await command("I am looking into the root cause.");
  const graded = reply.find((c) => c.method === "sendMessage")!;
  assert.match(graded.payload.text, /Chưa chấm được/);
  assert.match(graded.payload.text, /Đáp án mẫu/);
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM attempts WHERE item_id=?", drillId).n, 1);
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM conversation_state").n, 0, "đã thoát chế độ chờ");
  assert.match(textOf(await command("hello")), /\/help/);
});

await test("/translate đủ 1 câu/ngày thì hỏi học thêm; Xem đáp án thoát chế độ chờ", async () => {
  const out = await command("/translate");
  assert.match(textOf(out), /đủ 1 câu dịch/);
  const more = await press("more:d");
  const id = Number(buttons(more.find((c) => c.method === "sendMessage")!)[0].split(":")[2]);
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM conversation_state").n, 1);
  const shown = await press(`dr:show:${id}`);
  assert.ok(shown.some((c) => c.method === "sendMessage" && /Đáp án mẫu/.test(c.payload.text)));
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM conversation_state").n, 0);
});

await test("/more: menu học thêm; 📘 là từ đang học (không mở từ mới khi chưa Đã nhớ)", async () => {
  const out = await command("/more");
  assert.deepEqual(buttons(out.find((c) => c.method === "sendMessage")!), ["more:v", "more:e", "more:d"]);
  const active = vocabIds[2];
  assert.equal(cardId(vocabCards(await press("more:v"))[0]), active);
});

await test("chia thành ngữ / câu dịch vào 5 khung: câu dịch cuối ngày", async () => {
  const plan = { vocab: 0, expression: 1, drill: 1 };
  assert.deepEqual(daySequence(plan), ["expression", "drill"]);
  const per = [0, 1, 2, 3, 4].map((i) => targetUpTo(plan, 5, i));
  assert.deepEqual(per[4], { vocab: 0, expression: 1, drill: 1 });
  assert.equal(per[3].drill, 0, "câu dịch chỉ ở khung cuối");
});

// ------------------------------------------------------------------ cron

await test("cron: từ chưa Đã nhớ được 🔔 nhắc mỗi giờ 07:00–22:00 mãi; không gửi từ mới; Đã nhớ ban đêm thì 07:00 mới có từ mới", async () => {
  resetLearning();
  delete env.VOCAB_HOURS; // mặc định 07:00–22:00
  const api = cronApi();
  const day = "2026-12-28";
  assert.deepEqual((await runScheduled(env, vn(day, "06:30"), api)).sent, [], "trước 07:00 chưa gửi");
  assert.deepEqual((await runScheduled(env, vn(day, "07:00"), api)).sent, ["vocab"]);
  const id = lastVocabId();
  assert.equal(reviewRow("vocab", id).awaiting_since, isoNow(vn(day, "07:00")));
  assert.deepEqual((await runScheduled(env, vn(day, "07:30"), api)).sent, [], "chưa đủ 1 giờ");

  const start = calls.length;
  assert.deepEqual((await runScheduled(env, vn(day, "08:00"), api)).sent, ["reminder"], "khung 08:00 chỉ nhắc từ, chưa tới lượt thành ngữ");
  const card = calls.slice(start).find((c) => c.method === "sendMessage")!;
  assert.match(card.payload.text, /🔔 Nhắc lại · bạn chưa trả lời/);
  assert.deepEqual(buttons(card), [`rv:v:${id}:rem`, `fav:v:${id}`, `tts:v:${id}`]);
  assert.equal(reviewRow("vocab", id).next_review_at, isoNow(vn(day, "09:00")));

  // Nhắc mãi, không giãn ra.
  sqlite.prepare("UPDATE review_items SET nag_count = 9, next_review_at = '2000-01-01T00:00:00Z' WHERE item_type='vocab' AND item_id=?").run(id);
  assert.deepEqual((await runScheduled(env, vn(day, "10:00"), api)).sent, ["reminder"]);
  assert.equal(reviewRow("vocab", id).nag_count, 10);
  assert.equal(reviewRow("vocab", id).next_review_at, isoNow(vn(day, "11:00")));

  // Khung giờ: thành ngữ 14:00, câu dịch 21:00 (kèm nhắc từ khi tới giờ).
  assert.deepEqual((await runScheduled(env, vn(day, "14:00"), api)).sent, ["reminder", "expression"]);
  assert.deepEqual((await runScheduled(env, vn(day, "21:00"), api)).sent, ["reminder", "drill"]);
  assert.deepEqual((await runScheduled(env, vn(day, "22:00"), api)).sent, ["reminder"], "22:00 vẫn trong khung");
  makeDue("vocab", id);
  assert.deepEqual((await runScheduled(env, vn(day, "22:30"), api)).sent, [], "sau 22:00 không nhắc");
  assert.equal(q<{ n: number }>("SELECT COUNT(DISTINCT item_id) AS n FROM send_log WHERE item_type='vocab'").n, 1, "cả ngày chỉ 1 từ");

  // Đã nhớ lúc đêm -> sáng hôm sau 07:00 mới gửi từ mới.
  env.VOCAB_HOURS = NEVER;
  await press(`rv:v:${id}:rem`);
  delete env.VOCAB_HOURS;
  const next = "2026-12-29";
  assert.deepEqual((await runScheduled(env, vn(next, "06:30"), api)).sent, []);
  assert.deepEqual((await runScheduled(env, vn(next, "07:00"), api)).sent, ["vocab"]);
  assert.notEqual(lastVocabId(), id);
  env.VOCAB_HOURS = ALL_DAY;
});

await test("cron dùng kế hoạch tự đặt (thành ngữ / câu dịch)", async () => {
  resetLearning();
  const api = cronApi();
  await command("/settings idiom 2");
  await command("/settings drill 0");
  const date = "2027-02-16";
  for (const t of ["08:00", "11:30", "14:00", "17:30", "21:00"]) await runScheduled(env, vn(date, t), api);
  const n = (type: string) =>
    q<{ n: number }>("SELECT COUNT(*) AS n FROM send_log WHERE local_date=? AND item_type=? AND is_review=0", date, type).n;
  assert.equal(n("expression"), 2);
  assert.equal(n("drill"), 0);
  assert.equal(n("vocab"), 1, "từ vựng không theo số lượng/ngày");
  await command("/settings reset");
});

await test("giờ nhắc chỉnh bằng /settings (0 = tắt: cron không gửi lại, /vocab vẫn xem được)", async () => {
  resetLearning();
  const api = cronApi();
  delete env.VOCAB_HOURS;
  const shown = (await command("/settings")).find((c) => c.method === "sendMessage")!;
  assert.match(shown.payload.text, /🔔 Nhắc lại từ đang học: mỗi <b>1<\/b> giờ \(07:00–22:00\) <i>\(mặc định\)/);
  const plus = await press("plan:remind:+");
  assert.match(plus.find((c) => c.method === "editMessageText")!.payload.text, /mỗi <b>2<\/b> giờ .*<i>\(tự đặt, mặc định 1\)/);
  assert.match(textOf(await command("/settings remind 99")), /từ 0 \(tắt\) đến 12/);
  assert.match(textOf(await command("/settings remind 0")), /Nhắc lại từ đang học: <b>tắt<\/b>/);
  const day = "2026-12-31";
  await runScheduled(env, vn(day, "07:00"), api);
  const id = lastVocabId();
  assert.equal(reviewRow("vocab", id).next_review_at, null);
  assert.deepEqual((await runScheduled(env, vn(day, "15:30"), api)).sent, []);
  await command("/settings reset");
  env.VOCAB_HOURS = ALL_DAY;
});

// ------------------------------------------------------------------ /stats

const todayVN = localTime(new Date(), env.TIMEZONE!).date;
/** Giờ Việt Nam (UTC+7, không có giờ mùa hè) -> ISO UTC như trong DB. */
const vnToUtc = (date: string, hhmm: string) => isoNow(new Date(`${date}T${hhmm}:00+07:00`));
const statsMsg = async () => (await command("/stats")).find((c) => c.method === "sendMessage")!;
const logRow = (type: string, id: number, localDate: string, response: string | null, respondedAt: string | null) =>
  sqlite
    .prepare(
      `INSERT INTO send_log (item_type, item_id, sent_at, local_date, trigger, is_review, response, responded_at)
       VALUES (?, ?, ?, ?, 'command', 0, ?, ?)`,
    )
    .run(type, id, vnToUtc(localDate, "08:00"), localDate, response, respondedAt);

await test("/stats: hôm nay, tuần này (giờ địa phương), tổng và từ đang học", async () => {
  resetLearning();
  const a = cardId(vocabCards(await command("/vocab"))[0]);
  const b = cardId(vocabCards(await press(`rv:v:${a}:rem`))[0]); // Đã nhớ -> từ mới b
  await command("/idiom");
  await press(`fav:v:${a}`);
  await command("/vocab"); // nhắc lại b
  const other = q<{ id: number }>("SELECT id FROM vocabulary WHERE id NOT IN (?, ?) LIMIT 1", a, b).id;
  sqlite.prepare("INSERT INTO review_items (item_type, item_id, status, stage) VALUES ('vocab', ?, 'remembered', 5)").run(other);
  sqlite.exec(`INSERT INTO vocabulary (word, word_key, meaning_vi, source) VALUES ('stats-user-word', 'stats-user-word', 'x', 'user');
               INSERT INTO expressions (phrase, phrase_key, meaning_vi, source) VALUES ('stats user phrase', 'stats user phrase', 'x', 'user');`);
  const monday = isoWeekStart(todayVN);
  logRow("vocab", other, addLocalDays(monday, -1), null, null); // tuần trước: không tính
  const att = sqlite.prepare("INSERT INTO attempts (kind, item_type, item_id, user_text, score, created_at) VALUES ('translate', 'drill', 1, 'x', ?, ?)");
  att.run(8, vnToUtc(monday, "00:30"));
  att.run(2, vnToUtc(addLocalDays(monday, -1), "23:30"));
  att.run(6, isoNow());
  att.run(null, isoNow());

  const msg = await statsMsg();
  const text = msg.payload.text as string;
  const word = q<{ word: string }>("SELECT word FROM vocabulary WHERE id=?", b).word;
  assert.match(text, /📘 Từ mới: <b>2<\/b> · 🔔 nhắc lại: <b>1<\/b> lần\n/);
  assert.match(text, /💬 Thành ngữ: <b>1\/1<\/b> ✅\n/);
  assert.match(text, /📝 Câu dịch: <b>0\/1<\/b>\n/);
  assert.match(text, /Tuần này<\/b> \(\d{4}-W\d{2} · Phần mềm/);
  assert.match(text, /📘 Từ mới: <b>2<\/b>\n/);
  assert.match(text, /✅ Đã nhớ: <b>1<\/b>\n/);
  assert.match(text, /📝 Câu đã dịch: <b>3<\/b> · điểm TB <b>7<\/b>\/10/);
  assert.match(text, /📚 Đang học: <b>1<\/b> từ · 🎓 Đã thuộc: <b>2<\/b> từ/);
  assert.match(text, /⭐ Yêu thích: <b>1<\/b> · ✍️ Bạn tự thêm: <b>2<\/b>/);
  assert.ok(text.includes(`Từ đang học</b>: <b>${esc(word)}</b>`));
  assert.match(text, /Đã nhắc 1 lần/);
  assert.deepEqual(buttons(msg), ["more:v"]);
});

await test("/stats: chuỗi ngày học liên tiếp theo giờ địa phương", async () => {
  sqlite.exec("DELETE FROM send_log; DELETE FROM attempts;");
  assert.match((await statsMsg()).payload.text, /Chưa có chuỗi ngày học/);
  const d = (n: number) => addLocalDays(todayVN, -n);
  logRow("vocab", 1, d(1), "remembered", vnToUtc(d(1), "12:00"));
  sqlite.prepare("INSERT INTO attempts (kind, item_type, item_id, user_text, score, created_at) VALUES ('translate', 'drill', 1, 'x', 5, ?)").run(vnToUtc(d(2), "00:30"));
  logRow("expression", 1, d(4), "later", vnToUtc(d(4), "20:00"));
  const before = (await statsMsg()).payload.text as string;
  assert.match(before, /Chuỗi <b>2<\/b> ngày liên tiếp <i>\(hôm nay chưa học/);
  const msg = vocabCards(await press("more:v"))[0];
  await press(`rv:v:${cardId(msg)}:rem`);
  const after = (await statsMsg()).payload.text as string;
  assert.match(after, /Chuỗi <b>3<\/b> ngày liên tiếp\n/);
});

// ------------------------------------------------------------------ ôn tập tuần

/** Đặt sẵn từ đã nhớ: check_due = ngày tới lượt ôn, mastery = số lần ôn đúng trước đó. */
const remembered = (ids: number[], checkDue: string | null, mastery = 0) => {
  const st = sqlite.prepare(
    "INSERT INTO review_items (item_type, item_id, status, stage, check_due, mastery) VALUES ('vocab', ?, 'remembered', 1, ?, ?)",
  );
  for (const id of ids) st.run(id, checkDue, mastery);
};
const seedWords = (n: number, offset = 0) =>
  (sqlite
    .prepare(
      "SELECT id FROM vocabulary WHERE is_active = 1 AND source = 'seed' AND meaning_vi <> '' AND example_en <> '' ORDER BY id LIMIT ? OFFSET ?",
    )
    .all(n, offset) as { id: number }[]).map((r) => r.id);
const question = (sessionId: number, idx: number) =>
  q<{ id: number; answer: number; item_id: number; kind: string }>(
    "SELECT id, answer, item_id, kind FROM quiz_questions WHERE session_id = ? AND idx = ?",
    sessionId,
    idx,
  );

const reviewRowQuiz = (id: number) =>
  q<{ mastery: number; check_due: string | null }>("SELECT mastery, check_due FROM review_items WHERE item_type='vocab' AND item_id=?", id);

await test("Đã nhớ từ vựng: vào lượt ôn Chủ nhật của tuần đó", async () => {
  resetLearning();
  const id = cardId(vocabCards(await command("/vocab"))[0]);
  await press(`rv:v:${id}:rem`);
  const sunday = addLocalDays(isoWeekStart(todayVN), 6);
  assert.equal(q<{ check_due: string }>("SELECT check_due FROM review_items WHERE item_type='vocab' AND item_id=?", id).check_due, sunday);
});

await test("ôn tuần: Chủ nhật 09:00 mời ôn, tạm dừng từ mới; trắc nghiệm 4 dạng; đúng hẹn 4 tuần, sai thì học lại trước từ mới", async () => {
  resetLearning();
  sqlite.exec("DELETE FROM quiz_questions; DELETE FROM quiz_sessions;");
  delete env.VOCAB_HOURS;
  const api = cronApi();
  const sun = "2027-03-07"; // Chủ nhật, tuần 2027-W09
  const fresh = seedWords(6);
  const [old, notYet, mastered] = seedWords(3, 6);
  remembered(fresh, sun);
  remembered([old], "2027-02-07", 1); // từ cũ quá hạn, đã đúng 1 lần
  remembered([notYet], "2027-04-04"); // chưa tới hạn
  remembered([mastered], "2027-02-07", 3); // đã thuộc hẳn

  assert.deepEqual((await runScheduled(env, vn("2027-03-06", "10:00"), api)).sent, ["vocab"], "thứ Bảy chưa ôn");
  resetLearning();
  remembered(fresh, sun);
  remembered([old], "2027-02-07", 1);
  remembered([notYet], "2027-04-04");
  remembered([mastered], "2027-02-07", 3);
  assert.deepEqual((await runScheduled(env, vn(sun, "08:30"), api)).sent, ["vocab"], "trước 09:00 chưa mời");
  // Bỏ từ đang học để thấy rõ việc tạm dừng.
  sqlite.exec("DELETE FROM review_items WHERE status = 'learning'");

  let start = calls.length;
  assert.deepEqual((await runScheduled(env, vn(sun, "09:00"), api)).sent, ["quiz"], "mời ôn, không gửi từ mới");
  const intro = calls.slice(start).find((c) => c.method === "sendMessage")!;
  assert.match(intro.payload.text, /Ôn tập tuần 2027-W09<\/b> — <b>7<\/b> từ/);
  const session = q<{ id: number; total: number }>("SELECT id, total FROM quiz_sessions WHERE week_label = '2027-W09'");
  assert.equal(session.total, 7);
  assert.deepEqual(buttons(intro), [`qz:go:${session.id}`]);
  const items = (sqlite.prepare("SELECT item_id FROM quiz_questions WHERE session_id = ? ORDER BY idx").all(session.id) as { item_id: number }[]).map((r) => r.item_id);
  assert.deepEqual(items.slice(0, 6), fresh, "từ của tuần trước, từ cũ sau");
  assert.equal(items[6], old);
  assert.deepEqual((await runScheduled(env, vn(sun, "09:30"), api)).sent, [], "đang ôn dở: tạm dừng từ vựng");

  // Bắt đầu: câu 1 (nghĩa -> từ), 4 phương án, đáp án nằm trong đó.
  start = calls.length;
  await press(`qz:go:${session.id}`);
  const q0 = question(session.id, 0);
  const first = calls.slice(start).find((c) => c.method === "sendMessage")!;
  assert.match(first.payload.text, /câu 1\/7/);
  assert.equal(q0.kind, "meaning");
  assert.equal(buttons(first).length, 4);
  assert.ok(buttons(first).every((b, i) => b === `qa:${q0.id}:${i}`));

  // Trả lời: câu 2 (idx 1) sai, còn lại đúng.
  for (let i = 0; i < 7; i++) {
    const qi = question(session.id, i);
    const opt = i === 1 ? (qi.answer + 1) % 4 : qi.answer;
    start = calls.length;
    const out = await press(`qa:${qi.id}:${opt}`);
    const edit = out.find((c) => c.method === "editMessageText")!;
    assert.match(edit.payload.text, i === 1 ? /❌ Bạn chọn/ : /✅ <b>Đúng!<\/b>/);
    assert.deepEqual(buttons(edit), [`tts:v:${qi.item_id}`]);
    if (i === 0) {
      const again = await press(`qa:${qi.id}:${opt}`);
      assert.ok(again.some((c) => c.method === "answerCallbackQuery" && /đã trả lời/.test(c.payload.text)), "bấm lại không tính 2 lần");
    }
    if (i < 6) {
      const next = question(session.id, i + 1);
      if (next.kind === "listen") {
        const voice = out.find((c) => c.method === "sendVoice")!;
        const word = q<{ word: string }>("SELECT word FROM vocabulary WHERE id = ?", next.item_id).word;
        assert.ok(!voice.payload.caption.includes(word), "chú thích tin thoại không lộ đáp án");
      }
    }
  }
  const kinds = (sqlite.prepare("SELECT kind FROM quiz_questions WHERE session_id = ? ORDER BY idx").all(session.id) as { kind: string }[]).map((r) => r.kind);
  assert.deepEqual(kinds.slice(0, 4).filter((k) => k !== "meaning").sort(), ["listen", "word", ...(kinds[2] === "cloze" ? ["cloze"] : [])].sort());

  const wrongId = question(session.id, 1).item_id;
  const wrong = q<{ status: string; relearn: number; check_due: string | null; mastery: number }>(
    "SELECT status, relearn, check_due, mastery FROM review_items WHERE item_type='vocab' AND item_id=?",
    wrongId,
  );
  assert.deepEqual({ ...wrong }, { status: "learning", relearn: 1, check_due: null, mastery: 0 });
  const right = reviewRowQuiz(fresh[0]);
  assert.deepEqual({ ...right }, { mastery: 1, check_due: "2027-04-04" }, "đúng: hẹn ôn lại sau 4 tuần");
  assert.deepEqual({ ...reviewRowQuiz(old) }, { mastery: 2, check_due: "2027-04-04" });

  const summary = textOf(calls.slice(start));
  assert.match(summary, /Ôn tập tuần 2027-W09<\/b>: <b>6\/7<\/b> đúng/);
  assert.match(summary, /Học lại/);
  assert.match(summary, /🔥 <b>1<\/b> tuần ôn liên tiếp/);
  // Xong ôn: gửi ngay từ sai để học lại (trước từ mới).
  const relearn = vocabCards(calls.slice(start)).at(-1)!;
  assert.equal(cardId(relearn), wrongId);
  assert.match(relearn.payload.text, /🔁 Ôn tập/);
  assert.equal(q<{ f: string | null }>("SELECT finished_at AS f FROM quiz_sessions WHERE id = ?", session.id).f !== null, true);

  const evening = (await runScheduled(env, vn(sun, "20:00"), api)).sent;
  assert.ok(!evening.includes("quiz-reminder"), "đã xong thì không nhắc ôn");
  assert.deepEqual(evening, ["reminder"], "vòng từ vựng chạy lại: nhắc từ đang học lại");
  assert.match((await statsMsg()).payload.text, /📝 Ôn tập tuần gần nhất \(2027-W09\): <b>6\/7<\/b> đúng/);
  env.VOCAB_HOURS = ALL_DAY;
});

await test("ôn tuần: 20:00 Chủ nhật chưa làm thì nhắc 1 lần; tuần không có từ thì không mời", async () => {
  resetLearning();
  delete env.VOCAB_HOURS;
  const api = cronApi();
  assert.deepEqual((await runScheduled(env, vn("2027-03-21", "09:00"), api)).sent, ["vocab"], "không có từ để ôn: chạy như thường");
  resetLearning();
  const sun = "2027-03-14";
  remembered(seedWords(2), sun);
  assert.deepEqual((await runScheduled(env, vn(sun, "09:00"), api)).sent, ["quiz"]);
  assert.deepEqual((await runScheduled(env, vn(sun, "19:30"), api)).sent, []);
  const start = calls.length;
  assert.deepEqual((await runScheduled(env, vn(sun, "20:00"), api)).sent, ["quiz-reminder"]);
  assert.match(textOf(calls.slice(start)), /còn <b>2<\/b> câu ôn tập tuần 2027-W10/);
  assert.deepEqual((await runScheduled(env, vn(sun, "20:30"), api)).sent, [], "chỉ nhắc 1 lần");
  env.VOCAB_HOURS = ALL_DAY;
});

await test("/review: chưa có từ thì báo; có từ Đã nhớ trong tuần thì làm sớm được", async () => {
  resetLearning();
  sqlite.exec("DELETE FROM quiz_questions; DELETE FROM quiz_sessions;");
  assert.match(textOf(await command("/review")), /chưa có từ nào để ôn/);
  remembered(seedWords(3), addLocalDays(isoWeekStart(todayVN), 6));
  const out = await command("/review");
  assert.ok(out.some((c) => c.method === "sendMessage" && /câu 1\/3/.test(c.payload.text)));
  sqlite.exec("DELETE FROM quiz_questions; DELETE FROM quiz_sessions;");
});

await test("đầu tuần: tự nhắc chọn chủ đề (1 lần/tuần, bỏ qua nếu tuần đó đã chọn)", async () => {
  const api = cronApi();
  // 2027-01-11 là thứ Hai, tuần 2027-W02 chưa chọn chủ đề.
  let start = calls.length;
  const mon = await runScheduled(env, vn("2027-01-11", "08:00"), api);
  assert.equal(mon.topicPrompt, true);
  const prompt = calls.slice(start).find((c) => c.method === "sendMessage" && /Tuần mới/.test(c.payload.text))!;
  assert.match(prompt.payload.text, /Tuần mới 2027-W02/);
  assert.match(prompt.payload.text, /Không chọn thì bot dùng tiếp chủ đề <b>/);
  assert.equal(buttons(prompt).length, q<{ n: number }>("SELECT COUNT(*) AS n FROM topics WHERE parent_id IS NULL").n);
  assert.ok(buttons(prompt).every((b) => /^(topic|tg):\d+$/.test(b)));
  // Khung sau cùng tuần: không nhắc lại.
  start = calls.length;
  assert.equal((await runScheduled(env, vn("2027-01-11", "11:30"), api)).topicPrompt, false);
  assert.ok(!calls.slice(start).some((c) => /Tuần mới/.test(c.payload.text ?? "")));
  // Tuần đã chọn chủ đề từ trước thì không nhắc.
  const wp = q<{ id: number }>("SELECT id FROM topics WHERE key = 'software'").id;
  sqlite.prepare("INSERT INTO topic_weeks (week_label, topic_id) VALUES ('2027-W03', ?)").run(wp);
  assert.equal((await runScheduled(env, vn("2027-01-18", "08:00"), api)).topicPrompt, false);
  // Lỡ sáng thứ Hai (cron lỗi) thì khung chạy kế tiếp trong tuần sẽ nhắc.
  assert.equal((await runScheduled(env, vn("2027-01-26", "14:00"), api)).topicPrompt, true);
});

// ------------------------------------------------------------------ phát âm

await test("🔊 Nghe: Workers AI đọc từ 2 lần + câu ví dụ, gửi tin thoại dưới thẻ; nghe lại dùng file_id đã lưu", async () => {
  const v = q<{ id: number; word: string; example_en: string }>(
    "SELECT id, word, example_en FROM vocabulary WHERE example_en <> '' AND is_active = 1 LIMIT 1",
  );
  sqlite.exec("DELETE FROM audio_cache"); // phần ôn tuần (câu nghe) có thể đã lưu sẵn
  const before = aiCalls.length;
  const out = await press(`tts:v:${v.id}`);
  assert.equal(aiCalls.length, before + 1);
  const call = aiCalls[aiCalls.length - 1];
  assert.equal(call.model, "@cf/deepgram/aura-1");
  assert.deepEqual(call.inputs, { text: `${v.word}. ... ${v.word}. ... ${v.example_en}`, speaker: "asteria", encoding: "opus", container: "ogg" });
  assert.ok(out.some((c) => c.method === "sendChatAction" && c.payload.action === "record_voice"));
  const voice = out.find((c) => c.method === "sendVoice")!;
  assert.ok(voice.payload.voice instanceof InputFile, "tạo mới thì tải file lên");
  assert.equal(voice.payload.reply_parameters.message_id, 1, "trả lời ngay dưới thẻ");
  assert.match(voice.payload.caption, /🔊 <b>/);
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM audio_cache").n, 1);

  const again = await press(`tts:v:${v.id}`);
  assert.equal(aiCalls.length, before + 1, "không gọi Workers AI lần nữa");
  const cached = again.find((c) => c.method === "sendVoice")!;
  assert.match(cached.payload.voice, /^VOICE_\d+$/, "gửi lại bằng file_id");
});

await test("🔊 Nghe đáp án mẫu câu dịch; báo lỗi rõ khi hết hạn mức hoặc chưa bật Workers AI", async () => {
  const d = q<{ id: number; sample_en: string }>("SELECT id, sample_en FROM translation_drills WHERE sample_en <> '' LIMIT 1");
  const shown = await press(`dr:show:${d.id}`);
  const answer = shown.find((c) => c.method === "sendMessage" && /Đáp án mẫu/.test(c.payload.text))!;
  assert.deepEqual(buttons(answer), [`tts:d:${d.id}`, "more:d"]);
  await press(`tts:d:${d.id}`);
  assert.equal(aiCalls[aiCalls.length - 1].inputs.text, d.sample_en);

  const e = q<{ id: number }>("SELECT id FROM expressions WHERE is_active = 1 ORDER BY id DESC LIMIT 1").id;
  failAi = true;
  const quota = await press(`tts:e:${e}`);
  failAi = false;
  assert.match(textOf(quota), /hết hạn mức miễn phí hôm nay/);
  assert.ok(!quota.some((c) => c.method === "sendVoice"));

  const ai = env.AI;
  env.AI = undefined;
  const off = await press(`tts:e:${e}`);
  env.AI = ai;
  assert.match(textOf(off), /Chưa bật Workers AI/);
});

await test("thẻ HTML không có thẻ lạ (Telegram chỉ nhận b/i/code)", async () => {
  const html = calls.filter((c) => c.payload.parse_mode === "HTML").map((c) => (c.payload.text ?? c.payload.caption) as string);
  for (const t of html) {
    const tags = [...t.matchAll(/<\/?([a-z]+)[^>]*>/g)].map((m) => m[1]);
    for (const tag of tags) assert.ok(["b", "i", "s", "code", "tg"].includes(tag), `thẻ lạ <${tag}> trong: ${t.slice(0, 80)}`);
  }
});

console.log(`\n${passed} kịch bản đạt.`);
