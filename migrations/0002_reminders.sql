-- NABOT: nhắc lại mục chưa phản hồi + danh sách "Học sau".
--
-- awaiting_since: thời điểm gửi gần nhất mà bạn chưa bấm nút nào (NULL = đã phản hồi).
--                 Mục đang chờ sẽ được gửi lại sau REMIND_HOURS giờ cho tới khi bạn bấm
--                 ✅ Đã nhớ / 🔁 Ôn lại sau / 📌 Học sau.
-- nag_count:      số lần đã nhắc lại liên tiếp mà vẫn chưa phản hồi; quá ngưỡng thì
--                 giãn ra 1 lần/ngày để khỏi nhắc dồn dập.
-- saved_at:       thời điểm bấm 📌 Học sau (status = 'saved': không nhắc, xem bằng /saved).

ALTER TABLE review_items ADD COLUMN awaiting_since TEXT;
ALTER TABLE review_items ADD COLUMN nag_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE review_items ADD COLUMN saved_at TEXT;

-- Mục đã gửi trước đây mà chưa từng bấm nút: coi như đang chờ phản hồi.
UPDATE review_items SET awaiting_since = last_sent_at
WHERE status = 'learning' AND item_type IN ('vocab', 'expression') AND last_sent_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM send_log s
    WHERE s.item_type = review_items.item_type AND s.item_id = review_items.item_id AND s.response IS NOT NULL
      AND s.responded_at >= review_items.last_sent_at
  );
