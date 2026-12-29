-- Ôn tập cuối tuần (xem src/quiz.ts).
-- check_due: ngày địa phương (YYYY-MM-DD) từ này đến lượt ôn tuần; NULL = không cần ôn.
-- mastery: số lần ôn tuần trả lời đúng liên tiếp (đủ 3 = đã thuộc hẳn).
-- relearn: 1 = trả lời sai lúc ôn, cần học lại trước từ mới.
ALTER TABLE review_items ADD COLUMN check_due TEXT;
ALTER TABLE review_items ADD COLUMN mastery INTEGER NOT NULL DEFAULT 0;
ALTER TABLE review_items ADD COLUMN relearn INTEGER NOT NULL DEFAULT 0;

-- Từ đã bấm Đã nhớ trước khi có ôn tuần: đưa vào lượt ôn Chủ nhật gần nhất (giờ Việt Nam).
UPDATE review_items SET check_due = date('now', '+7 hours', 'weekday 0')
WHERE item_type = 'vocab' AND status = 'remembered' AND check_due IS NULL;

CREATE TABLE quiz_sessions (
  id          INTEGER PRIMARY KEY,
  week_label  TEXT NOT NULL UNIQUE,   -- tuần ISO, vd 2026-W52
  check_date  TEXT NOT NULL,          -- ngày ôn (Chủ nhật của tuần), dùng để chọn từ và hẹn lần sau
  total       INTEGER NOT NULL DEFAULT 0,
  current     INTEGER NOT NULL DEFAULT 0, -- số câu đã trả lời
  correct     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  started_at  TEXT,
  finished_at TEXT,
  reminded_at TEXT
);

CREATE TABLE quiz_questions (
  id          INTEGER PRIMARY KEY,
  session_id  INTEGER NOT NULL REFERENCES quiz_sessions(id),
  idx         INTEGER NOT NULL,       -- thứ tự trong phiên, từ 0
  item_id     INTEGER NOT NULL,       -- vocabulary.id
  kind        TEXT NOT NULL,          -- meaning | word | cloze | listen
  options     TEXT NOT NULL,          -- JSON: mảng vocabulary.id theo thứ tự hiện nút
  answer      INTEGER NOT NULL,       -- vị trí đáp án đúng trong options
  chosen      INTEGER,
  is_correct  INTEGER,
  answered_at TEXT,
  UNIQUE (session_id, idx)
);
