/** Truy cập D1. Mọi thời gian dạng ISO UTC không có mili giây, vd '2026-12-04T08:00:00Z'. */

export type ItemType = "vocab" | "expression" | "drill";

export interface Topic {
  id: number;
  key: string;
  name: string;
  name_vi: string;
  description: string;
  parent_id: number | null; // nhóm chứa chủ đề này; NULL = chính nó là nhóm
}

export interface Vocab {
  id: number;
  topic_id: number | null;
  word: string;
  ipa: string;
  pos: string;
  meaning_vi: string;
  usage_note: string;
  example_en: string;
  example_vi: string;
  category: string;
  source: string;
}

export interface Expression {
  id: number;
  topic_id: number | null;
  phrase: string;
  kind: string;
  tone: string;
  meaning_vi: string;
  usage_note: string;
  example_en: string;
  example_vi: string;
  source: string;
}

export interface ReviewItem {
  id: number;
  item_type: ItemType;
  item_id: number;
  status: "new" | "learning" | "remembered" | "saved";
  stage: number;
  next_review_at: string | null;
  times_sent: number;
  is_favorite: number;
  /** Gửi rồi mà chưa bấm nút nào: thời điểm gửi. NULL = đã phản hồi. */
  awaiting_since: string | null;
  /** Số lần đã nhắc lại liên tiếp mà chưa phản hồi. */
  nag_count: number;
  saved_at: string | null;
  /** Ngày địa phương tới lượt ôn tuần (src/quiz.ts); NULL = không cần ôn. */
  check_due: string | null;
  /** Số lần ôn tuần đúng liên tiếp. */
  mastery: number;
  /** 1 = sai lúc ôn tuần, cần học lại trước từ mới. */
  relearn: number;
}


/** Khoảng cách ôn (ngày) theo mốc. Vượt mốc cuối = đã thuộc. */
export const REVIEW_INTERVALS_DAYS = [1, 3, 7, 14, 30];

export function isoNow(d: Date = new Date()): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86_400_000);
}

export function normalizeKey(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 255);
}

// ------------------------------------------------------------------ chủ đề

export async function listTopics(db: D1Database): Promise<Topic[]> {
  const { results } = await db
    .prepare("SELECT id, key, name, name_vi, description, parent_id FROM topics WHERE is_active = 1 ORDER BY sort_order")
    .all<Topic>();
  return results;
}

/** Chủ đề của tuần: đã chọn cho tuần này -> chủ đề chọn gần nhất -> chủ đề đầu tiên. */
export async function getWeekTopic(db: D1Database, weekLabel: string): Promise<{ topic: Topic; chosen: boolean } | null> {
  const chosen = await db
    .prepare(
      `SELECT t.id, t.key, t.name, t.name_vi, t.description, t.parent_id FROM topic_weeks w
       JOIN topics t ON t.id = w.topic_id WHERE w.week_label = ? AND t.is_active = 1`,
    )
    .bind(weekLabel)
    .first<Topic>();
  if (chosen) return { topic: chosen, chosen: true };
  const last = await db
    .prepare(
      `SELECT t.id, t.key, t.name, t.name_vi, t.description, t.parent_id FROM topic_weeks w
       JOIN topics t ON t.id = w.topic_id WHERE t.is_active = 1 ORDER BY w.week_label DESC LIMIT 1`,
    )
    .first<Topic>();
  if (last) return { topic: last, chosen: false };
  const first = await db
    .prepare("SELECT id, key, name, name_vi, description, parent_id FROM topics WHERE is_active = 1 ORDER BY sort_order LIMIT 1")
    .first<Topic>();
  return first ? { topic: first, chosen: false } : null;
}

export async function setWeekTopic(db: D1Database, weekLabel: string, topicId: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO topic_weeks (week_label, topic_id) VALUES (?, ?)
       ON CONFLICT(week_label) DO UPDATE SET topic_id = excluded.topic_id,
         chosen_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')`,
    )
    .bind(weekLabel, topicId)
    .run();
}

export async function getTopic(db: D1Database, id: number): Promise<Topic | null> {
  return db.prepare("SELECT id, key, name, name_vi, description, parent_id FROM topics WHERE id = ?").bind(id).first<Topic>();
}

// ------------------------------------------------------------------ chọn mục để gửi

/**
 * Điều kiện "cùng nhóm" với chủ đề tuần (bind topicId 2 lần): mục gắn vào nhóm của chủ đề
 * hoặc vào bất kỳ chủ đề con nào trong nhóm đó.
 */
function sameGroup(alias: string): string {
  const group = "(SELECT COALESCE(parent_id, id) FROM topics WHERE id = ?)";
  return `${alias}.topic_id IN (SELECT id FROM topics WHERE id = ${group} OR parent_id = ${group})`;
}

/** Ưu tiên đúng chủ đề tuần, rồi cùng nhóm; không có thì trả null để bên gọi lấy ngẫu nhiên. */
async function firstInTopic<T>(db: D1Database, base: string, order: string, alias: string, topicId: number | null): Promise<T | null> {
  if (topicId === null) return null;
  const exact = await db.prepare(`${base} AND ${alias}.topic_id = ? ${order}`).bind(topicId).first<T>();
  if (exact) return exact;
  return db.prepare(`${base} AND ${sameGroup(alias)} ${order}`).bind(topicId, topicId).first<T>();
}

const VOCAB_COLS = "v.id, v.topic_id, v.word, v.ipa, v.pos, v.meaning_vi, v.usage_note, v.example_en, v.example_vi, v.category, v.source";
const EXPR_COLS = "e.id, e.topic_id, e.phrase, e.kind, e.tone, e.meaning_vi, e.usage_note, e.example_en, e.example_vi, e.source";

/** Từ đến hạn ôn (sớm nhất trước). */
export async function pickDueVocab(db: D1Database, now: string): Promise<Vocab | null> {
  return db
    .prepare(
      `SELECT ${VOCAB_COLS} FROM review_items r JOIN vocabulary v ON v.id = r.item_id
       WHERE r.item_type = 'vocab' AND r.status = 'learning' AND r.next_review_at <= ? AND v.is_active = 1
       ORDER BY r.next_review_at LIMIT 1`,
    )
    .bind(now)
    .first<Vocab>();
}

/** Từ mới (chưa gửi bao giờ): ưu tiên chủ đề tuần, từ bạn tự thêm, từ đã có ví dụ; còn lại ngẫu nhiên. */
export async function pickNewVocab(db: D1Database, topicId: number | null): Promise<Vocab | null> {
  const base = `SELECT ${VOCAB_COLS} FROM vocabulary v
    WHERE v.is_active = 1
      AND NOT EXISTS (SELECT 1 FROM review_items r WHERE r.item_type = 'vocab' AND r.item_id = v.id)`;
  const order = "ORDER BY (v.source = 'user') DESC, (v.example_en <> '') DESC, RANDOM() LIMIT 1";
  const inTopic = await firstInTopic<Vocab>(db, base, order, "v", topicId);
  if (inTopic) return inTopic;
  return db.prepare(`${base} ${order}`).first<Vocab>();
}

/** Thành ngữ đến hạn ôn / nhắc lại (sớm nhất trước). */
export async function pickDueExpression(db: D1Database, now: string): Promise<Expression | null> {
  return db
    .prepare(
      `SELECT ${EXPR_COLS} FROM review_items r JOIN expressions e ON e.id = r.item_id
       WHERE r.item_type = 'expression' AND r.status = 'learning' AND r.next_review_at <= ? AND e.is_active = 1
       ORDER BY r.next_review_at LIMIT 1`,
    )
    .bind(now)
    .first<Expression>();
}

/** Thành ngữ: chưa gửi trong chủ đề -> chưa gửi bất kỳ -> gửi lâu nhất rồi. */
export async function pickExpression(db: D1Database, topicId: number | null): Promise<Expression | null> {
  const unsent = `SELECT ${EXPR_COLS} FROM expressions e
    WHERE e.is_active = 1
      AND NOT EXISTS (SELECT 1 FROM review_items r WHERE r.item_type = 'expression' AND r.item_id = e.id)`;
  const inTopic = await firstInTopic<Expression>(db, unsent, "ORDER BY RANDOM() LIMIT 1", "e", topicId);
  if (inTopic) return inTopic;
  const any = await db.prepare(`${unsent} ORDER BY RANDOM() LIMIT 1`).first<Expression>();
  if (any) return any;
  return db
    .prepare(
      `SELECT ${EXPR_COLS} FROM expressions e JOIN review_items r ON r.item_type = 'expression' AND r.item_id = e.id
       WHERE e.is_active = 1 ORDER BY r.last_sent_at LIMIT 1`,
    )
    .first<Expression>();
}

export async function getVocab(db: D1Database, id: number): Promise<Vocab | null> {
  return db.prepare(`SELECT ${VOCAB_COLS} FROM vocabulary v WHERE v.id = ?`).bind(id).first<Vocab>();
}

export async function getExpression(db: D1Database, id: number): Promise<Expression | null> {
  return db.prepare(`SELECT ${EXPR_COLS} FROM expressions e WHERE e.id = ?`).bind(id).first<Expression>();
}

export async function saveVocabEnrichment(
  db: D1Database,
  id: number,
  data: { usage_note: string; example_en: string; example_vi: string },
): Promise<void> {
  await db
    .prepare(
      `UPDATE vocabulary SET usage_note = CASE WHEN usage_note = '' THEN ? ELSE usage_note END,
         example_en = ?, example_vi = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`,
    )
    .bind(data.usage_note, data.example_en, data.example_vi, id)
    .run();
}

// ------------------------------------------------------------------ gửi & tiến độ


export interface SendRecord {
  itemType: ItemType;
  itemId: number;
  localDate: string;
  slot: string | null;
  trigger: "schedule" | "command";
  isReview: boolean;
  messageId: number | null;
}

/**
 * Ghi nhận đã gửi: thêm send_log và cập nhật review_items.
 * Từ vựng / thành ngữ: đánh dấu đang chờ phản hồi; không bấm gì thì được nhắc lại sau
 * remindHours giờ (0 = tắt nhắc trong ngày), cứ thế nhắc mãi cho tới khi bạn bấm nút.
 * Câu dịch: không nhắc, lịch 1 ngày như cũ.
 */
export async function recordSend(db: D1Database, rec: SendRecord, now: Date = new Date(), remindHours = 0): Promise<void> {
  const nowIso = isoNow(now);
  // Chỉ từ vựng được nhắc lại (mỗi remindHours giờ tới khi bấm Đã nhớ); thành ngữ / câu dịch gửi 1 lần.
  const remindable = rec.itemType === "vocab";
  const prev = await getReview(db, rec.itemType, rec.itemId);
  // Lần gửi này là nhắc lại nếu lần gửi trước vẫn chưa được phản hồi.
  const nag = remindable && prev?.status === "learning" && prev.awaiting_since ? prev.nag_count + 1 : 0;
  const quick = remindable && remindHours > 0;
  const firstReview = quick ? isoNow(new Date(now.getTime() + remindHours * 3_600_000)) : null;
  const awaiting = remindable ? nowIso : null;
  await db.batch([
    db
      .prepare(
        `INSERT INTO send_log (item_type, item_id, sent_at, local_date, slot, trigger, is_review, telegram_message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(rec.itemType, rec.itemId, nowIso, rec.localDate, rec.slot, rec.trigger, rec.isReview ? 1 : 0, rec.messageId),
    db
      .prepare(
        `INSERT INTO review_items (item_type, item_id, status, stage, next_review_at, first_sent_at, last_sent_at, times_sent,
           awaiting_since, nag_count)
         VALUES (?, ?, 'learning', 0, ?, ?, ?, 1, ?, 0)
         ON CONFLICT(item_type, item_id) DO UPDATE SET
           last_sent_at = excluded.last_sent_at,
           times_sent = review_items.times_sent + 1,
           -- gửi (ôn / nhắc) mà chưa bấm gì: hẹn lần nhắc kế tiếp để không gửi lặp ngay
           next_review_at = CASE WHEN review_items.status = 'learning' THEN excluded.next_review_at
                                 ELSE review_items.next_review_at END,
           awaiting_since = CASE WHEN review_items.status = 'learning' THEN excluded.awaiting_since
                                 ELSE review_items.awaiting_since END,
           nag_count = CASE WHEN review_items.status = 'learning' THEN ? ELSE review_items.nag_count END`,
      )
      .bind(rec.itemType, rec.itemId, firstReview, nowIso, nowIso, awaiting, nag),
  ]);
}

export async function getReview(db: D1Database, itemType: ItemType, itemId: number): Promise<ReviewItem | null> {
  return db
    .prepare("SELECT * FROM review_items WHERE item_type = ? AND item_id = ?")
    .bind(itemType, itemId)
    .first<ReviewItem>();
}

export interface ReviewResult {
  status: ReviewItem["status"];
  nextInDays: number | null;
}

/** Bấm "Đã nhớ" (lên mốc) hoặc "Ôn lại sau" (về mốc đầu). */
export async function applyReviewResponse(
  db: D1Database,
  itemType: ItemType,
  itemId: number,
  response: "remembered" | "later",
  now: Date = new Date(),
  /** Đã nhớ từ vựng: ngày tới lượt ôn tuần (Chủ nhật của tuần đó). */
  checkDue: string | null = null,
): Promise<ReviewResult> {
  const item = await getReview(db, itemType, itemId);
  const stage = item?.stage ?? 0;
  let newStage: number;
  let status: ReviewItem["status"];
  let nextInDays: number | null;
  if (response === "remembered") {
    // Đã nhớ là xong: không tự gửi lại (ôn cuối tuần sẽ làm riêng sau).
    newStage = stage + 1;
    status = "remembered";
    nextInDays = null;
  } else {
    // "Ôn lại sau": nút cũ còn trên các tin đã gửi trước đây, vẫn xử lý được.
    newStage = 0;
    status = "learning";
    nextInDays = REVIEW_INTERVALS_DAYS[0];
  }
  const next = nextInDays === null ? null : isoNow(addDays(now, nextInDays));
  const nowIso = isoNow(now);
  await db.batch([
    db
      .prepare(
        `INSERT INTO review_items (item_type, item_id, status, stage, next_review_at, first_sent_at, last_sent_at,
           times_sent, times_remembered, times_forgot)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(item_type, item_id) DO UPDATE SET status = excluded.status, stage = excluded.stage,
           next_review_at = excluded.next_review_at, awaiting_since = NULL, nag_count = 0, saved_at = NULL,
           check_due = CASE WHEN excluded.status = 'remembered' THEN ? ELSE review_items.check_due END,
           relearn = CASE WHEN excluded.status = 'remembered' THEN 0 ELSE review_items.relearn END,
           times_remembered = review_items.times_remembered + excluded.times_remembered,
           times_forgot = review_items.times_forgot + excluded.times_forgot`,
      )
      .bind(itemType, itemId, status, newStage, next, nowIso, nowIso, response === "remembered" ? 1 : 0, response === "later" ? 1 : 0, checkDue),
    db
      .prepare(
        `UPDATE send_log SET response = ?, responded_at = ?
         WHERE id = (SELECT id FROM send_log WHERE item_type = ? AND item_id = ? ORDER BY sent_at DESC LIMIT 1)`,
      )
      .bind(response, nowIso, itemType, itemId),
  ]);
  return { status, nextInDays };
}

/** 📌 Học sau: cất vào danh sách riêng, thôi nhắc. Xem lại bằng /saved. */
export async function saveForLater(db: D1Database, itemType: ItemType, itemId: number, now: Date = new Date()): Promise<void> {
  const nowIso = isoNow(now);
  await db.batch([
    db
      .prepare(
        `INSERT INTO review_items (item_type, item_id, status, stage, next_review_at, first_sent_at, last_sent_at, times_sent, saved_at)
         VALUES (?, ?, 'saved', 0, NULL, ?, ?, 1, ?)
         ON CONFLICT(item_type, item_id) DO UPDATE SET status = 'saved', next_review_at = NULL,
           awaiting_since = NULL, nag_count = 0, saved_at = excluded.saved_at`,
      )
      .bind(itemType, itemId, nowIso, nowIso, nowIso),
    db
      .prepare(
        `UPDATE send_log SET response = 'saved', responded_at = ?
         WHERE id = (SELECT id FROM send_log WHERE item_type = ? AND item_id = ? ORDER BY sent_at DESC LIMIT 1)`,
      )
      .bind(nowIso, itemType, itemId),
  ]);
}

/** Lấy mục ra khỏi "Học sau" để học lại từ đầu (mốc 0). false nếu mục không nằm trong danh sách. */
export async function unsave(db: D1Database, itemType: ItemType, itemId: number): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE review_items SET status = 'learning', stage = 0, saved_at = NULL, awaiting_since = NULL, nag_count = 0
       WHERE item_type = ? AND item_id = ? AND status = 'saved'`,
    )
    .bind(itemType, itemId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export interface SavedItem {
  item_type: "vocab" | "expression";
  item_id: number;
  text: string;
  meaning_vi: string;
}

/** Danh sách "Học sau", mới cất trước. */
export async function listSaved(db: D1Database, limit: number): Promise<{ total: number; items: SavedItem[] }> {
  const from = `FROM review_items r
    LEFT JOIN vocabulary v ON r.item_type = 'vocab' AND v.id = r.item_id
    LEFT JOIN expressions e ON r.item_type = 'expression' AND e.id = r.item_id
    WHERE r.status = 'saved' AND r.item_type IN ('vocab', 'expression')
      AND COALESCE(v.is_active, e.is_active) = 1`;
  const [count, { results }] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n ${from}`).first<{ n: number }>(),
    db
      .prepare(
        `SELECT r.item_type, r.item_id, COALESCE(v.word, e.phrase) AS text, COALESCE(v.meaning_vi, e.meaning_vi) AS meaning_vi
         ${from} ORDER BY r.saved_at DESC, r.id DESC LIMIT ?`,
      )
      .bind(limit)
      .all<SavedItem>(),
  ]);
  return { total: count?.n ?? 0, items: results };
}

/** Bật/tắt yêu thích, trả về trạng thái mới. */
export async function toggleFavorite(db: D1Database, itemType: ItemType, itemId: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO review_items (item_type, item_id, status, is_favorite) VALUES (?, ?, 'new', 1)
       ON CONFLICT(item_type, item_id) DO UPDATE SET is_favorite = 1 - review_items.is_favorite
       RETURNING is_favorite`,
    )
    .bind(itemType, itemId)
    .first<{ is_favorite: number }>();
  return row?.is_favorite === 1;
}

// ------------------------------------------------------------------ thêm mục của bạn

export async function findVocabByKey(db: D1Database, word: string): Promise<Vocab | null> {
  return db.prepare(`SELECT ${VOCAB_COLS} FROM vocabulary v WHERE v.word_key = ?`).bind(normalizeKey(word)).first<Vocab>();
}

export async function findExpressionByKey(db: D1Database, phrase: string): Promise<Expression | null> {
  return db
    .prepare(`SELECT ${EXPR_COLS} FROM expressions e WHERE e.phrase_key = ?`)
    .bind(normalizeKey(phrase))
    .first<Expression>();
}

export async function insertUserVocab(db: D1Database, v: Omit<Vocab, "id" | "source">): Promise<number> {
  const res = await db
    .prepare(
      `INSERT INTO vocabulary (topic_id, word, word_key, ipa, pos, meaning_vi, usage_note, example_en, example_vi,
         category, source, source_file)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', 'telegram')`,
    )
    .bind(v.topic_id, v.word, normalizeKey(v.word), v.ipa, v.pos, v.meaning_vi, v.usage_note, v.example_en, v.example_vi, v.category)
    .run();
  return res.meta.last_row_id;
}

export async function insertUserExpression(db: D1Database, e: Omit<Expression, "id" | "source">): Promise<number> {
  const res = await db
    .prepare(
      `INSERT INTO expressions (topic_id, phrase, phrase_key, kind, tone, meaning_vi, usage_note, example_en, example_vi,
         category, source, source_file)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'User', 'user', 'telegram')`,
    )
    .bind(e.topic_id, e.phrase, normalizeKey(e.phrase), e.kind, e.tone, e.meaning_vi, e.usage_note, e.example_en, e.example_vi)
    .run();
  return res.meta.last_row_id;
}

/** Xóa mục do bạn thêm (nút Hoàn tác). Mục từ CSV không xóa được ở đây. */
export async function deleteUserItem(db: D1Database, itemType: "vocab" | "expression", id: number): Promise<boolean> {
  const table = itemType === "vocab" ? "vocabulary" : "expressions";
  const res = await db.prepare(`DELETE FROM ${table} WHERE id = ? AND source = 'user'`).bind(id).run();
  if ((res.meta.changes ?? 0) === 0) return false;
  await db.prepare("DELETE FROM review_items WHERE item_type = ? AND item_id = ?").bind(itemType, id).run();
  return true;
}

// ------------------------------------------------------------------ kế hoạch ngày (settings)

export type PlanKey = "vocab" | "expression" | "drill";
export const PLAN_KEYS: PlanKey[] = ["vocab", "expression", "drill"];

/** Kế hoạch ngày: giá trị bạn đặt (D1) đè lên mặc định. custom = những loại đã đặt riêng. */
export async function getDailyPlan(
  db: D1Database,
  defaults: Record<PlanKey, number>,
): Promise<{ plan: Record<PlanKey, number>; custom: Set<PlanKey> }> {
  const { results } = await db
    .prepare("SELECT key, value FROM settings WHERE key LIKE 'plan.%'")
    .all<{ key: string; value: string }>();
  const plan = { ...defaults };
  const custom = new Set<PlanKey>();
  for (const r of results) {
    const k = r.key.slice(5) as PlanKey;
    const n = Number.parseInt(r.value, 10);
    if (PLAN_KEYS.includes(k) && !Number.isNaN(n)) {
      plan[k] = n;
      custom.add(k);
    }
  }
  return { plan, custom };
}

export async function setPlanValue(db: D1Database, key: PlanKey, value: number): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(`plan.${key}`, String(value))
    .run();
}

/** Xóa giá trị tự đặt -> dùng lại mặc định (không truyền key: xóa cả kế hoạch lẫn giờ nhắc). */
export async function resetPlan(db: D1Database, key?: PlanKey): Promise<void> {
  if (key) await db.prepare("DELETE FROM settings WHERE key = ?").bind(`plan.${key}`).run();
  else await db.prepare(`DELETE FROM settings WHERE key LIKE 'plan.%' OR key = '${REMIND_KEY}'`).run();
}

const REMIND_KEY = "remind.hours";

/** Số giờ chờ trước khi nhắc lại mục chưa phản hồi: giá trị bạn đặt, không có thì mặc định. */
export async function getRemindHours(db: D1Database, fallback: number): Promise<{ hours: number; custom: boolean }> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(REMIND_KEY).first<{ value: string }>();
  const n = Number.parseInt(row?.value ?? "", 10);
  return Number.isNaN(n) ? { hours: fallback, custom: false } : { hours: n, custom: true };
}

export async function setRemindHours(db: D1Database, hours: number): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(REMIND_KEY, String(hours))
    .run();
}

/** Số mục MỚI đã gửi hôm nay. scheduledOnly: chỉ đếm tin bot tự gửi theo lịch. */
export async function countSentToday(
  db: D1Database,
  localDate: string,
  itemType: ItemType,
  scheduledOnly = false,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM send_log WHERE local_date = ? AND item_type = ? AND is_review = 0
       ${scheduledOnly ? "AND trigger = 'schedule'" : ""}`,
    )
    .bind(localDate, itemType)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

// Từ vựng / thành ngữ đến hạn: lịch ôn tới hạn, hoặc gửi rồi chưa phản hồi và đã tới giờ nhắc lại.
const DUE_FROM = `FROM review_items r
  LEFT JOIN vocabulary v ON r.item_type = 'vocab' AND v.id = r.item_id
  LEFT JOIN expressions e ON r.item_type = 'expression' AND e.id = r.item_id
  WHERE r.item_type IN ('vocab', 'expression') AND r.status = 'learning' AND r.next_review_at <= ?
    AND COALESCE(v.is_active, e.is_active) = 1`;

export async function countDue(db: D1Database, now: string): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n ${DUE_FROM}`).bind(now).first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Mục đến hạn sớm nhất. awaitingOnly: chỉ mục gửi rồi mà chưa phản hồi (dùng cho lượt nhắc
 * giữa các khung giờ; lịch ôn thường vẫn chỉ gửi đúng khung giờ).
 */
export async function pickDue(
  db: D1Database,
  now: string,
  opts: { awaitingOnly?: boolean } = {},
): Promise<{ item_type: "vocab" | "expression"; item_id: number } | null> {
  return db
    .prepare(
      `SELECT r.item_type, r.item_id ${DUE_FROM} ${opts.awaitingOnly ? "AND r.awaiting_since IS NOT NULL" : ""}
       ORDER BY r.next_review_at, r.id LIMIT 1`,
    )
    .bind(now)
    .first<{ item_type: "vocab" | "expression"; item_id: number }>();
}

/**
 * Từ đang học: từ gửi gần nhất mà chưa bấm Đã nhớ. Mỗi lúc chỉ có một từ như vậy; bot nhắc lại
 * nó mỗi remindHours giờ và chỉ gửi từ mới khi không còn từ nào đang học.
 */
export async function getActiveVocab(db: D1Database): Promise<(Vocab & { next_review_at: string | null }) | null> {
  return db
    .prepare(
      `SELECT ${VOCAB_COLS}, r.next_review_at FROM review_items r JOIN vocabulary v ON v.id = r.item_id
       WHERE r.item_type = 'vocab' AND r.status = 'learning' AND r.awaiting_since IS NOT NULL AND v.is_active = 1
       ORDER BY r.awaiting_since DESC, r.id DESC LIMIT 1`,
    )
    .first<Vocab & { next_review_at: string | null }>();
}

/** Từ trả lời sai lúc ôn tuần, chưa được gửi lại: học lại trước từ mới (sai sớm nhất trước). */
export async function pickRelearnVocab(db: D1Database): Promise<Vocab | null> {
  return db
    .prepare(
      `SELECT ${VOCAB_COLS} FROM review_items r JOIN vocabulary v ON v.id = r.item_id
       WHERE r.item_type = 'vocab' AND r.status = 'learning' AND r.relearn = 1 AND r.awaiting_since IS NULL
         AND v.is_active = 1
       ORDER BY r.id LIMIT 1`,
    )
    .first<Vocab>();
}

// ------------------------------------------------------------------ thống kê (/stats)

/** Số lần gửi ôn từ vựng trong ngày địa phương (cả cron lẫn lệnh). */
export async function countReviewedToday(db: D1Database, localDate: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM send_log WHERE local_date = ? AND item_type = 'vocab' AND is_review = 1")
    .bind(localDate)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export interface WeekStats {
  newVocab: number;
  remembered: number;
  later: number;
  translations: number;
  /** Điểm trung bình các bài dịch đã chấm; null nếu chưa có bài nào có điểm. */
  avgScore: number | null;
}

/**
 * Số liệu một khoảng thời gian (thường là tuần ISO).
 * fromDate/toDate: ngày địa phương (bao gồm cả hai đầu) cho cột send_log.local_date.
 * fromUtc/toUtc: mốc UTC [from, to) tương ứng, cho các cột chỉ lưu giờ UTC.
 */
export async function getWeekStats(
  db: D1Database,
  r: { fromDate: string; toDate: string; fromUtc: string; toUtc: string },
): Promise<WeekStats> {
  const [sent, resp, att] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM send_log
         WHERE item_type = 'vocab' AND is_review = 0 AND local_date BETWEEN ? AND ?`,
      )
      .bind(r.fromDate, r.toDate)
      .first<{ n: number }>(),
    // Chỉ đếm nút ✅ Đã nhớ / 🔁 Ôn lại sau trên thẻ từ & thành ngữ (câu dịch tự cập nhật khi chấm).
    db
      .prepare(
        `SELECT COALESCE(SUM(response = 'remembered'), 0) AS rem, COALESCE(SUM(response = 'later'), 0) AS later
         FROM send_log WHERE item_type IN ('vocab', 'expression') AND responded_at >= ? AND responded_at < ?`,
      )
      .bind(r.fromUtc, r.toUtc)
      .first<{ rem: number; later: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n, AVG(score) AS avg FROM attempts
         WHERE kind = 'translate' AND created_at >= ? AND created_at < ?`,
      )
      .bind(r.fromUtc, r.toUtc)
      .first<{ n: number; avg: number | null }>(),
  ]);
  return {
    newVocab: sent?.n ?? 0,
    remembered: resp?.rem ?? 0,
    later: resp?.later ?? 0,
    translations: att?.n ?? 0,
    avgScore: att?.avg ?? null, // AVG bỏ qua score NULL
  };
}

export interface TotalStats {
  learning: number;
  remembered: number;
  favorites: number;
  userAdded: number;
  saved: number;
}

export async function getTotalStats(db: D1Database): Promise<TotalStats> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM review_items r JOIN vocabulary v ON v.id = r.item_id
            WHERE r.item_type = 'vocab' AND r.status = 'learning' AND v.is_active = 1) AS learning,
         (SELECT COUNT(*) FROM review_items r JOIN vocabulary v ON v.id = r.item_id
            WHERE r.item_type = 'vocab' AND r.status = 'remembered' AND v.is_active = 1) AS remembered,
         (SELECT COUNT(*) FROM review_items WHERE is_favorite = 1) AS favorites,
         (SELECT COUNT(*) FROM vocabulary WHERE source = 'user')
           + (SELECT COUNT(*) FROM expressions WHERE source = 'user') AS user_added,
         (SELECT COUNT(*) FROM review_items WHERE status = 'saved') AS saved`,
    )
    .first<{ learning: number; remembered: number; favorites: number; user_added: number; saved: number }>();
  return {
    learning: row?.learning ?? 0,
    remembered: row?.remembered ?? 0,
    favorites: row?.favorites ?? 0,
    userAdded: row?.user_added ?? 0,
    saved: row?.saved ?? 0,
  };
}

/** Các mục (từ vựng / thành ngữ) đến hạn, sớm nhất trước. */
export async function listDue(
  db: D1Database,
  now: string,
  limit: number,
): Promise<{ text: string; meaning_vi: string; next_review_at: string }[]> {
  const { results } = await db
    .prepare(
      `SELECT COALESCE(v.word, e.phrase) AS text, COALESCE(v.meaning_vi, e.meaning_vi) AS meaning_vi, r.next_review_at
       ${DUE_FROM} ORDER BY r.next_review_at, r.id LIMIT ?`,
    )
    .bind(now, limit)
    .all<{ text: string; meaning_vi: string; next_review_at: string }>();
  return results;
}

/**
 * Các ngày địa phương (mới nhất trước) có ít nhất một phản hồi: bấm nút trên thẻ
 * (send_log.responded_at) hoặc gửi bài dịch (attempts.created_at). Cả hai cột lưu giờ UTC
 * nên dịch sang giờ địa phương bằng độ lệch múi giờ (phút), vd +420 cho UTC+7.
 */
export async function listActivityDates(db: D1Database, utcOffsetMinutes: number): Promise<string[]> {
  const shift = `${utcOffsetMinutes >= 0 ? "+" : "-"}${Math.abs(utcOffsetMinutes)} minutes`;
  const { results } = await db
    .prepare(
      `SELECT d FROM (
         SELECT date(responded_at, ?) AS d FROM send_log WHERE responded_at IS NOT NULL
         UNION
         SELECT date(created_at, ?) AS d FROM attempts
       ) WHERE d IS NOT NULL ORDER BY d DESC`,
    )
    .bind(shift, shift)
    .all<{ d: string }>();
  return results.map((r) => r.d);
}

/** Đánh dấu khung giờ đã chạy. false nếu đã chạy rồi (cron chạy lại). */
export async function claimSlot(db: D1Database, localDate: string, slot: string): Promise<boolean> {
  const res = await db
    .prepare("INSERT OR IGNORE INTO slot_runs (local_date, slot) VALUES (?, ?)")
    .bind(localDate, slot)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

// ------------------------------------------------------------------ câu luyện dịch

export interface Drill {
  id: number;
  topic_id: number | null;
  source_vi: string;
  sample_en: string;
  alt_en: string;
  key_hint: string;
  level: number;
  category: string;
}

const DRILL_COLS = "d.id, d.topic_id, d.source_vi, d.sample_en, d.alt_en, d.key_hint, d.level, d.category";

/**
 * Câu dịch: chưa làm, ưu tiên chủ đề tuần và mức 2–3 (sát trình độ TOEIC 520+);
 * hết câu mới thì lấy câu lâu chưa gặp nhất.
 */
export async function pickDrill(db: D1Database, topicId: number | null): Promise<Drill | null> {
  const unsent = `SELECT ${DRILL_COLS} FROM translation_drills d
    WHERE d.is_active = 1
      AND NOT EXISTS (SELECT 1 FROM review_items r WHERE r.item_type = 'drill' AND r.item_id = d.id)`;
  const order = "ORDER BY (d.level >= 2) DESC, RANDOM() LIMIT 1";
  const inTopic = await firstInTopic<Drill>(db, unsent, order, "d", topicId);
  if (inTopic) return inTopic;
  const any = await db.prepare(`${unsent} ${order}`).first<Drill>();
  if (any) return any;
  return db
    .prepare(
      `SELECT ${DRILL_COLS} FROM translation_drills d JOIN review_items r ON r.item_type = 'drill' AND r.item_id = d.id
       WHERE d.is_active = 1 ORDER BY r.last_sent_at LIMIT 1`,
    )
    .first<Drill>();
}

export async function getDrill(db: D1Database, id: number): Promise<Drill | null> {
  return db.prepare(`SELECT ${DRILL_COLS} FROM translation_drills d WHERE d.id = ?`).bind(id).first<Drill>();
}

export async function saveAttempt(
  db: D1Database,
  a: { kind: "translate" | "make_sentence"; itemType: ItemType; itemId: number; userText: string; score: number | null; feedback: string },
): Promise<void> {
  await db
    .prepare("INSERT INTO attempts (kind, item_type, item_id, user_text, score, feedback) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(a.kind, a.itemType, a.itemId, a.userText, a.score, a.feedback)
    .run();
}

// ------------------------------------------------------------------ phát âm (audio_cache)

export async function getAudio(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT file_id FROM audio_cache WHERE key = ?").bind(key).first<{ file_id: string }>();
  return row?.file_id ?? null;
}

export async function saveAudio(db: D1Database, key: string, fileId: string, chars: number): Promise<void> {
  await db
    .prepare("INSERT INTO audio_cache (key, file_id, chars) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET file_id = excluded.file_id")
    .bind(key, fileId, chars)
    .run();
}

// ------------------------------------------------------------------ trạng thái hội thoại

export interface ConversationState {
  state: string;
  payload: Record<string, unknown>;
}

export async function setState(
  db: D1Database,
  chatId: number,
  state: string,
  payload: Record<string, unknown>,
  ttlHours: number,
  now: Date = new Date(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO conversation_state (chat_id, state, payload, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET state = excluded.state, payload = excluded.payload,
         expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
    )
    .bind(chatId, state, JSON.stringify(payload), isoNow(new Date(now.getTime() + ttlHours * 3_600_000)), isoNow(now))
    .run();
}

/** Trạng thái còn hạn, hoặc null. */
export async function getState(db: D1Database, chatId: number, now: Date = new Date()): Promise<ConversationState | null> {
  const row = await db
    .prepare("SELECT state, payload, expires_at FROM conversation_state WHERE chat_id = ?")
    .bind(chatId)
    .first<{ state: string; payload: string; expires_at: string | null }>();
  if (!row) return null;
  if (row.expires_at && row.expires_at < isoNow(now)) return null;
  return { state: row.state, payload: JSON.parse(row.payload) as Record<string, unknown> };
}

export async function clearState(db: D1Database, chatId: number): Promise<void> {
  await db.prepare("DELETE FROM conversation_state WHERE chat_id = ?").bind(chatId).run();
}
