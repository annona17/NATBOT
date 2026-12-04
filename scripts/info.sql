-- Số lượng nội dung theo chủ đề (npm run info:local | info:remote)
SELECT
  t.name AS topic,
  (SELECT COUNT(*) FROM vocabulary v WHERE v.topic_id = t.id AND v.is_active = 1) AS vocab,
  (SELECT COUNT(*) FROM expressions e WHERE e.topic_id = t.id AND e.is_active = 1) AS expressions,
  (SELECT COUNT(*) FROM translation_drills d WHERE d.topic_id = t.id AND d.is_active = 1) AS drills,
  (SELECT COUNT(*) FROM vocabulary v WHERE v.topic_id = t.id AND v.is_active = 1 AND v.example_en = '') AS vocab_no_example
FROM topics t
WHERE t.is_active = 1
ORDER BY t.sort_order;
