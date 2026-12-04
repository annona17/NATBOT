/** Định dạng tin nhắn (HTML của Telegram) và bàn phím nút bấm. */
import { InlineKeyboard } from "grammy";
import type { Grade } from "./claude";
import type { DailyPlan } from "./env";
import type { Stats } from "./flows";
import type { Drill, Expression, PlanKey, Topic, Vocab } from "./repo";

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
//   fav:<v|e>:<id>              bật/tắt yêu thích
//   topic:<id>                  chọn chủ đề tuần
//   more:v                      học thêm 1 từ khi đã đủ quota
//   undo:<v|e>:<id>             xóa mục vừa thêm qua /add
//   dr:<show|skip>:<id>         câu dịch: xem đáp án / bỏ qua
//   more:<v|e|d|r>              học thêm: từ / thành ngữ / câu dịch / ôn từ đến hạn
//   plan:<vocab|expression|drill>:<+|->, plan:reset   chỉnh kế hoạch ngày
export type ShortType = "v" | "e";

export function vocabCard(v: Vocab, opts: { isReview?: boolean; topicName?: string } = {}): string {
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
  if (opts.isReview) tags.push("🔁 Ôn tập");
  if (opts.topicName) tags.push(`#${esc(opts.topicName.replace(/\s*&\s*/g, "_").replace(/\s+/g, ""))}`);
  if (v.source === "user") tags.push("📌 của bạn");
  if (tags.length) lines.push("", tags.join(" · "));
  return lines.join("\n");
}

export function expressionCard(e: Expression, opts: { topicName?: string } = {}): string {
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
  if (opts.topicName) tags.push(`#${esc(opts.topicName.replace(/\s*&\s*/g, "_").replace(/\s+/g, ""))}`);
  if (e.source === "user") tags.push("📌 của bạn");
  lines.push("", tags.join(" · "));
  return lines.join("\n");
}

function favLabel(isFavorite: boolean): string {
  return isFavorite ? "★ Đã lưu" : "⭐ Lưu";
}

export function vocabKeyboard(id: number, isFavorite = false): InlineKeyboard {
  return new InlineKeyboard()
    .text("✅ Đã nhớ", `rv:v:${id}:rem`)
    .text("🔁 Ôn lại sau", `rv:v:${id}:later`)
    .row()
    .text(favLabel(isFavorite), `fav:v:${id}`);
}

export function expressionKeyboard(id: number, isFavorite = false): InlineKeyboard {
  return new InlineKeyboard().text(favLabel(isFavorite), `fav:e:${id}`);
}

/** Sau khi đã bấm Đã nhớ / Ôn lại: chỉ còn nút yêu thích. */
export function favOnlyKeyboard(type: ShortType, id: number, isFavorite: boolean): InlineKeyboard {
  return new InlineKeyboard().text(favLabel(isFavorite), `fav:${type}:${id}`);
}

export function topicKeyboard(topics: Topic[], currentId: number | null): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const t of topics) {
    kb.text(`${t.id === currentId ? "✅ " : ""}${t.name_vi || t.name}`, `topic:${t.id}`).row();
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

export function planText(plan: DailyPlan, custom: Set<PlanKey>, defaults: DailyPlan, slots: string[]): string {
  const lines = ["⚙️ <b>Kế hoạch mỗi ngày</b>", ""];
  for (const k of Object.keys(PLAN_LABEL) as PlanKey[]) {
    lines.push(`${PLAN_LABEL[k]}: <b>${plan[k]}</b>${custom.has(k) ? ` <i>(tự đặt, mặc định ${defaults[k]})</i>` : " <i>(mặc định)</i>"}`);
  }
  lines.push("", `Bot tự gửi rải đều vào các khung giờ: ${slots.join(" · ")}.`);
  lines.push("Muốn học thêm lúc nào cũng được: /more");
  return lines.join("\n");
}

export function planKeyboard(plan: DailyPlan): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const k of Object.keys(PLAN_LABEL) as PlanKey[]) {
    kb.text("➖", `plan:${k}:-`).text(`${PLAN_LABEL[k]}: ${plan[k]}`, `plan:${k}:=`).text("➕", `plan:${k}:+`).row();
  }
  return kb.text("↺ Về mặc định", "plan:reset");
}

// ------------------------------------------------------------------ học thêm

export function moreKeyboard(dueCount: number): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("📘 1 từ mới", "more:v")
    .text("💬 1 thành ngữ", "more:e")
    .row()
    .text("📝 1 câu dịch", "more:d");
  if (dueCount > 0) kb.text(`🔁 Ôn ${dueCount} từ đến hạn`, "more:r");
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
  lines.push(`⭐ Yêu thích: <b>${t.favorites}</b> · 📌 Bạn tự thêm: <b>${t.userAdded}</b>`);

  lines.push("");
  if (s.dueCount === 0) lines.push("<b>Cần ôn</b>: không có từ nào đến hạn 👏");
  else {
    lines.push(`<b>Cần ôn</b>: <b>${s.dueCount}</b> từ đến hạn`);
    for (const d of s.dueWords) lines.push(`• <b>${esc(d.word)}</b>${d.meaning_vi ? ` — ${esc(d.meaning_vi)}` : ""}`);
    if (s.dueCount > s.dueWords.length) lines.push(`<i>… và ${s.dueCount - s.dueWords.length} từ khác</i>`);
  }
  return lines.join("\n");
}

/** Có từ đến hạn thì thêm nút ôn ngay (dùng lại handler more:r). */
export function statsKeyboard(s: Stats): InlineKeyboard | undefined {
  return s.dueCount > 0 ? new InlineKeyboard().text("🔁 Ôn ngay", "more:r") : undefined;
}
