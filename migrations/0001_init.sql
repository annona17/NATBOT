-- NABOT: lược đồ ban đầu cho Cloudflare D1 (SQLite).
-- Thời gian lưu dạng TEXT ISO-8601 theo UTC, vd '2026-12-04T08:00:00Z'.
-- Boolean lưu INTEGER 0/1.

-- =================================================================== NỘI DUNG TĨNH
-- Được nạp từ data/content/*.csv|yaml bằng `npm run sync:*`.
-- source = 'seed' (từ CSV) | 'user' (thêm qua /add, không bao giờ bị ghi đè khi đồng bộ)
-- sync_run = mã lần đồng bộ gần nhất có dòng này; dòng seed không có trong lần đồng bộ
--            mới nhất sẽ bị is_active = 0 (ẩn nhưng giữ tiến độ học).

CREATE TABLE topics (
  id          INTEGER PRIMARY KEY,
  key         TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  name_vi     TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  is_active   INTEGER NOT NULL DEFAULT 1,
  sync_run    TEXT
);

CREATE TABLE vocabulary (
  id          INTEGER PRIMARY KEY,
  topic_id    INTEGER REFERENCES topics(id),
  word        TEXT NOT NULL,
  word_key    TEXT NOT NULL UNIQUE,          -- word viết thường, để so khớp
  ipa         TEXT NOT NULL DEFAULT '',
  pos         TEXT NOT NULL DEFAULT '',
  meaning_vi  TEXT NOT NULL DEFAULT '',
  usage_note  TEXT NOT NULL DEFAULT '',
  example_en  TEXT NOT NULL DEFAULT '',
  example_vi  TEXT NOT NULL DEFAULT '',
  category    TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'seed',
  source_file TEXT NOT NULL DEFAULT '',
  is_active   INTEGER NOT NULL DEFAULT 1,
  sync_run    TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX ix_vocab_topic ON vocabulary(topic_id, is_active);

CREATE TABLE expressions (
  id          INTEGER PRIMARY KEY,
  topic_id    INTEGER REFERENCES topics(id),
  phrase      TEXT NOT NULL,
  phrase_key  TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL DEFAULT 'idiom',   -- idiom | interesting_sentence
  tone        TEXT NOT NULL DEFAULT 'general', -- work | casual | general
  meaning_vi  TEXT NOT NULL DEFAULT '',
  usage_note  TEXT NOT NULL DEFAULT '',
  example_en  TEXT NOT NULL DEFAULT '',
  example_vi  TEXT NOT NULL DEFAULT '',
  category    TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'seed',
  source_file TEXT NOT NULL DEFAULT '',
  is_active   INTEGER NOT NULL DEFAULT 1,
  sync_run    TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX ix_expr_topic ON expressions(topic_id, is_active);

CREATE TABLE translation_drills (
  id          INTEGER PRIMARY KEY,
  topic_id    INTEGER REFERENCES topics(id),
  source_vi   TEXT NOT NULL,
  source_key  TEXT NOT NULL UNIQUE,
  sample_en   TEXT NOT NULL DEFAULT '',
  alt_en      TEXT NOT NULL DEFAULT '',        -- các cách dịch khác, cách nhau bởi ' | '
  key_hint    TEXT NOT NULL DEFAULT '',
  level       INTEGER NOT NULL DEFAULT 1,      -- 1 cơ bản, 2 trung bình, 3 nâng cao
  category    TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'seed',
  source_file TEXT NOT NULL DEFAULT '',
  is_active   INTEGER NOT NULL DEFAULT 1,
  sync_run    TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX ix_drill_topic ON translation_drills(topic_id, is_active, level);

-- =================================================================== DỮ LIỆU ĐỘNG
-- Bot tự ghi. item_type dùng chung: 'vocab' | 'expression' | 'drill'

-- Chủ đề được chọn cho từng tuần (lịch sử). week_label theo ISO, vd '2026-W49'.
CREATE TABLE topic_weeks (
  id         INTEGER PRIMARY KEY,
  week_label TEXT NOT NULL UNIQUE,
  topic_id   INTEGER NOT NULL REFERENCES topics(id),
  chosen_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Tiến độ ôn ngắt quãng của từng mục.
CREATE TABLE review_items (
  id               INTEGER PRIMARY KEY,
  item_type        TEXT NOT NULL,
  item_id          INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'new',  -- new | learning | remembered
  stage            INTEGER NOT NULL DEFAULT 0,   -- chỉ số trong bảng khoảng cách ôn
  next_review_at   TEXT,
  first_sent_at    TEXT,
  last_sent_at     TEXT,
  times_sent       INTEGER NOT NULL DEFAULT 0,
  times_remembered INTEGER NOT NULL DEFAULT 0,
  times_forgot     INTEGER NOT NULL DEFAULT 0,
  is_favorite      INTEGER NOT NULL DEFAULT 0,
  UNIQUE (item_type, item_id)
);
CREATE INDEX ix_review_due ON review_items(item_type, next_review_at);

-- Mỗi tin bot đã gửi: tính quota ngày + thống kê.
CREATE TABLE send_log (
  id                  INTEGER PRIMARY KEY,
  item_type           TEXT NOT NULL,
  item_id             INTEGER NOT NULL,
  sent_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  local_date          TEXT NOT NULL,                  -- ngày theo TIMEZONE, vd '2026-12-04'
  slot                TEXT,                           -- khung giờ, vd '08:00'; NULL nếu gửi theo lệnh
  trigger             TEXT NOT NULL DEFAULT 'schedule', -- schedule | command
  is_review           INTEGER NOT NULL DEFAULT 0,
  telegram_message_id INTEGER,
  response            TEXT,                           -- remembered | later | favorite ...
  responded_at        TEXT
);
CREATE INDEX ix_send_log_date ON send_log(local_date, item_type, trigger);

-- Khung giờ đã chạy: chống gửi trùng khi cron chạy lại cùng một khung giờ.
CREATE TABLE slot_runs (
  local_date TEXT NOT NULL,
  slot       TEXT NOT NULL,
  ran_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  PRIMARY KEY (local_date, slot)
);

-- Bài làm của bạn: dịch Việt → Anh hoặc đặt câu thử với 1 từ.
CREATE TABLE attempts (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL,          -- translate | make_sentence
  item_type  TEXT NOT NULL,
  item_id    INTEGER NOT NULL,
  user_text  TEXT NOT NULL,
  score      INTEGER,                -- 0-10
  feedback   TEXT NOT NULL DEFAULT '', -- JSON nhận xét từ Claude
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX ix_attempts_created ON attempts(created_at);

-- Trạng thái hội thoại (Worker không giữ bộ nhớ giữa các lần chạy),
-- vd đang chờ bạn gửi bản dịch cho drill số 12.
CREATE TABLE conversation_state (
  chat_id    INTEGER PRIMARY KEY,
  state      TEXT NOT NULL,          -- awaiting_translation | awaiting_sentence | ...
  payload    TEXT NOT NULL DEFAULT '{}',
  expires_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Cài đặt đổi được qua bot (ghi đè giá trị vars trong wrangler.jsonc).
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
