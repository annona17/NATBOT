-- NABOT: bộ nhớ đệm phát âm (🔊 Nghe).
-- Mỗi đoạn đọc chỉ tạo bằng Workers AI một lần; Telegram trả về file_id của tin thoại,
-- những lần nghe sau gửi lại file_id đó nên không tốn thêm hạn mức Workers AI.
-- key = SHA-256 của "model|giọng|nội dung đọc" (đổi câu ví dụ / giọng thì tự tạo lại).

CREATE TABLE audio_cache (
  key        TEXT PRIMARY KEY,
  file_id    TEXT NOT NULL,
  chars      INTEGER NOT NULL DEFAULT 0,  -- số ký tự đã gửi cho Workers AI (để ước lượng hạn mức)
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
