import type { ClinicConfig } from "../clinics.js";
import type { Appointment } from "../storage/types.js";
import { fromMinutes, localNow, toMinutes, weekdayOf, nextOpenDay, type LocalNow } from "./time.js";
import type { Period } from "./nlu.js";

/** All slot start times for a date, ignoring bookings. */
export function allSlots(clinic: ClinicConfig, date: string): string[] {
  const out: string[] = [];
  for (const s of clinic.hours[weekdayOf(date)]) {
    for (let m = toMinutes(s.start); m + clinic.slotMinutes <= toMinutes(s.end); m += clinic.slotMinutes) out.push(fromMinutes(m));
  }
  return out;
}

/** Free slots: within timings, not already booked, and (for today) at least 30 min from now. */
export function freeSlots(clinic: ClinicConfig, date: string, appts: Appointment[], now: LocalNow = localNow()): string[] {
  if (date < now.date) return [];
  const taken = new Set(appts.filter((a) => a.status === "booked" && a.date === date).map((a) => a.time));
  return allSlots(clinic, date).filter((t) => !taken.has(t) && (date > now.date || toMinutes(t) >= now.minutes + 30));
}

export function inPeriod(time: string, p: Period | null): boolean {
  if (!p) return true;
  const m = toMinutes(time);
  if (p === "morning") return m < 12 * 60;
  if (p === "afternoon") return m >= 12 * 60 && m < 17 * 60;
  if (p === "evening") return m >= 16 * 60;
  return m >= 19 * 60; // night
}

/** The `count` free slots closest to a wanted time. */
export function nearest(slots: string[], wanted: string, count = 4): string[] {
  const w = toMinutes(wanted);
  return [...slots].sort((a, b) => Math.abs(toMinutes(a) - w) - Math.abs(toMinutes(b) - w) || a.localeCompare(b)).slice(0, count).sort();
}

/** First open day (from `from`, inclusive) that still has free slots. */
export function firstDayWithSlots(clinic: ClinicConfig, from: string, appts: Appointment[], now: LocalNow = localNow()): string | null {
  let d = nextOpenDay(clinic, from, true);
  for (let i = 0; i < 21; i++) {
    if (freeSlots(clinic, d, appts, now).length) return d;
    d = nextOpenDay(clinic, d);
  }
  return null;
}

/** A short, spread-out selection for quick-reply chips. */
export function pickChips(slots: string[], max = 6): string[] {
  if (slots.length <= max) return slots;
  const out: string[] = [];
  for (let i = 0; i < max; i++) out.push(slots[Math.round((i * (slots.length - 1)) / (max - 1))]);
  return [...new Set(out)];
}
