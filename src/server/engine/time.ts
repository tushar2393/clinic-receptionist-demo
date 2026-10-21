// Date/time helpers. All clinic dates are "YYYY-MM-DD" and times "HH:MM" (24h) in clinic local time (IST).
import { WEEKDAYS, type ClinicConfig, type Weekday } from "../clinics.js";

const TZ = "Asia/Kolkata";

export interface LocalNow {
  date: string; // YYYY-MM-DD
  minutes: number; // minutes since local midnight
  weekday: Weekday;
}

export function localNow(at: Date = new Date()): LocalNow {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  return { date, minutes: Number(get("hour")) * 60 + Number(get("minute")), weekday: weekdayOf(date) };
}

function toUtc(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function addDays(date: string, n: number): string {
  const d = toUtc(date);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[toUtc(date).getUTCDay()];
}

export function diffDays(a: string, b: string): number {
  return Math.round((toUtc(b).getTime() - toUtc(a).getTime()) / 86_400_000);
}

export const toMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
export const fromMinutes = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** "17:30" -> "5:30 PM" */
export function fmtTime(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "2026-10-22" -> "Thu, 22 Oct" (+ "Today"/"Tomorrow" when relevant) */
export function fmtDate(date: string, now: LocalNow = localNow(), lang: "en" | "hi" = "en"): string {
  const d = toUtc(date);
  const base = `${DAY_NAMES[d.getUTCDay()].slice(0, 3)}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  const delta = diffDays(now.date, date);
  if (delta === 0) return `${lang === "hi" ? "Aaj" : "Today"} (${base})`;
  if (delta === 1) return `${lang === "hi" ? "Kal" : "Tomorrow"} (${base})`;
  return base;
}

export function dayName(date: string): string {
  return DAY_NAMES[toUtc(date).getUTCDay()];
}

export function isOpenDay(clinic: ClinicConfig, date: string): boolean {
  return clinic.hours[weekdayOf(date)].length > 0;
}

export function isOpenNow(clinic: ClinicConfig, now: LocalNow = localNow()): boolean {
  return clinic.hours[now.weekday].some((s) => now.minutes >= toMinutes(s.start) && now.minutes < toMinutes(s.end));
}

export function nextOpenDay(clinic: ClinicConfig, from: string, includeFrom = false): string {
  let d = includeFrom ? from : addDays(from, 1);
  for (let i = 0; i < 14 && !isOpenDay(clinic, d); i++) d = addDays(d, 1);
  return d;
}

export const WEEKDAY_INDEX: Record<Weekday, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
