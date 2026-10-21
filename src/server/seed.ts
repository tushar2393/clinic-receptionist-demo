// Sample data so the owner dashboard is never empty in a demo. Dates are relative to "now" (IST).
import { randomUUID } from "node:crypto";
import type { ClinicConfig } from "./clinics.js";
import type { Alert, Appointment, ChatMessage, Enquiry, SeedData } from "./storage/types.js";
import { addDays, isOpenDay, localNow, nextOpenDay, toMinutes, weekdayOf } from "./engine/time.js";

interface SeedAppt { day: 0 | 1 | 2; time: string; name: string; phone: string; serviceId: string; concern?: string }
interface SeedEnquiry {
  minutesAgo?: number; // relative
  daysAgo?: number; // or an absolute IST clock time N days ago
  at?: string;
  name: string | null;
  phone: string | null;
  lang: "en" | "hi";
  intents: string[];
  summary: string;
  booked?: SeedAppt;
  alert?: { type: "urgent" | "handoff"; status?: "open" | "resolved" };
  chat: [("p" | "b"), string][];
}

const DENTAL_SEED: { appts: SeedAppt[]; enquiries: SeedEnquiry[] } = {
  appts: [
    { day: 0, time: "10:30", name: "Sunita Deshpande", phone: "9822011111", serviceId: "cleaning" },
    { day: 0, time: "12:00", name: "Amit Kulkarni", phone: "9850022222", serviceId: "rct", concern: "2nd sitting" },
    { day: 0, time: "19:00", name: "Rohan Patil", phone: "9890044444", serviceId: "filling" },
    { day: 1, time: "11:00", name: "Neha Gokhale", phone: "9765055555", serviceId: "consult", concern: "Sensitivity to cold water" },
    { day: 1, time: "18:00", name: "Vikram Shinde", phone: "9623066666", serviceId: "whitening" },
    { day: 2, time: "10:00", name: "Aarav Mehta (age 7)", phone: "9881077777", serviceId: "kids" },
  ],
  enquiries: [
    {
      minutesAgo: 35, name: "Sanjay Pawar", phone: "9876501234", lang: "en", intents: ["urgent"],
      summary: "URGENT: “Severe pain and swelling on the left side since last night” · Asked for a call back",
      alert: { type: "urgent" },
      chat: [
        ["p", "Severe pain and swelling on the left side since last night, can't sleep"],
        ["b", "I'm really sorry you're going through this 🙏 Please *call the clinic right away on +91 98220 12345* — the doctor will try to see you at the earliest.\n\n🚩 I've flagged your message as *URGENT* for the doctor."],
        ["p", "Sanjay Pawar 9876501234"],
        ["b", "Thank you Sanjay! 🙏 The clinic team will reach you on 📱 98765 01234 shortly."],
      ],
    },
    {
      daysAgo: 0, at: "08:15", name: "Kavita More", phone: "9921088888", lang: "en", intents: ["insurance", "handoff"],
      summary: "Question for staff: “Do you accept Star Health cashless for root canal?”",
      alert: { type: "handoff" },
      chat: [
        ["p", "Do you accept Star Health cashless for root canal?"],
        ["b", "🧾 We don't do cashless insurance, but we give a detailed bill and treatment report you can submit for reimbursement.\n\nI'll also *ask the staff and get back to you* on Star Health specifically."],
      ],
    },
    {
      daysAgo: 1, at: "22:47", name: "Rohit Wagh", phone: "9970099999", lang: "hi", intents: ["fees", "booking"],
      summary: "Asked root canal cost at 10:47 PM (after hours) · Booked Root Canal Treatment",
      booked: { day: 1, time: "17:00", name: "Rohit Wagh", phone: "9970099999", serviceId: "rct", concern: "Root canal ka kitna kharcha hai?" },
      chat: [
        ["p", "Root canal ka kitna kharcha hai?"],
        ["b", "🦷 *Root canal (RCT)*: ₹4,000 – ₹7,000 per tooth (crown extra: ₹3,000 – ₹12,000) · 2–3 sittings"],
        ["p", "kal shaam 5 baje milega?"],
        ["b", "Haan ji! Kal shaam 5:00 PM free hai. Patient ka naam?"],
        ["p", "Rohit Wagh 9970099999"],
        ["b", "✅ *Appointment confirm ho gaya!*"],
      ],
    },
    {
      daysAgo: 1, at: "15:10", name: "Priya Joshi", phone: "9604033333", lang: "hi", intents: ["booking"],
      summary: "Booked Braces / Aligners Consultation for her daughter",
      booked: { day: 0, time: "17:30", name: "Priya Joshi", phone: "9604033333", serviceId: "braces", concern: "Beti ke teedhe daant" },
      chat: [
        ["p", "Beti ke daant teedhe hain, braces consult ke liye appointment chahiye"],
        ["b", "Zaroor! Aap kis din aana chahenge? 📅"],
        ["p", "kal saade 5"],
        ["b", "✅ *Appointment confirm ho gaya!*"],
      ],
    },
    {
      daysAgo: 1, at: "21:32", name: "Meera Iyer", phone: null, lang: "en", intents: ["fees", "payment"],
      summary: "Asked about teeth whitening price & EMI (after hours)",
      chat: [
        ["p", "How much is teeth whitening? Do you have EMI?"],
        ["b", "🦷 *Teeth Whitening*: ₹5,000 – ₹12,000 · 60 min\n\n💳 UPI, cash, cards; no-cost EMI above ₹20,000."],
      ],
    },
    {
      minutesAgo: 140, name: null, phone: null, lang: "hi", intents: ["parking", "location"],
      summary: "Asked about parking & location",
      chat: [
        ["p", "Parking hai kya? clinic kahan hai exactly"],
        ["b", "🅿️ Free 2-wheeler parking in front of the clinic; car parking in the Shivtirth Complex basement.\n\n📍 Shop 4, Shivtirth Complex, Karve Road, Kothrud"],
      ],
    },
  ],
};

const GENERAL_SEED: { appts: SeedAppt[]; enquiries: SeedEnquiry[] } = {
  appts: [
    { day: 0, time: "09:30", name: "Suresh Bhosale", phone: "9822011112", serviceId: "consult", concern: "BP follow-up" },
    { day: 0, time: "11:00", name: "Anita Kale", phone: "9850022223", serviceId: "healthcheck" },
    { day: 0, time: "18:30", name: "Ishaan Rao (age 4)", phone: "9890044445", serviceId: "vaccine" },
    { day: 1, time: "10:00", name: "Pooja Nair", phone: "9765055556", serviceId: "consult", concern: "Fever since 2 days" },
    { day: 1, time: "19:00", name: "Mahesh Jadhav", phone: "9623066667", serviceId: "ecg" },
    { day: 2, time: "09:00", name: "Leela Fernandes", phone: "9881077778", serviceId: "certificate" },
  ],
  enquiries: [
    {
      minutesAgo: 25, name: "Nikhil Sathe", phone: "9876501235", lang: "en", intents: ["urgent"],
      summary: "URGENT: “My father has high fever 103 and is very weak”",
      alert: { type: "urgent" },
      chat: [
        ["p", "My father has high fever 103 and is very weak. Nikhil 9876501235"],
        ["b", "I'm really sorry 🙏 Please *call the clinic right away on +91 98230 67890*.\n\n🚩 I've flagged your message as *URGENT* for the doctor."],
      ],
    },
    {
      daysAgo: 0, at: "07:50", name: "Farah Shaikh", phone: "9921088889", lang: "en", intents: ["handoff"],
      summary: "Question for staff: “Is the typhoid vaccine in stock?”",
      alert: { type: "handoff" },
      chat: [
        ["p", "Is the typhoid vaccine in stock?"],
        ["b", "Good question! I'll *ask the doctor/staff and get back to you* here shortly."],
      ],
    },
    {
      daysAgo: 1, at: "22:15", name: "Rakesh Gupta", phone: "9970099990", lang: "hi", intents: ["fees", "booking"],
      summary: "Asked consultation fee at 10:15 PM (after hours) · Booked Doctor Consultation",
      booked: { day: 1, time: "18:00", name: "Rakesh Gupta", phone: "9970099990", serviceId: "consult", concern: "Khansi 1 hafte se" },
      chat: [
        ["p", "doctor ki fees kitni hai? kal shaam ko appointment milega?"],
        ["b", "Doctor consultation: ₹500. Kal shaam 6:00 PM free hai."],
        ["p", "haan book karo, Rakesh 9970099990"],
        ["b", "✅ *Appointment confirm ho gaya!*"],
      ],
    },
    {
      minutesAgo: 95, name: null, phone: null, lang: "en", intents: ["timings"],
      summary: "Asked if the clinic is open on Sunday",
      chat: [
        ["p", "Are you open on Sunday?"],
        ["b", "🕐 Yes — Sunday 10:00 AM – 1:00 PM (morning only)."],
      ],
    },
  ],
};

/** UTC ISO for a clinic-local date + HH:MM (IST is a fixed +05:30, no DST). */
function istIso(date: string, hhmm: string): string {
  return new Date(`${date}T${hhmm}:00+05:30`).toISOString();
}

function isAfterHours(clinic: ClinicConfig, iso: string): boolean {
  const n = localNow(new Date(iso));
  return !clinic.hours[n.weekday].some((s) => n.minutes >= toMinutes(s.start) && n.minutes < toMinutes(s.end));
}

export function buildSeed(clinic: ClinicConfig, at: Date = new Date()): SeedData {
  const now = localNow(at);
  const d0 = isOpenDay(clinic, now.date) ? now.date : nextOpenDay(clinic, now.date);
  const d1 = nextOpenDay(clinic, d0);
  const d2 = nextOpenDay(clinic, d1);
  const days = [d0, d1, d2];
  const spec = clinic.id === "general" ? GENERAL_SEED : DENTAL_SEED;
  const validTime = (date: string, t: string) => clinic.hours[weekdayOf(date)].some((s) => toMinutes(t) >= toMinutes(s.start) && toMinutes(t) + clinic.slotMinutes <= toMinutes(s.end));

  const appointments: Appointment[] = [];
  const enquiries: Enquiry[] = [];
  const alerts: Alert[] = [];
  let n = 1000 + Math.floor(Math.random() * 3000);
  // The first two sample appointments were "booked by staff" (phone/walk-in); the rest by the AI receptionist.
  const mkAppt = (a: SeedAppt, createdAt: string, enquiryId: string | null, aiBooked = true): Appointment | null => {
    const date = days[a.day];
    if (!validTime(date, a.time)) return null; // e.g. a Sunday-only short session in the general preset
    const service = clinic.services.find((s) => s.id === a.serviceId) ?? clinic.services[0];
    const past = date === now.date && toMinutes(a.time) + clinic.slotMinutes <= now.minutes;
    n += 7;
    return {
      id: randomUUID(), ref: `${clinic.refPrefix}-${n}`, clinicId: clinic.id, name: a.name, phone: a.phone, serviceId: service.id,
      service: service.name, concern: a.concern, date, time: a.time, status: past ? "done" : "booked",
      source: enquiryId || aiBooked ? "chat" : "staff", enquiryId, createdAt, updatedAt: createdAt,
    };
  };

  const baseCreated = new Date(at.getTime() - 2 * 86_400_000).toISOString();
  for (const [i, a] of spec.appts.entries()) {
    const appt = mkAppt(a, baseCreated, null, i >= 2);
    if (appt) appointments.push(appt);
  }

  for (const q of spec.enquiries) {
    let iso: string;
    if (q.minutesAgo !== undefined) iso = new Date(at.getTime() - q.minutesAgo * 60_000).toISOString();
    else {
      iso = istIso(addDays(now.date, -(q.daysAgo ?? 0)), q.at ?? "10:00");
      if (new Date(iso).getTime() > at.getTime()) iso = new Date(new Date(iso).getTime() - 86_400_000).toISOString();
    }
    const id = randomUUID();
    const transcript: ChatMessage[] = q.chat.map(([who, text], i) => ({ from: who === "p" ? "patient" : "bot", text, at: new Date(new Date(iso).getTime() + i * 40_000).toISOString() }));
    let booked = false;
    if (q.booked) {
      const appt = mkAppt(q.booked, iso, id);
      if (appt) {
        appointments.push(appt);
        booked = true;
      }
    }
    if (q.alert) {
      alerts.push({
        id: randomUUID(), clinicId: clinic.id, enquiryId: id, type: q.alert.type, text: q.chat[0][1], name: q.name, phone: q.phone,
        status: q.alert.status ?? "open", createdAt: iso,
      });
    }
    enquiries.push({
      id, clinicId: clinic.id, channel: "whatsapp", userId: q.phone ? `91${q.phone}` : `seed-${id.slice(0, 6)}`, name: q.name, phone: q.phone,
      lang: q.lang, intents: q.intents, summary: q.summary, urgent: q.alert?.type === "urgent", afterHours: isAfterHours(clinic, iso),
      handoff: q.alert?.type === "handoff", booked, messageCount: q.chat.filter(([w]) => w === "p").length,
      lastMessage: [...q.chat].reverse().find(([w]) => w === "p")?.[1] ?? "", transcript, createdAt: iso,
      updatedAt: transcript[transcript.length - 1].at,
    });
  }
  // Seeded slots must never collide with each other.
  const seen = new Set<string>();
  const unique = appointments.filter((a) => {
    const k = `${a.date} ${a.time}`;
    if (a.status === "booked" && seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { appointments: unique, enquiries, alerts };
}
