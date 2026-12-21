/**
 * Ôn tập cuối tuần: trắc nghiệm các từ đã bấm ✅ Đã nhớ.
 *
 * - Chủ nhật 09:00 bot mở phiên ôn của tuần (tin 📝 + nút ▶️ Bắt đầu); 20:00 chưa xong thì nhắc 1 lần.
 *   Gõ /review để làm lúc khác (kể cả làm sớm từ thứ Bảy). Làm dở thì lần sau làm tiếp câu đang dừng.
 * - Từ được ôn: từ có check_due <= ngày ôn — gồm từ Đã nhớ trong tuần (check_due = Chủ nhật của tuần)
 *   và từ cũ tới hạn ôn lại (đúng lần trước thì hẹn 4 tuần sau). Tối đa 15 câu, từ cũ tối đa 5.
 * - Mỗi từ 1 câu, xoay vòng 4 dạng: nghĩa -> từ, từ -> nghĩa, điền vào câu ví dụ, 🔊 nghe -> từ.
 *   Phương án nhiễu lấy trong cùng chủ đề con (thiếu thì cùng nhóm, rồi bất kỳ).
 * - Đúng: mastery + 1, hẹn ôn lại sau 4 tuần; đúng 3 lần liên tiếp = đã thuộc hẳn, thôi ôn.
 *   Sai: từ quay về hàng học (relearn) — bot gửi lại trước từ mới, nhắc mỗi giờ tới khi Đã nhớ.
 * - Trong lúc phiên của tuần chưa xong, cron tạm dừng gửi / nhắc từ vựng.
 */
import { type Api, InlineKeyboard } from "grammy";
import { type Env, loadConfig } from "./env";
import { esc } from "./format";
import * as repo from "./repo";
import { addLocalDays, isoWeekLabel, isoWeekStart, localTime } from "./time";
import { sendSpeech, TtsError } from "./tts";

export const QUIZ_MAX = 15;
export const QUIZ_OLD_MAX = 5;
/** Giờ mở phiên và giờ nhắc (phút trong ngày, giờ địa phương), chỉ vào Chủ nhật. */
export const QUIZ_OPEN_MIN = 9 * 60;
export const QUIZ_REMIND_MIN = 20 * 60;
/** Đúng bấy nhiêu lần ôn liên tiếp thì coi là đã thuộc hẳn. */
export const MASTERY_DONE = 3;
export const RECHECK_DAYS = 28;

export const QUIZ_KINDS = ["meaning", "word", "cloze", "listen"] as const;
export type QuizKind = (typeof QUIZ_KINDS)[number];

export interface QuizSession {
  id: number;
  week_label: string;
  check_date: string;
  total: number;
  current: number;
  correct: number;
  started_at: string | null;
  finished_at: string | null;
  reminded_at: string | null;
}

interface QuizQuestion {
  id: number;
  session_id: number;
  idx: number;
  item_id: number;
  kind: QuizKind;
  options: string;
  answer: number;
  chosen: number | null;
  is_correct: number | null;
}

/** Chủ nhật của tuần ISO chứa ngày này (ngày ôn). */
export function weekSunday(localDate: string): string {
  return addLocalDays(isoWeekStart(localDate), 6);
}

// ------------------------------------------------------------------ dữ liệu

export async function getSession(db: D1Database, week: string): Promise<QuizSession | null> {
  return db.prepare("SELECT * FROM quiz_sessions WHERE week_label = ?").bind(week).first<QuizSession>();
}

async function getSessionById(db: D1Database, id: number): Promise<QuizSession | null> {
  return db.prepare("SELECT * FROM quiz_sessions WHERE id = ?").bind(id).first<QuizSession>();
}

async function getQuestion(db: D1Database, sessionId: number, idx: number): Promise<QuizQuestion | null> {
  return db.prepare("SELECT * FROM quiz_questions WHERE session_id = ? AND idx = ?").bind(sessionId, idx).first<QuizQuestion>();
}

/** Từ tới lượt ôn: từ của tuần này trước, rồi tối đa QUIZ_OLD_MAX từ cũ (hạn sớm nhất trước). */
export async function pickQuizItems(db: D1Database, checkDate: string): Promise<repo.Vocab[]> {
  const base = `SELECT v.id, v.topic_id, v.word, v.ipa, v.pos, v.meaning_vi, v.usage_note, v.example_en, v.example_vi,
      v.category, v.source
    FROM review_items r JOIN vocabulary v ON v.id = r.item_id
    WHERE r.item_type = 'vocab' AND r.status = 'remembered' AND r.mastery < ${MASTERY_DONE} AND v.is_active = 1`;
  const { results: fresh } = await db
    .prepare(`${base} AND r.check_due = ? ORDER BY r.id LIMIT ${QUIZ_MAX}`)
    .bind(checkDate)
    .all<repo.Vocab>();
  const room = Math.min(QUIZ_OLD_MAX, QUIZ_MAX - fresh.length);
  if (room <= 0) return fresh;
  const { results: old } = await db
    .prepare(`${base} AND r.check_due < ? ORDER BY r.check_due, r.id LIMIT ${room}`)
    .bind(checkDate)
    .all<repo.Vocab>();
  return [...fresh, ...old];
}

/** 3 từ nhiễu: cùng chủ đề con -> cùng nhóm -> bất kỳ. Không trùng chữ / trùng nghĩa với đáp án. */
async function pickDistractors(db: D1Database, target: repo.Vocab, n = 3): Promise<repo.Vocab[]> {
  const picked: repo.Vocab[] = [];
  const seenWord = new Set([target.word.toLowerCase()]);
  const seenMeaning = new Set([target.meaning_vi.toLowerCase()]);
  const group = "(SELECT COALESCE(parent_id, id) FROM topics WHERE id = ?)";
  const scopes: [string, unknown[]][] = [];
  if (target.topic_id !== null) {
    scopes.push(["AND v.topic_id = ?", [target.topic_id]]);
    scopes.push([`AND v.topic_id IN (SELECT id FROM topics WHERE id = ${group} OR parent_id = ${group})`, [target.topic_id, target.topic_id]]);
  }
  scopes.push(["", []]);
  for (const [where, params] of scopes) {
    if (picked.length >= n) break;
    const { results } = await db
      .prepare(
        `SELECT v.id, v.topic_id, v.word, v.ipa, v.pos, v.meaning_vi, v.usage_note, v.example_en, v.example_vi, v.category, v.source
         FROM vocabulary v WHERE v.is_active = 1 AND v.id <> ? AND v.meaning_vi <> '' ${where} ORDER BY RANDOM() LIMIT 20`,
      )
      .bind(target.id, ...params)
      .all<repo.Vocab>();
    for (const v of results) {
      if (picked.length >= n) break;
      const w = v.word.toLowerCase();
      const m = v.meaning_vi.toLowerCase();
      if (seenWord.has(w) || seenMeaning.has(m)) continue;
      seenWord.add(w);
      seenMeaning.add(m);
      picked.push(v);
    }
  }
  return picked;
}

/** Câu ví dụ có chứa đúng từ này thì đục lỗ được; trả về câu đã thay từ bằng "_____". */
export function clozeOf(v: Pick<repo.Vocab, "word" | "example_en">): string | null {
  if (!v.example_en || !v.word.trim()) return null;
  const pattern = v.word.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const re = new RegExp(`\\b${pattern}\\b`, "i");
  return re.test(v.example_en) ? v.example_en.replace(re, "_____") : null;
}

/** Dạng câu hỏi cho câu thứ idx: xoay vòng, dạng không làm được thì lùi về "nghĩa -> từ". */
export function kindFor(idx: number, v: repo.Vocab, canListen: boolean): QuizKind {
  const kind = QUIZ_KINDS[idx % QUIZ_KINDS.length];
  if (kind === "cloze" && !clozeOf(v)) return "meaning";
  if (kind === "listen" && !canListen) return "meaning";
  return kind;
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Phiên ôn của tuần chứa localDate: có rồi thì trả về, chưa có thì tạo (chọn từ + sinh câu hỏi).
 * Không có từ nào để ôn thì không tạo (trả null) — để lát nữa có từ Đã nhớ thì vẫn tạo được.
 */
export async function ensureSession(env: Env, localDate: string): Promise<{ session: QuizSession; created: boolean } | null> {
  const week = isoWeekLabel(localDate);
  const existing = await getSession(env.DB, week);
  if (existing) return { session: existing, created: false };
  const checkDate = weekSunday(localDate);
  const items = await pickQuizItems(env.DB, checkDate);
  if (!items.length) return null;

  const ins = await env.DB
    .prepare("INSERT OR IGNORE INTO quiz_sessions (week_label, check_date, total) VALUES (?, ?, ?)")
    .bind(week, checkDate, items.length)
    .run();
  const session = (await getSession(env.DB, week))!;
  if ((ins.meta.changes ?? 0) === 0) return { session, created: false }; // lần chạy khác vừa tạo

  const canListen = Boolean(env.AI);
  const stmts: D1PreparedStatement[] = [];
  for (const [idx, v] of items.entries()) {
    const kind = kindFor(idx, v, canListen);
    const options = shuffle([v, ...(await pickDistractors(env.DB, v))]).map((o) => o.id);
    stmts.push(
      env.DB
        .prepare("INSERT INTO quiz_questions (session_id, idx, item_id, kind, options, answer) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(session.id, idx, v.id, kind, JSON.stringify(options), options.indexOf(v.id)),
    );
  }
  await env.DB.batch(stmts);
  return { session, created: true };
}

/** Phiên tuần này còn dở thì cron tạm dừng gửi / nhắc từ vựng. */
export async function quizPending(env: Env, now: Date): Promise<boolean> {
  const local = localTime(now, loadConfig(env).timezone);
  const s = await getSession(env.DB, isoWeekLabel(local.date));
  return Boolean(s && s.total > 0 && !s.finished_at);
}

/** Lần ôn gần nhất đã xong (cho /stats). */
export async function lastFinished(db: D1Database): Promise<{ week: string; correct: number; total: number } | null> {
  const row = await db
    .prepare("SELECT week_label, correct, total FROM quiz_sessions WHERE finished_at IS NOT NULL ORDER BY week_label DESC LIMIT 1")
    .first<{ week_label: string; correct: number; total: number }>();
  return row ? { week: row.week_label, correct: row.correct, total: row.total } : null;
}

/** Số tuần liên tiếp (tính lùi từ tuần của checkDate) đã ôn xong. */
async function weekStreak(db: D1Database, checkDate: string): Promise<number> {
  const { results } = await db
    .prepare("SELECT week_label FROM quiz_sessions WHERE finished_at IS NOT NULL")
    .all<{ week_label: string }>();
  const done = new Set(results.map((r) => r.week_label));
  let n = 0;
  for (let d = checkDate; done.has(isoWeekLabel(d)); d = addLocalDays(d, -7)) n++;
  return n;
}

// ------------------------------------------------------------------ hiển thị

const KIND_TITLE: Record<QuizKind, string> = {
  meaning: "Từ nào có nghĩa là:",
  word: "Nghĩa của từ này là:",
  cloze: "Chọn từ điền vào chỗ trống:",
  listen: "🎧 Từ bạn vừa nghe là:",
};

function trimLabel(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function vocabMap(db: D1Database, ids: number[]): Promise<Map<number, repo.Vocab>> {
  const map = new Map<number, repo.Vocab>();
  for (const id of ids) {
    const v = await repo.getVocab(db, id);
    if (v) map.set(id, v);
  }
  return map;
}

function questionText(s: QuizSession, q: QuizQuestion, target: repo.Vocab): string {
  const lines = [`📝 <b>Ôn tập tuần · câu ${q.idx + 1}/${s.total}</b>`, "", KIND_TITLE[q.kind], ""];
  if (q.kind === "meaning") lines.push(`🇻🇳 <b>${esc(target.meaning_vi)}</b>`);
  else if (q.kind === "word") lines.push(`📘 <b>${esc(target.word)}</b>${target.ipa ? `  ${esc(target.ipa)}` : ""}`);
  else if (q.kind === "cloze") lines.push(`✏️ <i>${esc(clozeOf(target) ?? "")}</i>`);
  else lines.push("<i>(nghe tin thoại phía trên)</i>");
  return lines.join("\n");
}

function questionKeyboard(q: QuizQuestion, opts: Map<number, repo.Vocab>): InlineKeyboard {
  const kb = new InlineKeyboard();
  const ids = JSON.parse(q.options) as number[];
  ids.forEach((id, i) => {
    const v = opts.get(id);
    const label = q.kind === "word" ? trimLabel(v?.meaning_vi ?? "?") : trimLabel(v?.word ?? "?", 40);
    kb.text(label, `qa:${q.id}:${i}`);
    // Nghĩa tiếng Việt dài: mỗi nút một dòng; từ tiếng Anh: 2 nút một dòng.
    if (q.kind === "word" || i % 2 === 1) kb.row();
  });
  return kb;
}

function introKeyboard(s: QuizSession): InlineKeyboard {
  return new InlineKeyboard().text(s.started_at ? "▶️ Làm tiếp" : "▶️ Bắt đầu", `qz:go:${s.id}`);
}

export function introText(s: QuizSession): string {
  return [
    `📝 <b>Ôn tập tuần ${esc(s.week_label)}</b> — <b>${s.total}</b> từ`,
    "Mỗi câu chọn 1 đáp án. Sai thì từ đó quay lại hàng học, bot gửi lại trước từ mới.",
    "<i>Trong lúc chưa ôn xong, bot tạm dừng gửi từ mới.</i>",
  ].join("\n");
}

// ------------------------------------------------------------------ luồng

/** Gửi câu đang tới lượt của phiên (câu nghe: gửi tin thoại trước). */
export async function sendCurrentQuestion(env: Env, api: Api, chatId: number, s: QuizSession): Promise<void> {
  let q = await getQuestion(env.DB, s.id, s.current);
  if (!q) return;
  const opts = await vocabMap(env.DB, JSON.parse(q.options) as number[]);
  const target = opts.get(q.item_id);
  if (!target) return;
  if (q.kind === "listen") {
    try {
      await sendSpeech(env, api, chatId, "v", target.id, undefined, `🎧 <b>Câu ${q.idx + 1}/${s.total}</b> — nghe rồi chọn từ bên dưới`);
    } catch (err) {
      if (!(err instanceof TtsError)) throw err;
      // Không đọc được (hết hạn mức...): đổi câu này sang dạng nghĩa -> từ.
      await env.DB.prepare("UPDATE quiz_questions SET kind = 'meaning' WHERE id = ?").bind(q.id).run();
      q = { ...q, kind: "meaning" };
    }
  }
  await api.sendMessage(chatId, questionText(s, q, target), { parse_mode: "HTML", reply_markup: questionKeyboard(q, opts) });
}

/**
 * /review hoặc nút ▶️: mở (hoặc tạo) phiên tuần này rồi gửi câu đang tới lượt;
 * xong rồi thì gửi lại kết quả. Trả về false nếu tuần này chưa có từ nào để ôn.
 */
export async function startOrContinue(env: Env, api: Api, chatId: number, now: Date = new Date()): Promise<boolean> {
  const local = localTime(now, loadConfig(env).timezone);
  const res = await ensureSession(env, local.date);
  if (!res) return false;
  await continueSession(env, api, chatId, res.session, now);
  return true;
}

/** Bấm ▶️ trên tin mời của một phiên cụ thể (kể cả tin của tuần trước còn dở). */
export async function continueSessionById(env: Env, api: Api, chatId: number, sessionId: number, now: Date = new Date()): Promise<boolean> {
  const s = await getSessionById(env.DB, sessionId);
  if (!s) return false;
  await continueSession(env, api, chatId, s, now);
  return true;
}

async function continueSession(env: Env, api: Api, chatId: number, s: QuizSession, now: Date): Promise<void> {
  if (s.finished_at) {
    await api.sendMessage(chatId, `✅ Bạn đã ôn xong tuần ${esc(s.week_label)}.\n\n${await summaryText(env, s)}`, { parse_mode: "HTML" });
    return;
  }
  if (!s.started_at) {
    await env.DB.prepare("UPDATE quiz_sessions SET started_at = ? WHERE id = ? AND started_at IS NULL").bind(repo.isoNow(now), s.id).run();
  }
  await sendCurrentQuestion(env, api, chatId, s);
}

export type AnswerResult =
  | { status: "ok"; correct: boolean; text: string; keyboard: InlineKeyboard; finished: boolean; session: QuizSession }
  | { status: "stale" };

/** Chấm 1 câu, cập nhật mức vững của từ, chuyển phiên sang câu sau. */
export async function answer(env: Env, questionId: number, chosen: number, now: Date = new Date()): Promise<AnswerResult> {
  const q = await env.DB.prepare("SELECT * FROM quiz_questions WHERE id = ?").bind(questionId).first<QuizQuestion>();
  if (!q || q.chosen !== null) return { status: "stale" };
  const s = await getSessionById(env.DB, q.session_id);
  if (!s || s.finished_at || s.current !== q.idx) return { status: "stale" };

  const correct = chosen === q.answer;
  const nowIso = repo.isoNow(now);
  // Chỉ chấm nếu câu chưa được trả lời (bấm 2 lần liên tiếp thì lần sau không tính).
  const marked = await env.DB
    .prepare("UPDATE quiz_questions SET chosen = ?, is_correct = ?, answered_at = ? WHERE id = ? AND chosen IS NULL")
    .bind(chosen, correct ? 1 : 0, nowIso, q.id)
    .run();
  if ((marked.meta.changes ?? 0) === 0) return { status: "stale" };

  const review = await repo.getReview(env.DB, "vocab", q.item_id);
  const mastery = correct ? (review?.mastery ?? 0) + 1 : 0;
  const stmts = [
    correct
      ? env.DB
          .prepare("UPDATE review_items SET mastery = ?, check_due = ? WHERE item_type = 'vocab' AND item_id = ?")
          .bind(mastery, mastery >= MASTERY_DONE ? null : addLocalDays(s.check_date, RECHECK_DAYS), q.item_id)
      : env.DB
          .prepare(
            `UPDATE review_items SET mastery = 0, check_due = NULL, relearn = 1, status = 'learning', stage = 0,
               awaiting_since = NULL, next_review_at = NULL WHERE item_type = 'vocab' AND item_id = ?`,
          )
          .bind(q.item_id),
    env.DB
      .prepare(
        `UPDATE quiz_sessions SET current = current + 1, correct = correct + ?,
           finished_at = CASE WHEN current + 1 >= total THEN ? ELSE NULL END WHERE id = ?`,
      )
      .bind(correct ? 1 : 0, nowIso, s.id),
  ];
  await env.DB.batch(stmts);

  const target = (await repo.getVocab(env.DB, q.item_id))!;
  const opts = await vocabMap(env.DB, JSON.parse(q.options) as number[]);
  const lines = [questionText(s, q, target), ""];
  if (correct) lines.push(`✅ <b>Đúng!</b>${mastery >= MASTERY_DONE ? " 🎓 Đã thuộc hẳn từ này." : ""}`);
  else {
    const picked = opts.get((JSON.parse(q.options) as number[])[chosen]);
    if (picked) lines.push(`❌ Bạn chọn: ${esc(q.kind === "word" ? picked.meaning_vi : picked.word)}`);
  }
  lines.push(`📘 <b>${esc(target.word)}</b> — ${esc(target.meaning_vi)}`);
  if (target.example_en) lines.push(`✏️ <i>${esc(target.example_en)}</i>`);
  if (!correct) lines.push("<i>Từ này sẽ được gửi lại để học trước từ mới.</i>");

  const after = (await getSessionById(env.DB, s.id))!;
  return {
    status: "ok",
    correct,
    text: lines.join("\n"),
    keyboard: new InlineKeyboard().text("🔊 Nghe", `tts:v:${target.id}`),
    finished: Boolean(after.finished_at),
    session: after,
  };
}

/** Tóm tắt kết quả phiên: điểm, từ sai (sẽ học lại), từ đã thuộc hẳn, chuỗi tuần. */
export async function summaryText(env: Env, s: QuizSession): Promise<string> {
  const { results } = await env.DB
    .prepare(
      `SELECT q.is_correct, v.word, v.meaning_vi, r.mastery FROM quiz_questions q
       JOIN vocabulary v ON v.id = q.item_id
       LEFT JOIN review_items r ON r.item_type = 'vocab' AND r.item_id = q.item_id
       WHERE q.session_id = ? ORDER BY q.idx`,
    )
    .bind(s.id)
    .all<{ is_correct: number | null; word: string; meaning_vi: string; mastery: number | null }>();
  const lines = [`📊 <b>Ôn tập tuần ${esc(s.week_label)}</b>: <b>${s.correct}/${s.total}</b> đúng`];
  const wrong = results.filter((r) => r.is_correct === 0);
  if (wrong.length) {
    lines.push("", "🔁 <b>Học lại</b> (bot gửi lại trước từ mới):");
    for (const r of wrong) lines.push(`• <b>${esc(r.word)}</b> — ${esc(r.meaning_vi)}`);
  } else lines.push("", "Không sai câu nào 👏");
  const mastered = results.filter((r) => r.is_correct === 1 && (r.mastery ?? 0) >= MASTERY_DONE);
  if (mastered.length) lines.push("", `🎓 Thuộc hẳn: ${mastered.map((r) => `<b>${esc(r.word)}</b>`).join(", ")}`);
  const streak = await weekStreak(env.DB, s.check_date);
  if (streak > 0) lines.push("", `🔥 <b>${streak}</b> tuần ôn liên tiếp`);
  return lines.join("\n");
}

/**
 * Cron (mỗi 30 phút): Chủ nhật từ 09:00 mở phiên và gửi tin mời ôn (1 lần);
 * 20:00 chưa xong thì nhắc 1 lần. Trả về nhãn tin đã gửi.
 */
export async function runQuizSchedule(env: Env, api: Api, chatId: number, now: Date): Promise<string[]> {
  const local = localTime(now, loadConfig(env).timezone);
  if (local.date !== weekSunday(local.date) || local.minutes < QUIZ_OPEN_MIN) return [];
  const res = await ensureSession(env, local.date);
  if (!res) return [];
  const s = res.session;
  if (res.created) {
    await api.sendMessage(chatId, introText(s), { parse_mode: "HTML", reply_markup: introKeyboard(s) });
    return ["quiz"];
  }
  if (!s.finished_at && !s.reminded_at && local.minutes >= QUIZ_REMIND_MIN) {
    const claim = await env.DB
      .prepare("UPDATE quiz_sessions SET reminded_at = ? WHERE id = ? AND reminded_at IS NULL")
      .bind(repo.isoNow(now), s.id)
      .run();
    if ((claim.meta.changes ?? 0) === 0) return [];
    const left = s.total - s.current;
    await api.sendMessage(
      chatId,
      `⏰ Bạn còn <b>${left}</b> câu ôn tập tuần ${esc(s.week_label)} chưa làm. Làm nốt để bot gửi tiếp từ mới nhé!`,
      { parse_mode: "HTML", reply_markup: introKeyboard(s) },
    );
    return ["quiz-reminder"];
  }
  return [];
}
