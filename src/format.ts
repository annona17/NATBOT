/** Định dạng tin nhắn (HTML của Telegram) và bàn phím nút bấm. */
import { InlineKeyboard } from "grammy";
import type { Grade } from "./claude";
import type { DailyPlan } from "./env";
import type { Stats } from "./flows";
import type { Drill, Expression, PlanKey, SavedItem, Topic, Vocab } from "./repo";

export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const TONE_LABEL: Record<string, string> = {
  work: "công sở",
  casual: "thân mật",
  general: "dùng chung",
};

// callback_data (tối đa 64 byte):
//   rv:<v|e>:<id>:<rem|later>   phản hồi ôn tập
//   sv:<v|e>:<id>               📌 Học sau (cất vào danh sách, thôi nhắc)
//   ul:<v|e>:<id>               lấy ra khỏi Học sau và học lại ngay
//   fav:<v|e>:<id>              bật/tắt yêu thích
//   tts:<v|e|d>:<id>            🔊 nghe phát âm (từ / thành ngữ / đáp án mẫu câu dịch)
//   topic:<id>                  chọn chủ đề tuần
//   more:v                      học thêm 1 từ khi đã đủ quota
//   undo:<v|e>:<id>             xóa mục vừa thêm qua /add
//   dr:<show|skip>:<id>         câu dịch: xem đáp án / bỏ qua
//   more:<v|e|d|r>              học thêm: từ / thành ngữ / câu dịch / ôn từ đến hạn
//   plan:<vocab|expression|drill|remind>:<+|->, plan:reset   chỉnh kế hoạch ngày / giờ nhắc lại
export type ShortType = "v" | "e";

export interface CardOptions {
  isReview?: boolean;
  /** Gửi lại vì lần trước chưa bấm nút nào. */
  isReminder?: boolean;
  topicName?: string;
}

const REMINDER_TAG = "🔔 Nhắc lại · bạn chưa trả lời";

export function vocabCard(v: Vocab, opts: CardOptions = {}): string {
  const lines: string[] = [];
  const head = [`📘 <b>${esc(v.word)}</b>`];
  if (v.ipa) head.push(esc(v.ipa));
  if (v.pos) head.push(`<i>${esc(v.pos)}</i>`);
  lines.push(head.join("  "));
  lines.push(`🇻🇳 ${esc(v.meaning_vi)}`);
  if (v.usage_note) lines.push(`💡 ${esc(v.usage_note)}`);
  if (v.example_en) {
    lines.push("");
    lines.push(`✏️ <i>${esc(v.example_en)}</i>`);
    if (v.example_vi) lines.push(`→ ${esc(v.example_vi)}`);
  }
  const tags: string[] = [];
  if (opts.isReminder) tags.push(REMINDER_TAG);
  else if (opts.isReview) tags.push("🔁 Ôn tập");
  if (opts.topicName) tags.push(`#${esc(opts.topicName.replace(/\s*&\s*/g, "_").replace(/\s+/g, ""))}`);
  if (v.source === "user") tags.push("📌 của bạn");
  if (tags.length) lines.push("", tags.join(" · "));
  return lines.join("\n");
}

export function expressionCard(e: Expression, opts: CardOptions = {}): string {
  const icon = e.kind === "idiom" ? "💬" : "🗣";
  const lines: string[] = [];
  lines.push(`${icon} <b>${esc(e.phrase)}</b>`);
  lines.push(`🇻🇳 ${esc(e.meaning_vi)}`);
  const tone = TONE_LABEL[e.tone] ?? e.tone;
  if (e.usage_note) lines.push(`💡 ${esc(e.usage_note)} <i>(${esc(tone)})</i>`);
  else lines.push(`🎚 Sắc thái: ${esc(tone)}`);
  if (e.example_en) {
    lines.push("");
    lines.push(`✏️ <i>${esc(e.example_en)}</i>`);
    if (e.example_vi) lines.push(`→ ${esc(e.example_vi)}`);
  }
  const tags: string[] = [e.kind === "idiom" ? "Thành ngữ" : "Câu hay"];
  if (opts.isReminder) tags.push(REMINDER_TAG);
  else if (opts.isReview) tags.push("🔁 Ôn tập");
  if (opts.topicName) tags.push(`#${esc(opts.topicName.replace(/\s*&\s*/g, "_").replace(/\s+/g, ""))}`);
  if (e.source === "user") tags.push("📌 của bạn");
  lines.push("", tags.join(" · "));
  return lines.join("\n");
}

function favLabel(isFavorite: boolean): string {
  return isFavorite ? "★ Đã lưu" : "⭐ Lưu";
}

/** Thẻ chưa phản hồi sẽ được nhắc lại cho tới khi bấm một trong ba nút đầu. */
function reviewKeyboard(type: ShortType, id: number, isFavorite: boolean): InlineKeyboard {
  return new InlineKeyboard()
    .text("✅ Đã nhớ", `rv:${type}:${id}:rem`)
    .text("🔁 Ôn lại sau", `rv:${type}:${id}:later`)
    .row()
    .text("📌 Học sau", `sv:${type}:${id}`)
    .text(favLabel(isFavorite), `fav:${type}:${id}`)
    .text("🔊 Nghe", `tts:${type}:${id}`);
}

export function vocabKeyboard(id: number, isFavorite = false): InlineKeyboard {
  return reviewKeyboard("v", id, isFavorite);
}

export function expressionKeyboard(id: number, isFavorite = false): InlineKeyboard {
  return reviewKeyboard("e", id, isFavorite);
}

/** Sau khi đã bấm Đã nhớ / Ôn lại / Học sau: còn nút yêu thích và nút nghe. */
export function favOnlyKeyboard(type: ShortType, id: number, isFavorite: boolean): InlineKeyboard {
  return new InlineKeyboard().text(favLabel(isFavorite), `fav:${type}:${id}`).text("🔊 Nghe", `tts:${type}:${id}`);
}

/** Tên hiển thị của chủ đề, kèm nhóm nếu là chủ đề con: "Tài chính › Thuế". */
export function topicLabel(topic: Topic, topics: Topic[]): string {
  const name = topic.name_vi || topic.name;
  const group = topic.parent_id !== null ? topics.find((t) => t.id === topic.parent_id) : undefined;
  return group ? `${group.name_vi || group.name} › ${name}` : name;
}

/**
 * Bàn phím chọn chủ đề, 2 cấp. groupId = null: danh sách nhóm (nhóm có chủ đề con thì mở ra
 * bằng tg:<id>, nhóm không có thì chọn luôn). groupId = id nhóm: các chủ đề con của nhóm đó.
 * ✅ đánh dấu chủ đề đang chọn và nhóm chứa nó.
 */
export function topicKeyboard(topics: Topic[], currentId: number | null, groupId: number | null = null): InlineKeyboard {
  const kb = new InlineKeyboard();
  const current = topics.find((t) => t.id === currentId);
  const currentGroup = current ? (current.parent_id ?? current.id) : null;
  const mark = (on: boolean, text: string) => `${on ? "✅ " : ""}${text}`;
  const items =
    groupId === null
      ? topics.filter((t) => t.parent_id === null)
      : topics.filter((t) => t.parent_id === groupId);
  items.forEach((t, i) => {
    const hasChildren = groupId === null && topics.some((c) => c.parent_id === t.id);
    const name = t.name_vi || t.name;
    if (hasChildren) kb.text(mark(t.id === currentGroup, `${name} ›`), `tg:${t.id}`);
    else kb.text(mark(t.id === currentId, name), `topic:${t.id}`);
    if (i % 2 === 1) kb.row();
  });
  if (groupId !== null) {
    if (items.length % 2 === 1) kb.row();
    kb.text("◀ Các nhóm", "tg:0");
  }
  return kb;
}

// ------------------------------------------------------------------ câu dịch

export function drillCard(d: Drill, opts: { topicName?: string } = {}): string {
  const lines = ["📝 <b>Dịch sang tiếng Anh:</b>", "", `🇻🇳 <b>${esc(d.source_vi)}</b>`];
  if (d.key_hint) lines.push("", `💡 Gợi ý: <tg-spoiler>${esc(d.key_hint)}</tg-spoiler>`);
  const tags = ["Luyện dịch", "★".repeat(Math.max(1, Math.min(3, d.level)))];
  if (opts.topicName) tags.push(`#${esc(opts.topicName.replace(/\s*&\s*/g, "_").replace(/\s+/g, ""))}`);
  lines.push("", tags.join(" · "), "", "<i>Nhắn bản dịch của bạn vào đây.</i>");
  return lines.join("\n");
}

export function drillKeyboard(id: number): InlineKeyboard {
  return new InlineKeyboard().text("👀 Xem đáp án", `dr:show:${id}`).text("⏭ Bỏ qua", `dr:skip:${id}`);
}

/** Dưới đáp án / kết quả chấm: nghe đáp án mẫu, làm câu khác. */
export function answerKeyboard(drillId: number): InlineKeyboard {
  return new InlineKeyboard().text("🔊 Nghe đáp án", `tts:d:${drillId}`).text("📝 Câu khác", "more:d");
}

export function answerBlock(d: Drill): string {
  const lines = [`✅ <b>Đáp án mẫu:</b> ${esc(d.sample_en)}`];
  const alts = d.alt_en.split("|").map((s) => s.trim()).filter(Boolean);
  if (alts.length) lines.push(`↔️ Cách khác: ${alts.map((a) => `<i>${esc(a)}</i>`).join(" · ")}`);
  if (d.key_hint) lines.push(`💡 Điểm cần nhớ: ${esc(d.key_hint)}`);
  return lines.join("\n");
}

const ISSUE_LABEL: Record<string, string> = {
  grammar: "Ngữ pháp",
  tense: "Thì",
  preposition: "Giới từ",
  collocation: "Kết hợp từ",
  word_choice: "Chọn từ",
  meaning: "Nghĩa",
  spelling: "Chính tả",
  naturalness: "Độ tự nhiên",
};

export function gradeCard(d: Drill, attempt: string, g: Grade): string {
  const icon = g.score >= 9 ? "🌟" : g.score >= 7 ? "👍" : g.score >= 4 ? "🙂" : "💪";
  const lines = [
    `${icon} <b>${g.score}/10</b> — ${esc(g.verdict)}`,
    "",
    `🇻🇳 ${esc(d.source_vi)}`,
    `✍️ Bạn: <i>${esc(attempt)}</i>`,
  ];
  if (g.good_points.length) lines.push("", ...g.good_points.map((p) => `👍 ${esc(p)}`));
  if (g.issues.length) {
    lines.push("");
    for (const i of g.issues) {
      lines.push(`• <b>${ISSUE_LABEL[i.category] ?? i.category}:</b> <s>${esc(i.original)}</s> → <b>${esc(i.suggestion)}</b>`);
      lines.push(`   ${esc(i.explanation)}`);
    }
  }
  if (g.issues.length && g.corrected && g.corrected !== attempt) lines.push("", `🛠 Sửa lại: ${esc(g.corrected)}`);
  lines.push(`🗣 Tự nhiên hơn: <i>${esc(g.natural)}</i>`);
  lines.push("", answerBlock(d));
  return lines.join("\n");
}

// ------------------------------------------------------------------ kế hoạch ngày

const PLAN_LABEL: Record<PlanKey, string> = { vocab: "📘 Từ vựng", expression: "💬 Thành ngữ", drill: "📝 Câu dịch" };

export interface RemindSetting {
  hours: number;
  custom: boolean;
  defaults: number;
}

export function planText(plan: DailyPlan, custom: Set<PlanKey>, defaults: DailyPlan, slots: string[], remind: RemindSetting): string {
  const lines = ["⚙️ <b>Kế hoạch mỗi ngày</b>", ""];
  for (const k of Object.keys(PLAN_LABEL) as PlanKey[]) {
    lines.push(`${PLAN_LABEL[k]}: <b>${plan[k]}</b>${custom.has(k) ? ` <i>(tự đặt, mặc định ${defaults[k]})</i>` : " <i>(mặc định)</i>"}`);
  }
  const remindVal = remind.hours > 0 ? `sau <b>${remind.hours}</b> giờ` : "<b>tắt</b> (chỉ ôn lại hôm sau)";
  lines.push(
    `🔔 Nhắc lại mục chưa trả lời: ${remindVal}${remind.custom ? ` <i>(tự đặt, mặc định ${remind.defaults})</i>` : " <i>(mặc định)</i>"}`,
  );
  lines.push("", `Bot tự gửi rải đều vào các khung giờ: ${slots.join(" · ")}.`);
  lines.push("Muốn học thêm lúc nào cũng được: /more");
  return lines.join("\n");
}

export function planKeyboard(plan: DailyPlan, remindHours: number): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const k of Object.keys(PLAN_LABEL) as PlanKey[]) {
    kb.text("➖", `plan:${k}:-`).text(`${PLAN_LABEL[k]}: ${plan[k]}`, `plan:${k}:=`).text("➕", `plan:${k}:+`).row();
  }
  kb.text("➖", "plan:remind:-")
    .text(`🔔 Nhắc lại: ${remindHours > 0 ? `${remindHours} giờ` : "tắt"}`, "plan:remind:=")
    .text("➕", "plan:remind:+")
    .row();
  return kb.text("↺ Về mặc định", "plan:reset");
}

// ------------------------------------------------------------------ học thêm

// ------------------------------------------------------------------ học sau

export function savedText(total: number, items: SavedItem[]): string {
  if (total === 0) {
    return "📌 Danh sách <b>Học sau</b> đang trống.\nBấm <b>📌 Học sau</b> trên thẻ từ / thành ngữ để cất lại, bot sẽ thôi nhắc mục đó.";
  }
  const lines = [`📌 <b>Học sau</b>: ${total} mục <i>(bot không nhắc các mục này)</i>`, ""];
  for (const it of items) {
    lines.push(`${it.item_type === "vocab" ? "📘" : "💬"} <b>${esc(it.text)}</b>${it.meaning_vi ? ` — ${esc(it.meaning_vi)}` : ""}`);
  }
  if (total > items.length) lines.push(`<i>… và ${total - items.length} mục khác</i>`);
  lines.push("", "Bấm một mục để học lại ngay (bot sẽ nhắc tiếp như mục mới).");
  return lines.join("\n");
}

export function savedKeyboard(items: SavedItem[]): InlineKeyboard | undefined {
  if (!items.length) return undefined;
  const kb = new InlineKeyboard();
  items.forEach((it, i) => {
    kb.text(`📖 ${it.text.length > 28 ? `${it.text.slice(0, 27)}…` : it.text}`, `ul:${it.item_type === "vocab" ? "v" : "e"}:${it.item_id}`);
    if (i % 2 === 1) kb.row();
  });
  return kb;
}

export function moreKeyboard(dueCount: number): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("📘 1 từ mới", "more:v")
    .text("💬 1 thành ngữ", "more:e")
    .row()
    .text("📝 1 câu dịch", "more:d");
  if (dueCount > 0) kb.text(`🔁 Ôn ${dueCount} mục đến hạn`, "more:r");
  return kb;
}

// ------------------------------------------------------------------ thống kê

const STATS_LABEL: Record<PlanKey, string> = { vocab: "📘 Từ mới", expression: "💬 Thành ngữ", drill: "📝 Câu dịch" };

function viNumber(n: number): string {
  return n.toFixed(1).replace(/\.0$/, "").replace(".", ",");
}

export function statsText(s: Stats): string {
  const [, mm, dd] = s.today.split("-");
  const lines: string[] = ["📊 <b>Tiến độ học</b>"];

  const streak = s.streak.days > 0 ? `🔥 Chuỗi <b>${s.streak.days}</b> ngày liên tiếp` : "🔥 Chưa có chuỗi ngày học";
  lines.push(s.streak.activeToday || s.streak.days === 0 ? streak : `${streak} <i>(hôm nay chưa học — học 1 mục để giữ chuỗi)</i>`);

  lines.push("", `<b>Hôm nay</b> (${dd}/${mm})`);
  for (const k of Object.keys(STATS_LABEL) as PlanKey[]) {
    const done = s.plan[k] > 0 && s.sentToday[k] >= s.plan[k];
    lines.push(`${STATS_LABEL[k]}: <b>${s.sentToday[k]}/${s.plan[k]}</b>${done ? " ✅" : ""}`);
  }
  lines.push(`🔁 Đã ôn: <b>${s.reviewedToday}</b> từ`);

  const w = s.weekStats;
  const topic = s.weekTopic ? ` · ${esc(s.weekTopic.name)}` : "";
  lines.push("", `<b>Tuần này</b> (${esc(s.week)}${topic})`);
  lines.push(`📘 Từ mới: <b>${w.newVocab}</b>`);
  lines.push(`✅ Đã nhớ: <b>${w.remembered}</b> · 🔁 Ôn lại sau: <b>${w.later}</b>`);
  lines.push(
    `📝 Câu đã dịch: <b>${w.translations}</b>` + (w.avgScore !== null ? ` · điểm TB <b>${viNumber(w.avgScore)}</b>/10` : ""),
  );

  const t = s.totals;
  lines.push("", "<b>Tổng</b>");
  lines.push(`📚 Đang học: <b>${t.learning}</b> từ · 🎓 Đã thuộc: <b>${t.remembered}</b> từ`);
  lines.push(`⭐ Yêu thích: <b>${t.favorites}</b> · 📌 Học sau: <b>${t.saved}</b> · ✍️ Bạn tự thêm: <b>${t.userAdded}</b>`);

  lines.push("");
  if (s.dueCount === 0) lines.push("<b>Cần ôn</b>: không có mục nào đến hạn 👏");
  else {
    lines.push(`<b>Cần ôn</b>: <b>${s.dueCount}</b> mục đến hạn`);
    for (const d of s.dueItems) lines.push(`• <b>${esc(d.text)}</b>${d.meaning_vi ? ` — ${esc(d.meaning_vi)}` : ""}`);
    if (s.dueCount > s.dueItems.length) lines.push(`<i>… và ${s.dueCount - s.dueItems.length} mục khác</i>`);
  }
  return lines.join("\n");
}

/** Có mục đến hạn thì thêm nút ôn ngay (dùng lại handler more:r). */
export function statsKeyboard(s: Stats): InlineKeyboard | undefined {
  return s.dueCount > 0 ? new InlineKeyboard().text("🔁 Ôn ngay", "more:r") : undefined;
}
