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
const env: Env = {
  DB: fakeD1(sqlite),
  TIMEZONE: "Asia/Ho_Chi_Minh",
  SEND_SLOTS: "08:00,11:30,14:00,17:30,21:00",
  DAILY_VOCAB_QUOTA: "3",
  DAILY_EXPRESSION_QUOTA: "2",
  DAILY_DRILL_QUOTA: "1",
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

const sentVocabIds: number[] = [];
await test("/vocab gửi từng từ đúng chủ đề tuần, đủ 3 từ (mặc định) thì hỏi học thêm", async () => {
  for (let i = 0; i < 3; i++) {
    const out = await command("/vocab");
    const msg = out.find((c) => c.method === "sendMessage")!;
    assert.match(msg.payload.text, /📘/);
    assert.match(msg.payload.text, /#Software/);
    const btn = buttons(msg);
    assert.ok(btn.some((b) => /^rv:v:\d+:rem$/.test(b)));
    sentVocabIds.push(Number(btn[0].split(":")[2]));
  }
  assert.equal(new Set(sentVocabIds).size, 3, "không gửi trùng từ");
  const out = await command("/vocab");
  assert.match(textOf(out), /đã học đủ 3 từ mới/);
  assert.deepEqual(buttons(out.find((c) => c.method === "sendMessage")!), ["more:v"]);
  const more = await press("more:v");
  const extra = more.find((c) => c.method === "sendMessage" && /📘/.test(c.payload.text))!;
  sentVocabIds.push(Number(buttons(extra)[0].split(":")[2]));
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM send_log WHERE item_type='vocab'").n, 4);
});

await test("bấm Đã nhớ: lên mốc 1, ôn lại sau 3 ngày; Ôn lại sau: về mốc 0", async () => {
  const [a, b] = sentVocabIds;
  const out = await press(`rv:v:${a}:rem`);
  const edit = out.find((c) => c.method === "editMessageText")!;
  assert.match(edit.payload.text, /ôn lại sau 3 ngày/);
  assert.deepEqual(buttons(edit), [`fav:v:${a}`, `tts:v:${a}`]);
  assert.equal(q<{ stage: number }>("SELECT stage FROM review_items WHERE item_type='vocab' AND item_id=?", a).stage, 1);
  await press(`rv:v:${b}:later`);
  const rb = q<{ stage: number; times_forgot: number }>(
    "SELECT stage, times_forgot FROM review_items WHERE item_type='vocab' AND item_id=?",
    b,
  );
  assert.equal(rb.stage, 0);
  assert.equal(rb.times_forgot, 1);
  const log = q<{ response: string }>("SELECT response FROM send_log WHERE item_id=? AND item_type='vocab'", b);
  assert.equal(log.response, "later");
});

await test("bấm Đã nhớ đủ 5 lần thì coi là đã thuộc", async () => {
  const a = sentVocabIds[0];
  for (let i = 0; i < 4; i++) await press(`rv:v:${a}:rem`);
  const r = q<{ status: string; next_review_at: string | null }>(
    "SELECT status, next_review_at FROM review_items WHERE item_type='vocab' AND item_id=?",
    a,
  );
  assert.equal(r.status, "remembered");
  assert.equal(r.next_review_at, null);
});

await test("yêu thích bật/tắt và đổi nhãn nút", async () => {
  const id = sentVocabIds[2];
  const kb = { inline_keyboard: [[{ text: "⭐ Lưu", callback_data: `fav:v:${id}` }]] };
  const on = await press(`fav:v:${id}`, kb);
  assert.equal(on.find((c) => c.method === "editMessageReplyMarkup")!.payload.reply_markup.inline_keyboard[0][0].text, "★ Đã lưu");
  await press(`fav:v:${id}`, kb);
  assert.equal(q<{ f: number }>("SELECT is_favorite AS f FROM review_items WHERE item_type='vocab' AND item_id=?", id).f, 0);
});

await test("từ đến hạn ôn được gửi trước, không tính vào quota", async () => {
  const id = sentVocabIds[1];
  sqlite.prepare("UPDATE review_items SET next_review_at = '2000-01-01T00:00:00Z' WHERE item_type='vocab' AND item_id=?").run(id);
  const out = await command("/vocab");
  const msg = out.find((c) => c.method === "sendMessage")!;
  assert.match(msg.payload.text, /Ôn tập/);
  assert.equal(Number(buttons(msg)[0].split(":")[2]), id);
  const next = q<{ next_review_at: string }>("SELECT next_review_at FROM review_items WHERE item_type='vocab' AND item_id=?", id);
  assert.ok(next.next_review_at > "2026-01-01", "đã lùi lịch ôn sau khi gửi");
});

await test("/idiom gửi thành ngữ (chủ đề không có thì lấy chủ đề khác)", async () => {
  const out = await command("/idiom");
  const msg = out.find((c) => c.method === "sendMessage")!;
  assert.match(msg.payload.text, /💬|🗣/);
  const id = buttons(msg)[0].split(":")[2];
  assert.deepEqual(buttons(msg), [`rv:e:${id}:rem`, `rv:e:${id}:later`, `sv:e:${id}`, `fav:e:${id}`, `tts:e:${id}`]);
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
  const out = await press(`undo:v:${sentVocabIds[3]}`);
  assert.ok(out.some((c) => c.method === "answerCallbackQuery" && /Không xóa được/.test(c.payload.text)));
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM vocabulary WHERE id=?", sentVocabIds[3]).n, 1);
});


await test("/idiom: đủ 2 thành ngữ/ngày thì hỏi học thêm", async () => {
  await command("/idiom"); // lần 2 (lần 1 ở kịch bản trước)
  const out = await command("/idiom");
  assert.match(textOf(out), /đủ 2 thành ngữ/);
  assert.deepEqual(buttons(out.find((c) => c.method === "sendMessage")!), ["more:e"]);
});

await test("/settings hiện mặc định 3-2-1, chỉnh bằng nút và bằng lệnh, reset về mặc định", async () => {
  const out = await command("/settings");
  const msg = out.find((c) => c.method === "sendMessage")!;
  assert.match(msg.payload.text, /Từ vựng: <b>3<\/b> <i>\(mặc định\)/);
  assert.match(msg.payload.text, /Thành ngữ: <b>2<\/b>/);
  assert.match(msg.payload.text, /Câu dịch: <b>1<\/b>/);
  const plus = await press("plan:vocab:+");
  assert.match(plus.find((c) => c.method === "editMessageText")!.payload.text, /Từ vựng: <b>4<\/b> <i>\(tự đặt, mặc định 3\)/);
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
  // Tin nhắn sau đó không còn bị coi là bài làm.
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

await test("/more hiện menu học thêm, có nút ôn khi có từ đến hạn", async () => {
  sqlite.prepare("UPDATE review_items SET next_review_at = '2000-01-01T00:00:00Z', status='learning' WHERE item_type='vocab' AND item_id=?").run(sentVocabIds[2]);
  const out = await command("/more");
  const b = buttons(out.find((c) => c.method === "sendMessage")!);
  assert.deepEqual(b, ["more:v", "more:e", "more:d", "more:r"]);
  const rv = await press("more:r");
  // Từ này gửi rồi mà chưa bấm nút nên được gắn nhãn nhắc lại thay vì ôn tập.
  assert.ok(rv.some((c) => c.method === "sendMessage" && /🔔 Nhắc lại/.test(c.payload.text)));
});

await test("chia kế hoạch 3-2-1 vào 5 khung: xen kẽ từ/thành ngữ, câu dịch cuối ngày", async () => {
  const plan = { vocab: 3, expression: 2, drill: 1 };
  assert.deepEqual(daySequence(plan), ["vocab", "expression", "vocab", "expression", "vocab", "drill"]);
  const per = [0, 1, 2, 3, 4].map((i) => targetUpTo(plan, 5, i));
  assert.deepEqual(per[4], { vocab: 3, expression: 2, drill: 1 });
  assert.equal(per[3].drill, 0, "câu dịch chỉ ở khung cuối");
});

await test("cron cả ngày: gửi đúng 3-2-1, chạy lại cùng khung không gửi trùng, lỡ khung thì khung sau bù", async () => {
  const api = new Api(env.TELEGRAM_BOT_TOKEN);
  fakeTelegram(api);
  // Ngày giả định 2026-12-20 (giờ VN = UTC+7). Bỏ khung 11:30 để thử gửi bù.
  const utc = ["01:00", "07:00", "10:30", "14:00"]; // 08:00, 14:00, 17:30, 21:00 giờ VN
  const date = "2026-12-20";
  const results = [];
  for (const t of utc) results.push(await runScheduled(env, new Date(`${date}T${t}:00Z`), api));
  const again = await runScheduled(env, new Date(`${date}T14:05:00Z`), api);
  assert.equal(again.skipped, "already_ran");
  const none = await runScheduled(env, new Date(`${date}T02:00:00Z`), api); // 09:00 VN
  assert.equal(none.skipped, "no_slot");
  const count = (type: string) =>
    q<{ n: number }>(
      "SELECT COUNT(*) AS n FROM send_log WHERE local_date=? AND item_type=? AND trigger='schedule' AND is_review=0",
      date,
      type,
    ).n;
  assert.equal(count("vocab"), 3);
  assert.equal(count("expression"), 2);
  assert.equal(count("drill"), 1);
  assert.deepEqual(results[1].sent.filter((s) => s !== "review"), ["vocab", "expression"], "khung 14:00 gửi bù phần của 11:30");
  assert.ok(results[3].sent.includes("drill"), "câu dịch ở khung 21:00");
});

await test("cron dùng kế hoạch tự đặt", async () => {
  const api = new Api(env.TELEGRAM_BOT_TOKEN);
  fakeTelegram(api);
  await command("/settings vocab 5");
  await command("/settings drill 0");
  const date = "2027-02-16"; // ngày cố định, không trùng hôm nay (các test lệnh khác gửi mục vào hôm nay)
  for (const t of ["01:00", "04:30", "07:00", "10:30", "14:00"]) await runScheduled(env, new Date(`${date}T${t}:00Z`), api);
  const n = (type: string) =>
    q<{ n: number }>("SELECT COUNT(*) AS n FROM send_log WHERE local_date=? AND item_type=? AND is_review=0", date, type).n;
  assert.equal(n("vocab"), 5);
  assert.equal(n("expression"), 2);
  assert.equal(n("drill"), 0);
  await command("/settings reset");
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

await test("/stats: tiến độ hôm nay, tuần này (giờ địa phương) và tổng", async () => {
  // Bắt đầu sạch (các kịch bản cron ở trên ghi dữ liệu cho ngày khác).
  sqlite.exec("DELETE FROM send_log; DELETE FROM review_items; DELETE FROM attempts; DELETE FROM conversation_state; DELETE FROM settings;");
  const ids: number[] = [];
  for (let i = 0; i < 2; i++) {
    const msg = (await command("/vocab")).find((c) => c.method === "sendMessage")!;
    ids.push(Number(buttons(msg)[0].split(":")[2]));
  }
  await command("/idiom");
  const [a, b] = ids;
  await press(`rv:v:${a}:rem`);
  await press(`rv:v:${b}:later`);
  await press(`fav:v:${a}`);
  // Ôn 1 từ: không tính vào 2/3 từ mới.
  sqlite.prepare("UPDATE review_items SET next_review_at = '2000-01-01T00:00:00Z' WHERE item_type='vocab' AND item_id=?").run(b);
  assert.match(textOf(await command("/vocab")), /Ôn tập/);
  // 1 từ đã thuộc, 2 mục tự thêm.
  const other = q<{ id: number }>("SELECT id FROM vocabulary WHERE id NOT IN (?, ?) LIMIT 1", a, b).id;
  sqlite.prepare("INSERT INTO review_items (item_type, item_id, status, stage) VALUES ('vocab', ?, 'remembered', 5)").run(other);
  sqlite.exec(`INSERT INTO vocabulary (word, word_key, meaning_vi, source) VALUES ('stats-user-word', 'stats-user-word', 'x', 'user');
               INSERT INTO expressions (phrase, phrase_key, meaning_vi, source) VALUES ('stats user phrase', 'stats user phrase', 'x', 'user');`);
  // Từ mới tuần trước: không tính vào tuần này.
  const monday = isoWeekStart(todayVN);
  logRow("vocab", other, addLocalDays(monday, -1), null, null);
  // Bài dịch: 00:30 sáng thứ Hai (giờ VN) = 17:30 Chủ nhật UTC -> thuộc tuần này;
  // 23:30 tối Chủ nhật tuần trước (giờ VN) -> không tính.
  const att = sqlite.prepare("INSERT INTO attempts (kind, item_type, item_id, user_text, score, created_at) VALUES ('translate', 'drill', 1, 'x', ?, ?)");
  att.run(8, vnToUtc(monday, "00:30"));
  att.run(2, vnToUtc(addLocalDays(monday, -1), "23:30"));
  att.run(6, isoNow());
  att.run(null, isoNow()); // chưa chấm được: tính số câu, không tính điểm

  const text = (await statsMsg()).payload.text as string;
  assert.match(text, /📘 Từ mới: <b>2\/3<\/b>\n/);
  assert.match(text, /💬 Thành ngữ: <b>1\/2<\/b>\n/);
  assert.match(text, /📝 Câu dịch: <b>0\/1<\/b>\n/);
  assert.match(text, /🔁 Đã ôn: <b>1<\/b> từ/);
  assert.match(text, /Tuần này<\/b> \(\d{4}-W\d{2} · Phần mềm/);
  assert.match(text, /📘 Từ mới: <b>2<\/b>\n/);
  assert.match(text, /✅ Đã nhớ: <b>1<\/b> · 🔁 Ôn lại sau: <b>1<\/b>/);
  assert.match(text, /📝 Câu đã dịch: <b>3<\/b> · điểm TB <b>7<\/b>\/10/);
  assert.match(text, /📚 Đang học: <b>2<\/b> từ · 🎓 Đã thuộc: <b>1<\/b> từ/);
  assert.match(text, /⭐ Yêu thích: <b>1<\/b> · 📌 Học sau: <b>0<\/b> · ✍️ Bạn tự thêm: <b>2<\/b>/);
  assert.match(text, /không có mục nào đến hạn/);

  await command("/vocab");
  assert.match((await statsMsg()).payload.text, /📘 Từ mới: <b>3\/3<\/b> ✅/);
});

await test("/stats: từ đến hạn (tối đa 5, sớm nhất trước) và nút Ôn ngay", async () => {
  assert.equal((await statsMsg()).payload.reply_markup, undefined, "không có từ đến hạn thì không có nút");
  const words = sqlite
    .prepare("SELECT id, word FROM vocabulary WHERE source = 'seed' AND id NOT IN (SELECT item_id FROM review_items WHERE item_type='vocab') LIMIT 7")
    .all() as { id: number; word: string }[];
  words.forEach((w, i) =>
    sqlite
      .prepare("INSERT INTO review_items (item_type, item_id, status, stage, next_review_at) VALUES ('vocab', ?, 'learning', 1, ?)")
      .run(w.id, `2000-01-0${i + 1}T00:00:00Z`),
  );
  const msg = await statsMsg();
  const text = msg.payload.text as string;
  assert.match(text, /Cần ôn<\/b>: <b>7<\/b> mục đến hạn/);
  const bullets = text.split("\n").filter((l) => l.startsWith("• "));
  assert.equal(bullets.length, 5);
  assert.ok(bullets[0].includes(words[0].word.replace(/&/g, "&amp;")), "từ đến hạn sớm nhất đứng đầu");
  assert.match(text, /… và 2 mục khác/);
  assert.deepEqual(buttons(msg), ["more:r"]);
  const rv = await press("more:r");
  assert.ok(rv.some((c) => c.method === "sendMessage" && /Ôn tập/.test(c.payload.text)));
});

await test("/stats: chuỗi ngày học liên tiếp theo giờ địa phương", async () => {
  sqlite.exec("DELETE FROM send_log; DELETE FROM attempts;");
  assert.match((await statsMsg()).payload.text, /Chưa có chuỗi ngày học/);
  const d = (n: number) => addLocalDays(todayVN, -n);
  logRow("vocab", 1, d(1), "remembered", vnToUtc(d(1), "12:00"));
  // 00:30 sáng giờ VN = hôm trước theo UTC: vẫn phải tính cho ngày d(2).
  sqlite.prepare("INSERT INTO attempts (kind, item_type, item_id, user_text, score, created_at) VALUES ('translate', 'drill', 1, 'x', 5, ?)").run(vnToUtc(d(2), "00:30"));
  // d(3) nghỉ -> chuỗi đứt; d(4) không được tính.
  logRow("expression", 1, d(4), "later", vnToUtc(d(4), "20:00"));
  // Hôm nay chưa học: chuỗi vẫn giữ đến hôm qua.
  const before = (await statsMsg()).payload.text as string;
  assert.match(before, /Chuỗi <b>2<\/b> ngày liên tiếp <i>\(hôm nay chưa học/);
  // Học hôm nay (bấm nút) -> 3 ngày.
  const msg = (await press("more:v")).find((c) => c.method === "sendMessage")!;
  await press(`rv:v:${Number(buttons(msg)[0].split(":")[2])}:rem`);
  const after = (await statsMsg()).payload.text as string;
  assert.match(after, /Chuỗi <b>3<\/b> ngày liên tiếp\n/);
});

// ------------------------------------------------------------------ nhắc lại / học sau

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

await test("chưa bấm nút: 🔔 nhắc lại sau 1 giờ giữa các khung, chỉ trong giờ học; bấm Đã nhớ thì thôi nhắc", async () => {
  resetLearning();
  const api = cronApi();
  const day = "2026-12-28";
  assert.deepEqual((await runScheduled(env, vn(day, "08:00"), api)).sent, ["vocab"]);
  const id = q<{ item_id: number }>("SELECT item_id FROM send_log WHERE item_type='vocab' ORDER BY id DESC LIMIT 1").item_id;
  assert.equal(reviewRow("vocab", id).awaiting_since, isoNow(vn(day, "08:00")));
  assert.deepEqual((await runScheduled(env, vn(day, "08:30"), api)).sent, [], "chưa đủ 1 giờ");

  const start = calls.length;
  assert.deepEqual((await runScheduled(env, vn(day, "09:00"), api)).sent, ["reminder"]);
  const card = calls.slice(start).find((c) => c.method === "sendMessage")!;
  assert.match(card.payload.text, /🔔 Nhắc lại · bạn chưa trả lời/);
  assert.deepEqual(buttons(card), [`rv:v:${id}:rem`, `rv:v:${id}:later`, `sv:v:${id}`, `fav:v:${id}`, `tts:v:${id}`]);
  assert.equal(reviewRow("vocab", id).nag_count, 1);
  assert.equal(reviewRow("vocab", id).next_review_at, isoNow(vn(day, "10:00")), "lần nhắc kế tiếp sau 1 giờ nữa");

  // Ngoài giờ học (trước khung đầu, sau khung cuối) thì không nhắc.
  makeDue("vocab", id);
  assert.deepEqual((await runScheduled(env, vn(day, "06:00"), api)).sent, []);
  assert.deepEqual((await runScheduled(env, vn(day, "22:00"), api)).sent, []);

  // Bấm Đã nhớ: hết chờ. Lịch ôn thường chỉ gửi ở khung giờ, không gửi giữa các khung.
  await press(`rv:v:${id}:rem`);
  assert.equal(reviewRow("vocab", id).awaiting_since, null);
  assert.equal(reviewRow("vocab", id).nag_count, 0);
  makeDue("vocab", id);
  assert.deepEqual((await runScheduled(env, vn(day, "12:00"), api)).sent, []);
  const slot = await runScheduled(env, vn(day, "14:00"), api);
  assert.ok(slot.sent.includes("review"), "đến khung giờ thì gửi ôn");
  const reviewCard = calls.slice(start).filter((c) => c.method === "sendMessage" && /🔁 Ôn tập/.test(c.payload.text));
  assert.equal(reviewCard.length, 1);
});

await test("nhắc mỗi giờ mãi tới khi trả lời (không giãn ra); chỉnh giờ nhắc bằng /settings (0 = tắt)", async () => {
  resetLearning();
  const api = cronApi();
  const day = "2026-12-29";
  await runScheduled(env, vn(day, "08:00"), api);
  const id = q<{ item_id: number }>("SELECT item_id FROM send_log WHERE item_type='vocab' ORDER BY id DESC LIMIT 1").item_id;
  sqlite.prepare("UPDATE review_items SET nag_count = 9, next_review_at = '2000-01-01T00:00:00Z' WHERE item_type='vocab' AND item_id=?").run(id);
  assert.deepEqual((await runScheduled(env, vn(day, "10:00"), api)).sent, ["reminder"]);
  assert.equal(reviewRow("vocab", id).nag_count, 10);
  assert.equal(reviewRow("vocab", id).next_review_at, isoNow(vn(day, "11:00")), "nhắc lần thứ 10 vẫn hẹn 1 giờ sau");

  const shown = (await command("/settings")).find((c) => c.method === "sendMessage")!;
  assert.match(shown.payload.text, /🔔 Nhắc lại mục chưa trả lời: sau <b>1<\/b> giờ <i>\(mặc định\)/);
  assert.ok(buttons(shown).includes("plan:remind:+"));
  const plus = await press("plan:remind:+");
  assert.match(plus.find((c) => c.method === "editMessageText")!.payload.text, /sau <b>2<\/b> giờ <i>\(tự đặt, mặc định 1\)/);
  assert.match(textOf(await command("/settings remind 99")), /từ 0 \(tắt\) đến 12/);
  assert.match(textOf(await command("/settings remind 0")), /Nhắc lại mục chưa trả lời: <b>tắt<\/b>/);
  // Tắt nhắc: mục mới chưa trả lời thì hôm sau mới gửi lại.
  const sentAt = vn("2026-12-31", "08:00");
  await runScheduled(env, sentAt, api);
  const id2 = q<{ item_id: number }>("SELECT item_id FROM send_log WHERE item_type='vocab' ORDER BY id DESC LIMIT 1").item_id;
  assert.equal(reviewRow("vocab", id2).next_review_at, isoNow(new Date(sentAt.getTime() + 86_400_000)));
  await command("/settings reset");
  assert.equal(q<{ n: number }>("SELECT COUNT(*) AS n FROM settings").n, 0);
});

await test("📌 Học sau: thôi nhắc, xem ở /saved, bấm để học lại; thành ngữ cũng được nhắc", async () => {
  resetLearning();
  const api = cronApi();
  const card = (await command("/idiom")).find((c) => c.method === "sendMessage")!;
  const id = Number(buttons(card)[0].split(":")[2]);
  const phrase = q<{ phrase: string }>("SELECT phrase FROM expressions WHERE id=?", id).phrase;
  const saved = await press(`sv:e:${id}`);
  const edit = saved.find((c) => c.method === "editMessageText")!;
  assert.match(edit.payload.text, /Đã cất vào Học sau/);
  assert.deepEqual(buttons(edit), [`fav:e:${id}`, `tts:e:${id}`]);
  const row = reviewRow("expression", id);
  assert.equal(row.status, "saved");
  assert.equal(row.next_review_at, null);
  assert.equal(row.awaiting_since, null);
  assert.equal(q<{ response: string }>("SELECT response FROM send_log WHERE item_type='expression' AND item_id=?", id).response, "saved");
  // Không bị nhắc, kể cả ở khung giờ.
  assert.deepEqual((await runScheduled(env, vn("2027-01-04", "10:00"), api)).sent, []);
  assert.match((await statsMsg()).payload.text, /📌 Học sau: <b>1<\/b>/);

  const list = (await command("/saved")).find((c) => c.method === "sendMessage")!;
  assert.match(list.payload.text, /Học sau<\/b>: 1 mục/);
  assert.ok(list.payload.text.includes(phrase.replace(/&/g, "&amp;").replace(/</g, "&lt;")));
  assert.deepEqual(buttons(list), [`ul:e:${id}`]);

  const relearn = await press(`ul:e:${id}`);
  assert.ok(relearn.some((c) => c.method === "sendMessage" && buttons(c).includes(`rv:e:${id}:rem`)), "gửi lại thẻ");
  assert.ok(relearn.some((c) => c.method === "editMessageText" && /đang trống/.test(c.payload.text)), "danh sách cập nhật");
  assert.equal(reviewRow("expression", id).status, "learning");
  assert.ok(reviewRow("expression", id).awaiting_since, "đang chờ phản hồi");
  const again = await press(`ul:e:${id}`);
  assert.ok(again.some((c) => c.method === "answerCallbackQuery" && /không còn/.test(c.payload.text)));

  // Thành ngữ chưa trả lời cũng được nhắc lại.
  makeDue("expression", id);
  const start = calls.length;
  assert.deepEqual((await runScheduled(env, vn("2027-01-04", "10:00"), api)).sent, ["reminder"]);
  const reminder = calls.slice(start).find((c) => c.method === "sendMessage")!;
  assert.match(reminder.payload.text, /🔔 Nhắc lại/);
  assert.deepEqual(buttons(reminder), [`rv:e:${id}:rem`, `rv:e:${id}:later`, `sv:e:${id}`, `fav:e:${id}`, `tts:e:${id}`]);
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
