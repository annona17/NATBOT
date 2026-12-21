-- Chủ đề 2 cấp: nhóm (parent_id NULL) -> chủ đề con. Xem data/content/topics.yaml.
ALTER TABLE topics ADD COLUMN parent_id INTEGER REFERENCES topics(id);
