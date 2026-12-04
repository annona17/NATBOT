/** Tiện ích thời gian theo múi giờ (Workers chạy UTC). */

export interface LocalTime {
  date: string; // YYYY-MM-DD
  hhmm: string; // HH:MM
  minutes: number; // phút trong ngày
}

export function localTime(now: Date, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const hh = get("hour");
  const mm = get("minute");
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hhmm: `${hh}:${mm}`,
    minutes: Number(hh) * 60 + Number(mm),
  };
}

/**
 * Khung giờ gửi tin đến hạn ở lần cron này.
 * Cron chạy mỗi `windowMinutes` phút; khung giờ được coi là đến hạn nếu nằm trong
 * [giờ hiện tại - windowMinutes, giờ hiện tại]. Cron trễ vài phút vẫn không bị lỡ;
 * gửi trùng được chặn ở DB (unique local_date + slot trong send_log).
 */
export function dueSlot(now: Date, timeZone: string, slots: string[], windowMinutes = 30): string | null {
  const { minutes } = localTime(now, timeZone);
  for (const slot of slots) {
    const [h, m] = slot.split(":").map(Number);
    const slotMin = h * 60 + m;
    if (minutes >= slotMin && minutes - slotMin < windowMinutes) return slot;
  }
  return null;
}

/** Nhãn tuần ISO-8601 theo ngày địa phương, vd "2026-W49". */
export function isoWeekLabel(localDate: string): string {
  const [y, mo, d] = localDate.split("-").map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d));
  const day = date.getUTCDay() || 7; // Thứ Hai = 1 ... Chủ nhật = 7
  date.setUTCDate(date.getUTCDate() + 4 - day); // Thứ Năm cùng tuần quyết định năm ISO
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
