# NABOT — bot Telegram học tiếng Anh cá nhân

3 luồng: từ vựng theo chủ đề tuần (học từng từ: nhắc mỗi giờ tới khi Đã nhớ mới sang từ mới) · thành ngữ & câu hay · luyện dịch Việt → Anh.

Chạy trên **Cloudflare Workers + D1** (gói Free): Telegram gọi webhook vào Worker,
Cron Trigger mỗi 30 phút kiểm tra khung giờ để gửi tin.

## Cấu trúc

```
data/content/            NỘI DUNG TĨNH — sửa bằng Excel / trình soạn thảo
  topics.yaml              chủ đề tuần, 2 cấp: nhóm -> chủ đề con (mỗi nhóm của PDF TOEIC là 1 chủ đề)
  vocabulary/*.csv         từ vựng            (khóa: cột word)
  expressions/*.csv        thành ngữ, câu hay (khóa: cột phrase)
  drills/*.csv             câu luyện dịch     (khóa: cột source_vi)
migrations/              lược đồ D1 (SQL)
scripts/sync-content.ts  CSV/YAML → SQL → D1
scripts/info.sql         thống kê nhanh
src/                     mã Worker (index.ts: webhook + cron; bot.ts: lệnh Telegram)
tools/import_pdfs.py     tách 2 file PDF tài liệu thành CSV (Python, chạy trên máy)
wrangler.jsonc           cấu hình Worker, D1, cron, biến môi trường
```

## Nội dung

- Mỗi thư mục có thể có nhiều file CSV; thêm file mới là được.
- Cột `topic` phải là một `key` trong `topics.yaml`: key của chủ đề con, hoặc key của nhóm
  (thành ngữ, câu dịch thường chỉ gắn theo nhóm). Bot ưu tiên mục đúng chủ đề tuần, rồi mục
  cùng nhóm, cuối cùng mới lấy ngẫu nhiên.
- Sửa xong chạy `npm run sync:remote`. Tiến độ học **không** mất: dòng bị xóa khỏi CSV chỉ bị ẩn;
  mục bạn thêm qua `/add` không bị ghi đè; trùng khóa giữa các file thì gộp, ưu tiên dòng đầy đủ hơn.
- Lưu bằng **CSV UTF-8** khi sửa trong Excel để giữ tiếng Việt.

| File | Nguồn | Ghi chú |
|---|---|---|
| `vocabulary/toeic_600.csv` | tách từ PDF TOEIC | đủ ví dụ, chưa có lưu ý cách dùng |
| `vocabulary/tech_software.csv` | soạn tay | từ vựng phần mềm, đủ ví dụ |
| `expressions/idioms.csv` | soạn tay | thành ngữ + câu dùng trong họp / email |
| `drills/phrases_1000.csv` | tách từ PDF 1000 cụm từ | câu ngắn, mức cơ bản |
| `drills/work_tech.csv` | soạn tay | câu công việc, mức 2–3 |

`tools/import_pdfs.py` tạo lại 2 file từ PDF và **ghi đè** chúng — đã sửa tay thì đổi tên trước.

## Dữ liệu động (bot tự ghi)

| Bảng | Nội dung |
|---|---|
| `topic_weeks` | chủ đề đã chọn cho từng tuần |
| `review_items` | tiến độ ôn ngắt quãng từng mục (mốc, ngày ôn tiếp, yêu thích) |
| `send_log` | mỗi tin đã gửi + bạn bấm gì; chặn gửi trùng một khung giờ |
| `attempts` | bài dịch / câu đặt thử + nhận xét của Claude |
| `conversation_state` | bot đang chờ bạn trả lời gì (Worker không có bộ nhớ giữa các lần chạy) |
| `settings` | cài đặt đổi qua bot |

## Thiết lập lần đầu

```powershell
npm install
npx wrangler login                 # đăng nhập Cloudflare trên trình duyệt
npx wrangler d1 create nabot       # dán database_id vào wrangler.jsonc
npm run db:migrate:remote
npm run sync:remote
npm run info:remote
```

Bí mật (một lần cho mỗi giá trị):

```powershell
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put OWNER_TELEGRAM_ID
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put ANTHROPIC_API_KEY
```

Deploy rồi đăng ký webhook (cần `TELEGRAM_BOT_TOKEN` và `WEBHOOK_SECRET` trong `.dev.vars`,
trùng với secret đã đặt cho Worker):

```powershell
npm run deploy
npm run webhook -- https://nabot.<tên-tài-khoản>.workers.dev
```

`npm run webhook -- --info` để xem trạng thái webhook.

## Lệnh trong Telegram

| Lệnh / nút | Việc |
|---|---|
| `/topic` | xem / chọn chủ đề tuần: bấm nhóm (vd Tài chính ›) rồi chọn chủ đề con (vd Thuế). Lưu theo tuần ISO, tuần mới chưa chọn thì dùng chủ đề gần nhất |
| `/vocab` | gửi lại từ đang học (chưa bấm Đã nhớ); chưa có thì gửi 1 từ mới theo chủ đề tuần |
| `/idiom` | gửi 1 thành ngữ / câu hay chưa gửi, ưu tiên chủ đề tuần |
| `/translate` | gửi 1 câu tiếng Việt (ưu tiên mức 2–3); tin nhắn tiếp theo của bạn là bản dịch, Claude chấm điểm 0–10, chỉ lỗi thì / giới từ / collocation, gợi ý cách nói tự nhiên. Có nút Xem đáp án / Bỏ qua |
| `/settings` | chỉnh số thành ngữ / câu dịch mỗi ngày và số giờ nhắc lại từ bằng nút ➖ ➕, hoặc gõ `/settings idiom 2`, `/settings drill 2`, `/settings remind 4` (0 = tắt), `/settings reset` |
| `/more` | học thêm ngoài kế hoạch: từ đang học / 1 thành ngữ / 1 câu dịch |
| `/review` | ôn tập tuần: trắc nghiệm các từ đã nhớ (Chủ nhật 09:00 bot tự mời; làm sớm hoặc làm tiếp bằng lệnh này) |
| `/stats` | tiến độ: **hôm nay** (số từ mới và số lần nhắc lại; thành ngữ / câu dịch so với kế hoạch), **tuần này** (từ mới, số lần Đã nhớ, số câu đã dịch + điểm TB, chủ đề tuần), **tổng** (đang học, đã thuộc, yêu thích, tự thêm), **từ đang học** (số lần đã nhắc + nút xem lại) và 🔥 chuỗi ngày học liên tiếp. Ngày tính theo `TIMEZONE`; hôm nay chưa học thì chuỗi vẫn giữ đến hết ngày |
| `/add <từ hoặc câu> #chủ_đề` | Claude điền phiên âm, nghĩa, ví dụ rồi lưu (source = user); có nút Hoàn tác |
| ✅ Đã nhớ | thôi nhắc mục này (đã thuộc). Với từ vựng: bot gửi luôn từ mới (ngoài khung giờ từ vựng thì sáng hôm sau) |
| ⭐ Lưu | bật/tắt yêu thích |
| 🔊 Nghe | tin thoại phát âm: đọc từ / thành ngữ 2 lần (ngắt nghỉ) rồi đọc câu ví dụ. Dưới đáp án câu dịch có 🔊 Nghe đáp án |

Từ chưa có câu ví dụ (vd thêm vào CSV mà để trống): lần đầu gửi, bot nhờ Claude điền lưu ý + câu ví dụ và lưu thẳng vào D1.
`sync` không xóa phần này (ô trống trong CSV không ghi đè nội dung đã có).

Model Claude đặt ở `ANTHROPIC_MODEL` trong `wrangler.jsonc` (đang dùng `claude-haiku-5-5`).

## Lịch gửi

### Từ vựng: từng từ một

- Bot gửi 1 từ theo chủ đề tuần rồi 🔔 *nhắc lại* từ đó mỗi `REMIND_HOURS` giờ (mặc định 1; chỉnh bằng
  `/settings remind <giờ>`, 0 = tắt), không giới hạn số lần, cho tới khi bạn bấm **✅ Đã nhớ**.
- Bấm Đã nhớ thì gửi luôn từ mới. Không có giới hạn số từ mỗi ngày.
- Chỉ gửi / nhắc trong `VOCAB_HOURS` (mặc định `07:00-22:00`, giờ `TIMEZONE`). Bấm Đã nhớ ngoài khung đó thì
  07:00 sáng hôm sau mới có từ mới. Gõ `/vocab` thì lúc nào cũng xem được từ đang học.
- Đã nhớ thì từ vào lượt **ôn tập Chủ nhật** của tuần đó (xem dưới).

### Ôn tập cuối tuần (`src/quiz.ts`)

- **Chủ nhật 09:00** bot gửi tin 📝 *Ôn tập tuần* + nút ▶️ Bắt đầu; **20:00** chưa xong thì nhắc 1 lần.
  `/review` để làm sớm (từ thứ Bảy) hoặc làm tiếp; làm dở thì lần sau tiếp tục từ câu đang dừng.
- Ôn: từ Đã nhớ trong tuần + từ cũ tới hạn ôn lại (tối đa 5), tối đa 15 câu.
- Mỗi từ 1 câu trắc nghiệm 4 phương án, xoay vòng 4 dạng: nghĩa → từ · từ → nghĩa · điền vào câu ví dụ ·
  🔊 nghe → từ. Phương án nhiễu lấy cùng chủ đề con. Không đọc được âm thanh thì câu nghe đổi sang nghĩa → từ.
- Bấm đáp án: tin được sửa thành kết quả (đáp án, câu ví dụ, 🔊), rồi sang câu sau; hết thì gửi tổng kết
  (điểm, từ sai, từ thuộc hẳn, 🔥 chuỗi tuần ôn liên tiếp). `/stats` hiện điểm lần ôn gần nhất.
- **Đúng**: hẹn ôn lại sau 4 tuần; đúng 3 lần liên tiếp = 🎓 thuộc hẳn, thôi ôn.
  **Sai**: từ quay lại hàng học, được gửi lại **trước từ mới** và nhắc mỗi giờ tới khi Đã nhớ.
- Trong lúc phiên ôn của tuần chưa xong, cron tạm dừng gửi / nhắc từ vựng.
- Bảng: `quiz_sessions`, `quiz_questions`; cột `review_items.check_due / mastery / relearn` (migration 0005).

### Thành ngữ và câu dịch theo khung giờ

Mặc định **1 thành ngữ – 1 câu dịch** mỗi ngày (`DAILY_EXPRESSION_QUOTA`, `DAILY_DRILL_QUOTA` trong
`wrangler.jsonc`; `DAILY_VOCAB_QUOTA` không còn dùng). Giá trị đặt qua `/settings` lưu trong D1 (bảng
`settings`) và đè lên mặc định; `/settings reset` để quay lại.

Cron chạy mỗi 30 phút. Ở các khung giờ (`SEND_SLOTS`) bot rải phần kế hoạch, câu dịch ở khung cuối ngày.
Với 1-1 và 5 khung: 14:00 thành ngữ · 21:00 câu dịch. Thành ngữ / câu dịch không được nhắc lại.

Đầu mỗi tuần (khung giờ đầu tiên của tuần ISO, thường là 08:00 thứ Hai), nếu tuần đó chưa chọn chủ đề
thì bot gửi tin 📅 *Tuần mới* kèm nút chọn chủ đề; không chọn thì dùng tiếp chủ đề gần nhất. Mỗi tuần nhắc 1 lần.

Lỡ một khung (cron lỗi) thì khung sau gửi bù; cron chạy lại cùng khung không gửi trùng (bảng `slot_runs`).
Học thêm bằng lệnh hay `/more` **không** làm giảm phần bot tự gửi.

### Phát âm (🔊 Nghe)

Dùng Workers AI (binding `"ai"` trong `wrangler.jsonc`, không cần API key), mô hình Deepgram `@cf/deepgram/aura-1`,
xuất OGG/Opus nên Telegram hiện thành tin thoại. Giọng đặt ở `TTS_VOICE` (mặc định `asteria`; nam: `orion`, `arcas`…).
Aura không chỉnh được tốc độ, nên "đọc chậm" là đọc từ 2 lần có ngắt nghỉ; muốn chậm hơn nữa thì chỉnh tốc độ phát trong Telegram.

Hạn mức miễn phí: 10.000 neuron/ngày (đặt lại 00:00 UTC = 7h sáng giờ VN), Aura-1 ≈ 1.364 neuron / 1.000 ký tự
→ khoảng 7.000 ký tự, cỡ 80 lượt nghe *mới* mỗi ngày. Mỗi đoạn đọc chỉ tạo một lần: bot lưu `file_id` của Telegram
vào bảng `audio_cache` (migration `0003_audio_cache.sql`), nghe lại không tốn thêm. Hết hạn mức thì bot báo, không lỗi.

Cần migration `0002_reminders.sql` (thêm cột `awaiting_since`, `nag_count`, `saved_at` vào `review_items`):
và `0003_audio_cache.sql` (bảng `audio_cache`): chạy `npm run db:migrate:remote` **trước** khi deploy bản này.

## Kiểm thử

`npm run sync:sql && npm test` chạy các kịch bản bot với D1 giả lập (node:sqlite) và Telegram
giả lập — không cần tài khoản, mạng hay `workerd.exe`.

## Lưu ý trên máy này: Smart App Control

Windows 11 trên máy này bật **Smart App Control**, chặn `workerd.exe` (bộ chạy Workers cục bộ,
không có chữ ký số). Vì vậy các lệnh `--local` (`npm run dev`, `db:migrate:local`, `sync:local`,
`info:local`) **không chạy được ở đây**. Cách làm việc thay thế:

- Dùng D1 trên Cloudflare (`--remote`) — không cần `workerd.exe`.
- Thử Worker bằng `npx wrangler dev --remote` (chạy trên hạ tầng Cloudflare).
- Hoặc chạy dự án trong WSL (Linux) nếu muốn mọi thứ chạy cục bộ.

Không nên tắt Smart App Control chỉ vì việc này: tắt rồi thì không bật lại được nếu không cài lại Windows.

## Lệnh

| Lệnh | Việc |
|---|---|
| `npm run typecheck` | kiểm tra kiểu TypeScript |
| `npm run sync:sql` | chỉ sinh `data/build/sync.sql` để xem |
| `npm run sync:remote` | đồng bộ nội dung lên D1 |
| `npm run info:remote` | số lượng nội dung theo chủ đề |
| `npm run db:migrate:remote` | áp migration mới |
| `npm run deploy` | đưa Worker lên Cloudflare |
| `npm run webhook -- <url>` | đăng ký webhook + menu lệnh với Telegram |
| `npm test` | chạy kịch bản kiểm thử |
