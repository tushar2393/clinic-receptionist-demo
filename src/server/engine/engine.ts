import { randomUUID } from "node:crypto";
import { getClinic, type ClinicConfig, type Service } from "../clinics.js";
import type { Alert, Appointment, Enquiry, Lang, Store } from "../storage/types.js";
import { nowIso } from "../storage/types.js";
import type { ConversationEngine, InboundMessage, OutboundMessage, RecordedMessage } from "./types.js";
import {
  FAQ_INTENTS, detectIntents, detectLang, extractDate, extractName, extractPeriod, extractPhone, extractService, extractTime,
  fmtPhone, hasAny, normalize, type Intent, type Period,
} from "./nlu.js";
import { allSlots, firstDayWithSlots, freeSlots, inPeriod, nearest, pickChips } from "./schedule.js";
import { addDays, dayName, diffDays, fmtDate, fmtTime, isOpenDay, isOpenNow, localNow, nextOpenDay, toMinutes, weekdayOf, type LocalNow } from "./time.js";
import { llmDecide, llmProvider, type LlmTurn } from "./llm.js";

// ---------------- Session state ----------------

interface SlotData {
  date?: string;
  period?: Period | null;
  time?: string;
}
interface BookData extends SlotData {
  serviceId?: string;
  concern?: string;
  name?: string;
  phone?: string;
}
type BookStep = "date" | "slot" | "service" | "name" | "phone" | "confirm";
type Flow =
  | { kind: "book"; step: BookStep; data: BookData; offered: string[]; tries: number }
  | { kind: "reschedule"; step: "phone" | "pick" | "date" | "slot" | "confirm"; data: SlotData & { phone?: string; apptId?: string }; candidates: string[]; offered: string[]; tries: number }
  | { kind: "cancel"; step: "phone" | "pick" | "confirm"; data: { phone?: string; apptId?: string }; candidates: string[]; tries: number }
  | { kind: "lookup"; tries: number }
  | { kind: "contact"; alertId: string; tries: number };

interface Session {
  key: string;
  clinicId: string;
  channel: string;
  userId: string;
  lang: Lang;
  enquiryId: string | null;
  name?: string;
  phone?: string;
  flow: Flow | null;
  events: string[];
  intents: string[];
  urgentAlertId?: string;
  lastActive: number;
  history: LlmTurn[];
}

interface Ctx {
  s: Session;
  clinic: ClinicConfig;
  now: LocalNow;
  text: string; // original
  t: string; // normalized
  intents: Intent[];
  lang: Lang;
}

const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_TRANSCRIPT = 80;

const INTENT_TAGS: Partial<Record<Intent, string>> = {
  emergency: "urgent", medical_advice: "medical question", cancel_appt: "cancel", reschedule: "reschedule", book: "booking",
  my_appointment: "booking status", timings: "timings", fees: "fees", location: "location", doctors: "doctors", services: "services",
  parking: "parking", payment: "payment", insurance: "insurance", languages: "languages", emergency_policy: "emergency policy",
  extra_faq: "faq", contact: "contact", human: "handoff",
};

const reply = (text: string, quickReplies?: string[]): OutboundMessage => (quickReplies?.length ? { text, quickReplies } : { text });

export class RuleEngine implements ConversationEngine {
  private sessions = new Map<string, Session>();

  constructor(private readonly store: Store) {}

  resetSessions(clinicId?: string) {
    for (const [k, s] of this.sessions) if (!clinicId || s.clinicId === clinicId) this.sessions.delete(k);
  }

  /** In-memory cache backed by the store, so a conversation survives restarts / redeploys. */
  private async session(clinicId: string, channel: string, userId: string): Promise<Session> {
    const key = `${clinicId}:${channel}:${userId}`;
    const nowMs = Date.now();
    for (const [k, s] of this.sessions) if (nowMs - s.lastActive > SESSION_TTL_MS) this.sessions.delete(k);
    let s = this.sessions.get(key);
    if (!s) {
      const saved = (await this.store.loadSession(clinicId, key).catch((err) => {
        console.error("Could not load session", err);
        return null;
      })) as Session | null;
      if (saved && typeof saved === "object" && saved.key === key && nowMs - Number(saved.lastActive) <= SESSION_TTL_MS) s = saved;
      else s = { key, clinicId, channel, userId, lang: "en", enquiryId: null, flow: null, events: [], intents: [], lastActive: nowMs, history: [] };
      this.sessions.set(key, s);
    }
    s.lastActive = nowMs;
    return s;
  }

  async conversationInfo(clinicId: string, channel: string, userId: string) {
    const s = await this.session(getClinic(clinicId).id, channel, userId);
    return { enquiryId: s.enquiryId, lang: s.lang };
  }

  private async persist(s: Session) {
    await this.store.saveSession(s.clinicId, s.key, s).catch((err) => console.error("Could not save session", err));
  }

  /**
   * Log a message into the patient's conversation WITHOUT producing a bot reply: a patient message that arrived
   * while a human has taken over, or a message clinic staff sent from the WhatsApp Business app (coexistence echo).
   */
  async record(msg: RecordedMessage): Promise<{ enquiryId: string }> {
    const clinic = getClinic(msg.clinicId);
    const s = await this.session(clinic.id, msg.channel, msg.userId);
    const at = msg.at ?? new Date();
    const iso = at.toISOString();
    if (msg.profileName && !s.name) s.name = msg.profileName;
    if (msg.phoneHint && !s.phone) s.phone = msg.phoneHint;
    let e: Enquiry | null = s.enquiryId ? await this.store.getEnquiry(clinic.id, s.enquiryId) : null;
    if (!e) {
      e = {
        id: s.enquiryId ?? randomUUID(), clinicId: clinic.id, channel: s.channel, userId: s.userId, name: s.name ?? null, phone: s.phone ?? null, lang: s.lang,
        intents: [], summary: "", urgent: false, afterHours: false, handoff: false, booked: false, messageCount: 0, lastMessage: "",
        transcript: [], createdAt: iso, updatedAt: iso,
      };
      s.enquiryId = e.id;
    }
    const text = String(msg.text ?? "").slice(0, 1000);
    e.transcript.push({ from: msg.from, text, at: iso });
    if (e.transcript.length > MAX_TRANSCRIPT) e.transcript.splice(0, e.transcript.length - MAX_TRANSCRIPT);
    if (msg.from === "patient") {
      e.messageCount += 1;
      e.lastMessage = text.slice(0, 200);
      s.history.push({ role: "user", content: text });
    } else if (msg.from === "bot") {
      s.history.push({ role: "assistant", content: text });
    } else {
      // Keep the bot aware of what staff told the patient, so it doesn't contradict them after resuming.
      s.history.push({ role: "assistant", content: `[Clinic staff replied personally] ${text}` });
      if (!s.intents.includes("staff replied")) s.intents.push("staff replied");
      e.intents = [...s.intents];
      if (!e.summary.includes("Staff replied")) e.summary = [e.summary, "Staff replied from phone"].filter(Boolean).join(" · ");
    }
    if (s.history.length > 16) s.history.splice(0, s.history.length - 16);
    e.name = s.name ?? e.name ?? null;
    e.phone = s.phone ?? e.phone ?? null;
    e.afterHours = e.afterHours || (msg.from === "patient" && !isOpenNow(clinic, localNow(at)));
    e.updatedAt = iso;
    await this.store.saveEnquiry(e);
    await this.persist(s);
    return { enquiryId: e.id };
  }

  async start(clinicId: string, channel: string, userId: string): Promise<OutboundMessage[]> {
    const clinic = getClinic(clinicId);
    const s = await this.session(clinic.id, channel, userId);
    const w = this.welcome(clinic, localNow(), s.lang);
    if (!s.history.length) s.history.push({ role: "assistant", content: w.text });
    await this.persist(s);
    return [w];
  }

  async handle(msg: InboundMessage): Promise<OutboundMessage[]> {
    const clinic = getClinic(msg.clinicId);
    const s = await this.session(clinic.id, msg.channel, msg.userId);
    if (msg.phoneHint && !s.phone) s.phone = msg.phoneHint; // WhatsApp: we already know the patient's number
    const text = String(msg.text ?? "").slice(0, 1000).trim();
    const at = msg.at ?? new Date();
    const now = localNow(at);
    if (!text) return [reply(this.L(s.lang, "Please type your message 🙂", "Please apna message type kijiye 🙂"))];

    const t = normalize(text);
    s.lang = detectLang(text, s.lang);
    const intents = detectIntents(t, clinic);
    if (msg.profileName && !s.name) s.name = msg.profileName;
    const ctx: Ctx = { s, clinic, now, text, t, intents, lang: s.lang };

    for (const i of intents) {
      const tag = INTENT_TAGS[i];
      if (tag && !s.intents.includes(tag)) s.intents.push(tag);
    }

    let out: OutboundMessage[];
    try {
      out = await this.route(ctx);
    } catch (err) {
      console.error("Engine error", err);
      out = [reply(this.L(s.lang,
        `Sorry, something went wrong on my side 🙏 Please try again, or call us on ${clinic.phone}.`,
        `Sorry, kuch gadbad ho gayi 🙏 Please dobara try kijiye, ya ${clinic.phone} par call kijiye.`))];
    }
    s.history.push({ role: "user", content: text }, { role: "assistant", content: out.map((o) => o.text).join("\n") });
    if (s.history.length > 16) s.history.splice(0, s.history.length - 16);
    await this.saveEnquiry(ctx, at, out);
    await this.persist(s);
    return out;
  }

  // ---------------- Routing ----------------

  private async route(c: Ctx): Promise<OutboundMessage[]> {
    const { s, intents, t } = c;

    // Safety first: urgent symptoms always win, whatever else is going on.
    if (intents.includes("emergency")) return this.emergency(c);

    if (s.flow) {
      const f = s.flow;
      const bareCancel = f.kind === "book" && /^(cancel|cancel it|cancel booking|cancel karo|cancel kar do)$/.test(t);
      if (intents.includes("stop") || bareCancel) {
        s.flow = null;
        return [reply(this.L(c.lang, "No problem, I've stopped that 👍 Anything else I can help with?", "Koi baat nahi, rok diya 👍 Aur kuch madad chahiye?"), this.menuChips(c))];
      }
      if (f.kind !== "cancel" && intents.includes("cancel_appt")) return this.startCancel(c);
      if (f.kind !== "reschedule" && intents.includes("reschedule") && f.kind !== "book") return this.startReschedule(c);
      if (f.kind === "book" && intents.includes("reschedule") && hasAny(t, ["appointment", "booking", "my"])) return this.startReschedule(c);
      const r = await this.continueFlow(c);
      if (r) return r;
    }

    const llm = llmProvider();
    if (llm) {
      const r = await this.routeWithLlm(c);
      if (r) return r;
    }
    return this.routeRules(c);
  }

  private async routeRules(c: Ctx): Promise<OutboundMessage[]> {
    const { intents, t, clinic, now } = c;
    if (intents.includes("cancel_appt")) return this.startCancel(c);
    if (intents.includes("reschedule")) return this.startReschedule(c);
    if (intents.includes("my_appointment")) return this.startLookup(c);

    const dateHit = extractDate(t, now);
    const period = extractPeriod(t);
    const timeHit = extractTime(t, period);
    const service = extractService(t, clinic);
    const faq = intents.filter((i) => FAQ_INTENTS.includes(i));
    const asksAvailability = intents.includes("book") || ((dateHit || timeHit) && !faq.length) || (intents.includes("any_slot") && hasAny(t, ["slot", "earliest", "appointment"]));

    if (intents.includes("medical_advice")) {
      const msg = this.medicalDisclaimer(c);
      if (asksAvailability) return [reply(msg), ...(await this.startBook(c))];
      return [reply(msg, [this.L(c.lang, "📅 Book consultation", "📅 Appointment book karo"), this.L(c.lang, "💰 Fees", "💰 Fees kitni hai")])];
    }

    if (asksAvailability && !(faq.includes("timings") && !intents.includes("book"))) {
      const pre: OutboundMessage[] = [];
      if (faq.length && !faq.every((f) => f === "timings")) pre.push(reply(this.answerFaq(c, faq.filter((f) => f !== "timings"))));
      return [...pre, ...(await this.startBook(c))];
    }

    if (faq.length) {
      this.event(c.s, `Asked about ${faq.map((f) => INTENT_TAGS[f]).join(", ")}${service && faq.includes("fees") ? ` (${service.name})` : ""}`);
      return [reply(this.answerFaq(c, faq), this.afterFaqChips(c, faq))];
    }

    if (intents.includes("human")) {
      return this.handoff(c, "Patient asked to talk to the clinic staff / requested a call back.", true);
    }

    const phone = extractPhone(c.text);
    if (phone && !service) {
      c.s.phone = phone.phone;
      return this.showAppointments(c, phone.phone, true);
    }

    if (service) {
      this.event(c.s, `Asked about ${service.name}`);
      return [reply(this.serviceInfo(c, service), [this.L(c.lang, `📅 Book ${this.shortService(service)}`, "📅 Appointment book karo"), this.L(c.lang, "💰 All fees", "💰 Sab fees"), this.L(c.lang, "👩‍⚕️ Doctors", "👩‍⚕️ Doctors")])];
    }

    if (intents.includes("greeting")) return [this.welcome(clinic, now, c.lang, c.s.history.length > 0)];
    if (intents.includes("thanks") || intents.includes("bye")) {
      return [reply(this.L(c.lang,
        `You're welcome! 😊 Take care. Message us anytime — ${clinic.shortName} is here 24×7 on WhatsApp.`,
        `Aapka swagat hai! 😊 Dhyan rakhiye. Kabhi bhi message kijiye — ${clinic.shortName} WhatsApp par 24×7 hai.`))];
    }
    if (intents.includes("yes") || intents.includes("no")) {
      return [reply(this.L(c.lang, "Sure! What would you like to do?", "Zaroor! Aap kya karna chahenge?"), this.menuChips(c))];
    }
    return this.handoff(c, c.text, false);
  }

  private async routeWithLlm(c: Ctx): Promise<OutboundMessage[] | null> {
    // Structured intents the rule engine is precise about stay deterministic.
    if (c.intents.some((i) => ["cancel_appt", "reschedule", "my_appointment", "book"].includes(i))) return null;
    if (extractDate(c.t, c.now) || extractPhone(c.text)) return null;
    const nowText = `${dayName(c.now.date)} ${c.now.date} ${fmtTime(`${String(Math.floor(c.now.minutes / 60)).padStart(2, "0")}:${String(c.now.minutes % 60).padStart(2, "0")}`)} IST, clinic ${isOpenNow(c.clinic, c.now) ? "open" : "closed"} now`;
    const d = await llmDecide(c.clinic, c.lang, nowText, c.s.history, c.text);
    if (!d) return null;
    const tag = d.intent.toLowerCase();
    if (tag && !c.s.intents.includes(tag)) c.s.intents.push(tag);
    switch (d.action) {
      case "book":
        return [reply(d.reply), ...(await this.startBook(c))];
      case "reschedule":
        return this.startReschedule(c);
      case "cancel":
        return this.startCancel(c);
      case "urgent":
        return this.emergency(c, d.reply);
      case "handoff":
        return this.handoff(c, c.text, false, d.reply);
      default:
        this.event(c.s, `Asked about ${tag || "a question"}`);
        return [reply(d.reply, this.menuChips(c))];
    }
  }

  private async continueFlow(c: Ctx): Promise<OutboundMessage[] | null> {
    const f = c.s.flow!;
    switch (f.kind) {
      case "book":
        return this.stepBook(c, f);
      case "reschedule":
        return this.stepReschedule(c, f);
      case "cancel":
        return this.stepCancel(c, f);
      case "lookup": {
        const p = extractPhone(c.text);
        if (p) {
          c.s.flow = null;
          c.s.phone = p.phone;
          return this.showAppointments(c, p.phone, false);
        }
        if (this.hasOtherIntent(c)) {
          c.s.flow = null;
          return null;
        }
        return [reply(this.askPhoneText(c, true))];
      }
      case "contact":
        return this.stepContact(c, f);
    }
  }

  private hasOtherIntent(c: Ctx): boolean {
    return c.intents.some((i) => !["yes", "no", "any_slot", "thanks", "stop"].includes(i));
  }

  // ---------------- Booking ----------------

  private async startBook(c: Ctx, seed: BookData = {}): Promise<OutboundMessage[]> {
    const f: Extract<Flow, { kind: "book" }> = { kind: "book", step: "date", data: { ...seed }, offered: [], tries: 0 };
    if (c.s.name) f.data.name = c.s.name;
    if (c.s.phone) f.data.phone = c.s.phone;
    c.s.flow = f;
    this.event(c.s, "Started booking");
    if (c.intents.includes("any_slot") && !extractDate(c.t, c.now)) {
      const appts = await this.store.listAppointments(c.clinic.id);
      const day = firstDayWithSlots(c.clinic, c.now.date, appts, c.now);
      if (day) {
        f.data.date = day;
        f.data.time = freeSlots(c.clinic, day, appts, c.now)[0];
      }
    }
    return this.stepBook(c, f, true);
  }

  /** Pulls date / period / time out of a message into slot data. Returns what was found. */
  private absorbSlot(c: Ctx, d: SlotData, pickingSlot: boolean, offered: string[]) {
    let rest = c.t;
    const phone = extractPhone(c.text);
    if (phone) rest = normalize(c.text.replace(phone.raw, " "));
    const dateHit = extractDate(rest, c.now);
    if (dateHit) rest = rest.replace(dateHit.matched, " ");
    const period = extractPeriod(rest);
    const timeHit = extractTime(rest, period ?? d.period ?? null, pickingSlot);
    let changed = false;
    if (dateHit && dateHit.date !== d.date) {
      d.date = dateHit.date;
      d.time = undefined;
      d.period = null;
      changed = true;
    }
    if (period && period !== d.period) {
      d.period = period;
      if (!timeHit) d.time = undefined;
      changed = true;
    }
    if (timeHit) {
      d.time = timeHit.time;
      changed = true;
    } else if (pickingSlot && c.intents.includes("any_slot") && offered.length) {
      d.time = offered[0];
      changed = true;
    }
    return { changed, dateHit, timeHit, period, phone };
  }

  /**
   * Shared date + slot resolution for booking and rescheduling.
   * Returns replies to send when we still need input, or null when date + time are settled and free.
   */
  private async resolveSlot(c: Ctx, d: SlotData, setStep: (s: "date" | "slot") => void, setOffered: (o: string[]) => void, excludeApptId?: string): Promise<OutboundMessage[] | null> {
    const { clinic, now, lang } = c;
    const notes: string[] = [];
    if (d.date && d.date < now.date) {
      notes.push(this.L(lang, "That date has already passed 🙂", "Woh date nikal chuki hai 🙂"));
      d.date = undefined;
    }
    if (d.date && diffDays(now.date, d.date) > 60) {
      notes.push(this.L(lang, "We take bookings up to 60 days ahead.", "Hum 60 din aage tak ki booking lete hain."));
      d.date = undefined;
    }
    if (d.date && !isOpenDay(clinic, d.date)) {
      notes.push(this.L(lang, `Sorry, the clinic is *closed on ${dayName(d.date)}* 🙏`, `Sorry, ${dayName(d.date)} ko clinic *band* rehta hai 🙏`));
      d.date = undefined;
      d.time = undefined;
    }
    if (!d.date) {
      setStep("date");
      const chips = await this.dateChips(c);
      const ask = this.L(lang, "Which day would you like to come? 📅", "Aap kis din aana chahenge? 📅");
      return [reply([...notes, ask].join("\n"), chips)];
    }

    const appts = (await this.store.listAppointments(clinic.id)).filter((a) => a.id !== excludeApptId);
    let slots = freeSlots(clinic, d.date, appts, now);
    if (!slots.length) {
      const reason = d.date === now.date
        ? this.L(lang, `No more slots left *today*.`, `*Aaj* ke saare slots bhar gaye hain.`)
        : this.L(lang, `${fmtDate(d.date, now)} is fully booked.`, `${fmtDate(d.date, now, "hi")} poora booked hai.`);
      const next = firstDayWithSlots(clinic, addDays(d.date, 1), appts, now);
      if (!next) return [reply(this.L(lang, `${reason} Please call us on ${clinic.phone}.`, `${reason} Please ${clinic.phone} par call kijiye.`))];
      notes.push(`${reason} ${this.L(lang, `The next available day is *${fmtDate(next, now)}*:`, `Agla available din *${fmtDate(next, now, "hi")}* hai:`)}`);
      d.date = next;
      d.time = undefined;
      slots = freeSlots(clinic, next, appts, now);
    }

    if (d.time) {
      if (slots.includes(d.time)) return null; // settled
      const wanted = d.time;
      const inHours = allSlots(clinic, d.date).length && clinic.hours[weekdayOf(d.date)].some((s) => toMinutes(wanted) >= toMinutes(s.start) && toMinutes(wanted) < toMinutes(s.end));
      const isSlotStart = allSlots(clinic, d.date).includes(wanted);
      if (!inHours) {
        notes.push(this.L(lang,
          `${fmtTime(wanted)} is outside clinic hours. On ${dayName(d.date)} we're open ${this.dayHours(clinic, d.date)}.`,
          `${fmtTime(wanted)} clinic timing ke bahar hai. ${dayName(d.date)} ko timing: ${this.dayHours(clinic, d.date)}.`));
      } else if (!isSlotStart) {
        notes.push(this.L(lang, `We book in ${clinic.slotMinutes}-minute slots.`, `Hum ${clinic.slotMinutes} minute ke slots mein booking karte hain.`));
      } else if (d.date === now.date && toMinutes(wanted) < now.minutes + 30) {
        notes.push(this.L(lang, `${fmtTime(wanted)} today is too soon / already passed.`, `Aaj ${fmtTime(wanted)} ka time nikal gaya hai.`));
      } else {
        notes.push(this.L(lang, `Sorry, *${fmtDate(d.date, now)} · ${fmtTime(wanted)}* is already booked 😕`, `Sorry, ${fmtDate(d.date, now, "hi")} *${fmtTime(wanted)}* ka slot already booked hai 😕`));
      }
      const near = nearest(slots, wanted, 4);
      d.time = undefined;
      setStep("slot");
      setOffered(near);
      return [reply(`${notes.join("\n")}\n${this.L(lang, "Closest free slots:", "Sabse paas ke free slots:")}\n${this.slotLines(near)}\n\n${this.L(lang, "Which one works for you?", "Kaunsa time theek rahega?")}`, near.map(fmtTime))];
    }

    // No time yet: offer slots, filtered by period when given.
    let shown = slots.filter((x) => inPeriod(x, d.period ?? null));
    if (d.period && !shown.length) {
      notes.push(this.L(lang, `No ${d.period} slots free for ${fmtDate(d.date, now)}.`, `${fmtDate(d.date, now, "hi")} ${this.periodHi(d.period)} koi slot free nahi hai.`));
      shown = slots;
    }
    const chips = d.period ? shown.slice(0, 6) : pickChips(shown, 6);
    setStep("slot");
    setOffered(chips);
    const head = this.L(lang,
      `Great! Free slots on *${fmtDate(d.date, now)}*${d.period ? ` (${d.period})` : ""}:`,
      `Haan ji! *${fmtDate(d.date, now, "hi")}*${d.period ? ` ${this.periodHi(d.period)}` : ""} ye slots khali hain:`);
    const tail = this.L(lang, "Tap a time, or type another (e.g. _6:30 pm_).", "Time chuniye, ya type kijiye (jaise _6:30 pm_).");
    return [reply([...notes, head, this.groupedSlots(shown), "", tail].join("\n"), chips.map(fmtTime))];
  }

  private async stepBook(c: Ctx, f: Extract<Flow, { kind: "book" }>, fresh = false): Promise<OutboundMessage[]> {
    const { clinic, lang, s } = c;
    const d = f.data;
    const before = JSON.stringify(d);
    const prevStep = f.step;

    // --- absorb whatever the patient told us ---
    const slot = this.absorbSlot(c, d, f.step === "slot", f.offered);
    const svc = extractService(c.t, clinic);
    if (svc && (!d.serviceId || f.step === "service" || f.step === "confirm" || fresh)) {
      d.serviceId = svc.id;
      if (!d.concern && c.text.length > svc.name.length + 6) d.concern = c.text.slice(0, 200);
    }
    if (slot.phone) d.phone = slot.phone.phone;
    const name = extractName(c.text, f.step === "name" && !this.hasFaq(c));
    if (name && (f.step === "name" || !d.name || /\b(name|naam)\b/.test(c.t))) d.name = name;
    if (f.step === "service" && !d.serviceId && !this.hasFaq(c) && !slot.changed && !slot.phone && !name && c.t.length >= 3 && !c.intents.includes("yes") && !c.intents.includes("no")) {
      d.serviceId = clinic.defaultServiceId;
      d.concern = c.text.slice(0, 200);
    }
    let changed = JSON.stringify(d) !== before;

    // --- confirm step: yes / no / change ---
    if (f.step === "confirm" && !changed) {
      if (c.intents.includes("yes")) return this.finalizeBooking(c, f);
      if (hasAny(c.t, ["change date", "different day", "another day", "date change", "din badlo"])) {
        d.date = undefined;
        d.time = undefined;
        changed = true;
      } else if (c.intents.includes("no") || hasAny(c.t, ["change time", "different time", "another time", "time change", "change"])) {
        d.time = undefined;
        changed = true;
      } else if (hasAny(c.t, ["change name", "wrong name"])) {
        d.name = undefined;
        changed = true;
      } else if (hasAny(c.t, ["change number", "wrong number", "change phone"])) {
        d.phone = undefined;
        changed = true;
      }
    }

    // --- nothing useful for this step: answer side-questions, then re-prompt ---
    const pre: OutboundMessage[] = [];
    // Side questions ("fees kitni hai?") get answered even mid-booking, then we carry on.
    const sideFaq = this.hasFaq(c) && !fresh && !(f.step === "confirm" && c.intents.includes("yes"));
    if (sideFaq) pre.push(reply(this.answerFaq(c, c.intents.filter((i) => FAQ_INTENTS.includes(i)))));
    if (c.intents.includes("medical_advice") && !fresh) pre.push(reply(this.medicalDisclaimer(c)));
    if (!changed && !fresh) {
      if (pre.length) {
        // answered above; just re-prompt below
      } else if (f.step === "phone" && /\d{4,}/.test(c.t)) {
        return [reply(this.L(lang, "Hmm, that doesn't look like a valid 10-digit mobile number. Please re-check 🙏", "Ye 10-digit mobile number sahi nahi lag raha. Please check kijiye 🙏"))];
      } else if (f.step === "name") {
        return [reply(this.L(lang, "Please tell me the patient's name (e.g. _Rahul Patil_).", "Patient ka naam bataiye (jaise _Rahul Patil_)."))];
      } else {
        f.tries++;
        if (f.tries >= 3 && f.step !== "confirm") {
          s.flow = null;
          return this.handoff(c, `Booking help needed — patient said: "${c.text}"`, false);
        }
        if (c.intents.includes("greeting") || c.intents.includes("thanks")) {
          // fall through to re-prompt
        } else if (f.step !== "confirm") {
          pre.push(reply(this.L(lang, "Sorry, I didn't quite get that 🙂", "Sorry, samajh nahi aaya 🙂")));
        }
      }
    } else {
      f.tries = 0;
    }

    // --- decide next missing piece ---
    const slotReplies = await this.resolveSlot(c, d, (st) => (f.step = st), (o) => (f.offered = o));
    if (slotReplies) return [...pre, ...slotReplies];
    const slotLine = `📅 *${fmtDate(d.date!, c.now, lang)}*, 🕐 *${fmtTime(d.time!)}*`;
    const justPickedSlot = prevStep === "slot" || prevStep === "date" || fresh;

    if (!d.serviceId) {
      f.step = "service";
      const chips = clinic.services.slice(0, 6).map((x) => this.shortService(x));
      return [...pre, reply(`${justPickedSlot ? this.L(lang, `Noted: ${slotLine} ✅\n`, `Note kar liya: ${slotLine} ✅\n`) : ""}${this.L(lang, "What is the visit for? (treatment or problem)", "Visit kis liye hai? (treatment ya problem bataiye)")}`, chips)];
    }
    if (!d.name) {
      f.step = "name";
      return [...pre, reply(this.L(lang, "May I have the *patient's name*?", "Patient ka *naam* kya hai?"))];
    }
    if (!d.phone) {
      f.step = "phone";
      return [...pre, reply(this.L(lang,
        `Thanks ${d.name.split(" ")[0]}! Your *10-digit mobile number* please (for the confirmation & reminder).`,
        `Shukriya ${d.name.split(" ")[0]} ji! Apna *10-digit mobile number* bataiye (confirmation aur reminder ke liye).`))];
    }
    f.step = "confirm";
    const service = this.service(clinic, d.serviceId);
    const summary = this.L(lang,
      `Please confirm your appointment:\n\n${clinic.avatarEmoji} *${service.name}*\n💰 ${service.price}\n${slotLine}\n👤 ${d.name}\n📱 ${fmtPhone(d.phone)}\n\nShall I book it?`,
      `Please confirm kijiye:\n\n${clinic.avatarEmoji} *${service.nameHi ?? service.name}*\n💰 ${service.price}\n${slotLine}\n👤 ${d.name}\n📱 ${fmtPhone(d.phone)}\n\nBook kar doon?`);
    return [...pre, reply(summary, [this.L(lang, "✅ Yes, confirm", "✅ Haan, confirm"), this.L(lang, "Change time", "Time change"), this.L(lang, "Change date", "Change date")])];
  }

  private async finalizeBooking(c: Ctx, f: Extract<Flow, { kind: "book" }>): Promise<OutboundMessage[]> {
    const { clinic, s, lang } = c;
    const d = f.data;
    const service = this.service(clinic, d.serviceId!);
    const appt: Appointment = {
      id: randomUUID(),
      ref: await this.newRef(clinic),
      clinicId: clinic.id,
      name: d.name!,
      phone: d.phone!,
      serviceId: service.id,
      service: service.name,
      concern: d.concern,
      date: d.date!,
      time: d.time!,
      status: "booked",
      source: s.channel === "whatsapp" ? "whatsapp" : "chat",
      enquiryId: s.enquiryId,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    const res = await this.store.createAppointment(appt);
    if (!res.ok) {
      d.time = undefined;
      const r = await this.resolveSlot(c, d, (st) => (f.step = st), (o) => (f.offered = o));
      return [reply(this.L(lang, "Oops — that slot was just taken by someone else 😕", "Oops — ye slot abhi kisi aur ne le liya 😕")), ...(r ?? [])];
    }
    s.flow = null;
    s.name = d.name;
    s.phone = d.phone;
    this.event(s, `Booked ${service.name} — ${fmtDate(appt.date, c.now)}, ${fmtTime(appt.time)}`, "Started booking");
    if (s.urgentAlertId) await this.store.updateAlert(clinic.id, s.urgentAlertId, { name: s.name, phone: s.phone });
    const text = this.L(lang,
      `✅ *Appointment confirmed!*\n\n${clinic.avatarEmoji} ${service.name}\n📅 ${fmtDate(appt.date, c.now)} at *${fmtTime(appt.time)}*\n👤 ${appt.name} · 📱 ${fmtPhone(appt.phone)}\n🔖 Booking ref: *${appt.ref}*\n\n📍 ${clinic.address}\n\nPlease arrive 10 minutes early. We'll send a reminder before your visit. To reschedule or cancel, just message here anytime 🙏`,
      `✅ *Appointment confirm ho gaya!*\n\n${clinic.avatarEmoji} ${service.nameHi ?? service.name}\n📅 ${fmtDate(appt.date, c.now, "hi")} *${fmtTime(appt.time)}* baje\n👤 ${appt.name} · 📱 ${fmtPhone(appt.phone)}\n🔖 Booking ref: *${appt.ref}*\n\n📍 ${clinic.address}\n\nPlease 10 minute pehle aa jaiye. Visit se pehle reminder bhejenge. Reschedule ya cancel ke liye yahin message kijiye 🙏`);
    return [reply(text, [this.L(lang, "📍 Directions", "📍 Location"), this.L(lang, "🅿️ Parking", "🅿️ Parking"), this.L(lang, "🔁 Reschedule", "🔁 Reschedule")])];
  }

  private async newRef(clinic: ClinicConfig): Promise<string> {
    const existing = new Set((await this.store.listAppointments(clinic.id)).map((a) => a.ref));
    for (;;) {
      const ref = `${clinic.refPrefix}-${Math.floor(1000 + Math.random() * 9000)}`;
      if (!existing.has(ref)) return ref;
    }
  }

  // ---------------- Reschedule / cancel / lookup ----------------

  private async upcomingFor(c: Ctx, phone: string): Promise<Appointment[]> {
    return (await this.store.listAppointments(c.clinic.id))
      .filter((a) => a.phone === phone && a.status === "booked" && a.date >= c.now.date)
      .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  }

  private apptLine(c: Ctx, a: Appointment): string {
    return `${a.service} — *${fmtDate(a.date, c.now, c.lang)}, ${fmtTime(a.time)}* (${a.ref})`;
  }

  private askPhoneText(c: Ctx, again = false) {
    return again
      ? this.L(c.lang, "Please share the *10-digit mobile number* used for the booking.", "Booking wala *10-digit mobile number* bataiye.")
      : this.L(c.lang, "Sure! Please share the *mobile number* the appointment was booked with.", "Zaroor! Jis *mobile number* se booking ki thi, woh bataiye.");
  }

  private async startReschedule(c: Ctx): Promise<OutboundMessage[]> {
    const f: Extract<Flow, { kind: "reschedule" }> = { kind: "reschedule", step: "phone", data: {}, candidates: [], offered: [], tries: 0 };
    c.s.flow = f;
    this.absorbSlot(c, f.data, false, []);
    const p = extractPhone(c.text)?.phone ?? c.s.phone;
    if (!p) return [reply(this.askPhoneText(c))];
    f.data.phone = p;
    return this.rescheduleFound(c, f, p);
  }

  private async rescheduleFound(c: Ctx, f: Extract<Flow, { kind: "reschedule" }>, phone: string): Promise<OutboundMessage[]> {
    const list = await this.upcomingFor(c, phone);
    if (!list.length) {
      c.s.flow = null;
      return [reply(this.L(c.lang,
        `I couldn't find an upcoming appointment for 📱 ${fmtPhone(phone)}. Would you like to book a new one?`,
        `📱 ${fmtPhone(phone)} par koi upcoming appointment nahi mila. Naya appointment book karein?`), [this.L(c.lang, "📅 Book appointment", "📅 Appointment book karo")])];
    }
    c.s.phone = phone;
    if (list.length > 1) {
      f.step = "pick";
      f.candidates = list.map((a) => a.id);
      return [reply(`${this.L(c.lang, "I found these appointments:", "Ye appointments mile:")}\n${list.map((a, i) => `${i + 1}. ${this.apptLine(c, a)}`).join("\n")}\n\n${this.L(c.lang, "Which one should I change? (reply 1, 2…)", "Kaunsa change karna hai? (1, 2… likhiye)")}`, list.map((_, i) => String(i + 1)))];
    }
    f.data.apptId = list[0].id;
    if (!c.s.name) c.s.name = list[0].name;
    const head = this.L(c.lang, `Found it: ${this.apptLine(c, list[0])}`, `Mil gaya: ${this.apptLine(c, list[0])}`);
    const r = await this.resolveSlot(c, f.data, (st) => (f.step = st), (o) => (f.offered = o), list[0].id);
    if (r) return [reply(head), ...r];
    return this.rescheduleConfirm(c, f);
  }

  private async stepReschedule(c: Ctx, f: Extract<Flow, { kind: "reschedule" }>): Promise<OutboundMessage[] | null> {
    if (f.step === "phone") {
      const p = extractPhone(c.text);
      if (!p) {
        if (this.hasOtherIntent(c) && !/\d{4,}/.test(c.t)) {
          c.s.flow = null;
          return null;
        }
        return [reply(this.askPhoneText(c, true))];
      }
      f.data.phone = p.phone;
      return this.rescheduleFound(c, f, p.phone);
    }
    if (f.step === "pick") {
      const appt = await this.pickCandidate(c, f.candidates);
      if (!appt) return [reply(this.L(c.lang, "Please reply with the number (1, 2…) of the appointment.", "Appointment ka number (1, 2…) likhiye."), f.candidates.map((_, i) => String(i + 1)))];
      f.data.apptId = appt.id;
      const r = await this.resolveSlot(c, f.data, (st) => (f.step = st), (o) => (f.offered = o), appt.id);
      return r ?? this.rescheduleConfirm(c, f);
    }
    if (f.step === "confirm") {
      const changed = this.absorbSlot(c, f.data, false, []).changed;
      if (!changed && c.intents.includes("yes")) return this.finalizeReschedule(c, f);
      if (!changed && (c.intents.includes("no") || hasAny(c.t, ["change", "different"]))) f.data.time = undefined;
      const r = await this.resolveSlot(c, f.data, (st) => (f.step = st), (o) => (f.offered = o), f.data.apptId);
      return r ?? this.rescheduleConfirm(c, f);
    }
    // date / slot
    const got = this.absorbSlot(c, f.data, f.step === "slot", f.offered);
    const pre: OutboundMessage[] = [];
    if (!got.changed && this.hasFaq(c)) pre.push(reply(this.answerFaq(c, c.intents.filter((i) => FAQ_INTENTS.includes(i)))));
    else if (!got.changed) pre.push(reply(this.L(c.lang, "Please pick a day / time for the new appointment 🙂", "Naye appointment ke liye din / time chuniye 🙂")));
    const r = await this.resolveSlot(c, f.data, (st) => (f.step = st), (o) => (f.offered = o), f.data.apptId);
    return [...pre, ...(r ?? (await this.rescheduleConfirm(c, f)))];
  }

  private async rescheduleConfirm(c: Ctx, f: Extract<Flow, { kind: "reschedule" }>): Promise<OutboundMessage[]> {
    f.step = "confirm";
    const appt = (await this.store.listAppointments(c.clinic.id)).find((a) => a.id === f.data.apptId)!;
    return [reply(this.L(c.lang,
      `Move your ${appt.service} appointment\nfrom ~${fmtDate(appt.date, c.now)}, ${fmtTime(appt.time)}~\nto *${fmtDate(f.data.date!, c.now)}, ${fmtTime(f.data.time!)}*?`,
      `${appt.service} appointment\n~${fmtDate(appt.date, c.now, "hi")}, ${fmtTime(appt.time)}~ se\n*${fmtDate(f.data.date!, c.now, "hi")}, ${fmtTime(f.data.time!)}* par shift kar doon?`),
      [this.L(c.lang, "✅ Yes, move it", "✅ Haan, shift karo"), this.L(c.lang, "Change time", "Time change")])];
  }

  private async finalizeReschedule(c: Ctx, f: Extract<Flow, { kind: "reschedule" }>): Promise<OutboundMessage[]> {
    const appts = await this.store.listAppointments(c.clinic.id);
    const old = appts.find((a) => a.id === f.data.apptId)!;
    const res = await this.store.updateAppointment(c.clinic.id, old.id, { date: f.data.date, time: f.data.time, rescheduledFrom: `${old.date} ${old.time}` });
    if (!res.ok) {
      f.data.time = undefined;
      const r = await this.resolveSlot(c, f.data, (st) => (f.step = st), (o) => (f.offered = o), old.id);
      return [reply(this.L(c.lang, "Oops — that slot was just taken 😕", "Oops — ye slot abhi book ho gaya 😕")), ...(r ?? [])];
    }
    c.s.flow = null;
    const a = res.appointment;
    this.event(c.s, `Rescheduled ${a.ref} to ${fmtDate(a.date, c.now)}, ${fmtTime(a.time)}`);
    return [reply(this.L(c.lang,
      `✅ *Done! Your appointment is rescheduled.*\n\n${c.clinic.avatarEmoji} ${a.service}\n📅 ${fmtDate(a.date, c.now)} at *${fmtTime(a.time)}*\n🔖 Ref: *${a.ref}*\n\nSee you then 🙏`,
      `✅ *Ho gaya! Appointment reschedule ho gaya.*\n\n${c.clinic.avatarEmoji} ${a.service}\n📅 ${fmtDate(a.date, c.now, "hi")} *${fmtTime(a.time)}* baje\n🔖 Ref: *${a.ref}*\n\nMilte hain 🙏`), [this.L(c.lang, "📍 Directions", "📍 Location")])];
  }

  private async pickCandidate(c: Ctx, ids: string[]): Promise<Appointment | null> {
    const m = c.t.match(/\b(\d)\b/);
    const appts = await this.store.listAppointments(c.clinic.id);
    if (m) {
      const id = ids[Number(m[1]) - 1];
      if (id) return appts.find((a) => a.id === id) ?? null;
    }
    const ref = c.t.match(/\b([a-z]{3}-\d{4})\b/);
    if (ref) return appts.find((a) => ids.includes(a.id) && a.ref.toLowerCase() === ref[1]) ?? null;
    return null;
  }

  private async startCancel(c: Ctx): Promise<OutboundMessage[]> {
    const f: Extract<Flow, { kind: "cancel" }> = { kind: "cancel", step: "phone", data: {}, candidates: [], tries: 0 };
    c.s.flow = f;
    const p = extractPhone(c.text)?.phone ?? c.s.phone;
    if (!p) return [reply(this.askPhoneText(c))];
    return this.cancelFound(c, f, p);
  }

  private async cancelFound(c: Ctx, f: Extract<Flow, { kind: "cancel" }>, phone: string): Promise<OutboundMessage[]> {
    f.data.phone = phone;
    const list = await this.upcomingFor(c, phone);
    if (!list.length) {
      c.s.flow = null;
      return [reply(this.L(c.lang, `I couldn't find an upcoming appointment for 📱 ${fmtPhone(phone)}.`, `📱 ${fmtPhone(phone)} par koi upcoming appointment nahi mila.`), this.menuChips(c))];
    }
    c.s.phone = phone;
    if (list.length > 1) {
      f.step = "pick";
      f.candidates = list.map((a) => a.id);
      return [reply(`${this.L(c.lang, "I found these appointments:", "Ye appointments mile:")}\n${list.map((a, i) => `${i + 1}. ${this.apptLine(c, a)}`).join("\n")}\n\n${this.L(c.lang, "Which one should I cancel? (reply 1, 2…)", "Kaunsa cancel karna hai? (1, 2… likhiye)")}`, list.map((_, i) => String(i + 1)))];
    }
    f.data.apptId = list[0].id;
    return this.cancelConfirm(c, f, list[0]);
  }

  private cancelConfirm(c: Ctx, f: Extract<Flow, { kind: "cancel" }>, a: Appointment): OutboundMessage[] {
    f.step = "confirm";
    return [reply(this.L(c.lang, `Cancel this appointment?\n${this.apptLine(c, a)}`, `Ye appointment cancel karein?\n${this.apptLine(c, a)}`),
      [this.L(c.lang, "Yes, cancel it", "Haan, cancel karo"), this.L(c.lang, "No, keep it", "Nahi, rehne do"), this.L(c.lang, "🔁 Reschedule instead", "🔁 Reschedule karo")])];
  }

  private async stepCancel(c: Ctx, f: Extract<Flow, { kind: "cancel" }>): Promise<OutboundMessage[] | null> {
    if (f.step === "phone") {
      const p = extractPhone(c.text);
      if (!p) {
        if (this.hasOtherIntent(c) && !/\d{4,}/.test(c.t)) {
          c.s.flow = null;
          return null;
        }
        return [reply(this.askPhoneText(c, true))];
      }
      return this.cancelFound(c, f, p.phone);
    }
    if (f.step === "pick") {
      const a = await this.pickCandidate(c, f.candidates);
      if (!a) return [reply(this.L(c.lang, "Please reply with the number (1, 2…).", "Number (1, 2…) likhiye."), f.candidates.map((_, i) => String(i + 1)))];
      f.data.apptId = a.id;
      return this.cancelConfirm(c, f, a);
    }
    // confirm
    if (c.intents.includes("reschedule")) {
      const phone = f.data.phone!;
      const rf: Extract<Flow, { kind: "reschedule" }> = { kind: "reschedule", step: "date", data: { phone, apptId: f.data.apptId }, candidates: [], offered: [], tries: 0 };
      c.s.flow = rf;
      const r = await this.resolveSlot(c, rf.data, (st) => (rf.step = st), (o) => (rf.offered = o), f.data.apptId);
      return r ?? this.rescheduleConfirm(c, rf);
    }
    if (c.intents.includes("no") || c.intents.includes("stop") || hasAny(c.t, ["keep", "rehne do"])) {
      c.s.flow = null;
      return [reply(this.L(c.lang, "Okay, your appointment stays as it is 👍", "Theek hai, appointment waise hi rahega 👍"))];
    }
    if (c.intents.includes("yes") || /^cancel/.test(c.t)) {
      const res = await this.store.updateAppointment(c.clinic.id, f.data.apptId!, { status: "cancelled" });
      c.s.flow = null;
      if (!res.ok) return [reply(this.L(c.lang, "Hmm, I couldn't find that appointment any more.", "Woh appointment ab nahi mila."))];
      const a = res.appointment;
      this.event(c.s, `Cancelled ${a.ref} (${fmtDate(a.date, c.now)}, ${fmtTime(a.time)})`);
      return [reply(this.L(c.lang,
        `❌ Your appointment on ${fmtDate(a.date, c.now)} at ${fmtTime(a.time)} (${a.ref}) is *cancelled*. Hope to see you soon — you can book again anytime here.`,
        `❌ ${fmtDate(a.date, c.now, "hi")} ${fmtTime(a.time)} ka appointment (${a.ref}) *cancel* ho gaya. Jab chahe yahin dobara book kar sakte hain.`), [this.L(c.lang, "📅 Book new appointment", "📅 Naya appointment")])];
    }
    return [reply(this.L(c.lang, "Should I cancel it? (yes / no)", "Cancel kar doon? (haan / nahi)"), [this.L(c.lang, "Yes, cancel it", "Haan, cancel karo"), this.L(c.lang, "No, keep it", "Nahi, rehne do")])];
  }

  private async startLookup(c: Ctx): Promise<OutboundMessage[]> {
    const p = extractPhone(c.text)?.phone ?? c.s.phone;
    if (p) return this.showAppointments(c, p, false);
    c.s.flow = { kind: "lookup", tries: 0 };
    return [reply(this.askPhoneText(c))];
  }

  private async showAppointments(c: Ctx, phone: string, offerBooking: boolean): Promise<OutboundMessage[]> {
    const list = await this.upcomingFor(c, phone);
    if (!list.length) {
      return [reply(this.L(c.lang,
        `Thanks! I don't see any upcoming appointment for 📱 ${fmtPhone(phone)}.${offerBooking ? " Would you like to book one?" : ""}`,
        `Shukriya! 📱 ${fmtPhone(phone)} par koi upcoming appointment nahi hai.${offerBooking ? " Book karein?" : ""}`), [this.L(c.lang, "📅 Book appointment", "📅 Appointment book karo"), this.L(c.lang, "💰 Fees", "💰 Fees")])];
    }
    return [reply(`${this.L(c.lang, "Your upcoming appointment(s):", "Aapke upcoming appointment:")}\n${list.map((a) => `• ${this.apptLine(c, a)}`).join("\n")}`, [this.L(c.lang, "🔁 Reschedule", "🔁 Reschedule"), this.L(c.lang, "Cancel appointment", "Appointment cancel karna hai")])];
  }

  // ---------------- Urgent / handoff ----------------

  private async emergency(c: Ctx, llmReply?: string): Promise<OutboundMessage[]> {
    const { clinic, s, lang, now } = c;
    const phone = extractPhone(c.text)?.phone;
    if (phone) s.phone = phone;
    const name = extractName(c.text, false);
    if (name) s.name = name;
    if (s.urgentAlertId) {
      const existing = (await this.store.listAlerts(clinic.id)).find((a) => a.id === s.urgentAlertId);
      await this.store.updateAlert(clinic.id, s.urgentAlertId, { text: existing && !existing.text.includes(c.text) ? `${existing.text} | ${c.text}` : c.text, phone: s.phone ?? null, name: s.name ?? null, status: "open" });
    } else {
      const alert: Alert = { id: randomUUID(), clinicId: clinic.id, enquiryId: s.enquiryId, type: "urgent", text: c.text.slice(0, 500), name: s.name ?? null, phone: s.phone ?? null, status: "open", createdAt: nowIso() };
      await this.store.createAlert(alert);
      s.urgentAlertId = alert.id;
    }
    this.event(s, `URGENT: “${c.text.slice(0, 80)}”`);

    const appts = await this.store.listAppointments(clinic.id);
    const day = firstDayWithSlots(clinic, now.date, appts, now);
    const earliest = day ? `${fmtDate(day, now, lang)}, ${fmtTime(freeSlots(clinic, day, appts, now)[0])}` : null;
    const body = llmReply ?? this.L(lang,
      `I'm really sorry you're going through this 🙏\n\n📞 Please *call the clinic right away on ${clinic.phone}* — the doctor will try to see you the same day.\n🚑 If it's life-threatening (breathing difficulty, heavy bleeding that won't stop, unconsciousness), call *108* or go to the nearest hospital emergency.`,
      `Bahut afsos hai ki aapko takleef ho rahi hai 🙏\n\n📞 Please *turant ${clinic.phone} par call kijiye* — doctor aaj hi dekhne ki koshish karenge.\n🚑 Saans ki dikkat, khoon na ruke, ya behoshi ho to turant *108* call kijiye ya nazdeeki hospital emergency jaayiye.`);
    const flagged = this.L(lang,
      "🚩 I've flagged your message as *URGENT* for the doctor.\n_I can't give medical advice over chat — the doctor will guide you._",
      "🚩 Maine aapka message doctor ke liye *URGENT* mark kar diya hai.\n_Chat par medical advice nahi de sakte — doctor guide karenge._");
    const earliestTxt = earliest ? this.L(lang, `\n\nEarliest available slot: *${earliest}*.`, `\n\nSabse jaldi slot: *${earliest}*.`) : "";
    const out: OutboundMessage[] = [reply(`${body}\n\n${flagged}${earliestTxt}`, [this.L(lang, "📅 Book earliest slot", "📅 Earliest slot book karo"), this.L(lang, "📞 Call me back", "📞 Mujhe call karo")])];
    if (s.flow?.kind === "book") {
      out.push(reply(this.L(lang, "(Your booking is still open — reply to continue.)", "(Aapki booking abhi chalu hai — continue karne ke liye reply kijiye.)")));
    } else if (!s.phone) {
      s.flow = { kind: "contact", alertId: s.urgentAlertId!, tries: 0 };
      out.push(reply(this.L(lang, "Please share your *name and mobile number* so the doctor can call you back.", "Apna *naam aur mobile number* bhejiye taaki doctor aapko call kar sakein.")));
    }
    return out;
  }

  private async handoff(c: Ctx, question: string, explicit: boolean, llmReply?: string): Promise<OutboundMessage[]> {
    const { clinic, s, lang } = c;
    const alert: Alert = { id: randomUUID(), clinicId: clinic.id, enquiryId: s.enquiryId, type: "handoff", text: question.slice(0, 500), name: s.name ?? null, phone: s.phone ?? null, status: "open", createdAt: nowIso() };
    await this.store.createAlert(alert);
    this.event(s, explicit ? "Asked to talk to staff" : `Question for staff: “${question.slice(0, 80)}”`);
    if (!s.intents.includes("handoff")) s.intents.push("handoff");
    const base = llmReply ?? (explicit
      ? this.L(lang, "Sure 🙏 I've asked our staff to get in touch with you personally.", "Zaroor 🙏 Maine staff ko bol diya hai, woh aapse personally baat karenge.")
      : this.L(lang,
        "Good question! I don't want to give you wrong information 🙂 I'll *ask the doctor/staff and get back to you* here shortly.",
        "Accha sawaal hai! Galat jaankari nahi dena chahte 🙂 Main *doctor/staff se poochh kar aapko yahin batati hoon*."));
    if (!s.phone) {
      s.flow = { kind: "contact", alertId: alert.id, tries: 0 };
      return [reply(`${base}\n\n${this.L(lang, "Could you share your *name and mobile number* so they can reach you?", "Apna *naam aur mobile number* bhej dijiye taaki woh aapse sampark kar sakein?")}`)];
    }
    return [reply(`${base}\n\n${this.L(lang, `They'll reach you on 📱 ${fmtPhone(s.phone)}. Meanwhile, anything else?`, `Woh aapko 📱 ${fmtPhone(s.phone)} par contact karenge. Tab tak aur kuch?`)}`, this.menuChips(c))];
  }

  private async stepContact(c: Ctx, f: Extract<Flow, { kind: "contact" }>): Promise<OutboundMessage[] | null> {
    const p = extractPhone(c.text);
    const name = extractName(c.text, Boolean(p));
    if (p) {
      c.s.phone = p.phone;
      if (name) c.s.name = name;
      await this.store.updateAlert(c.clinic.id, f.alertId, { phone: p.phone, name: c.s.name ?? null });
      c.s.flow = null;
      const first = c.s.name ? ` ${c.s.name.split(" ")[0]}` : "";
      return [reply(this.L(c.lang,
        `Thank you${first}! 🙏 The clinic team will reach you on 📱 ${fmtPhone(p.phone)} shortly.`,
        `Shukriya${first} ji! 🙏 Clinic team aapko 📱 ${fmtPhone(p.phone)} par jaldi contact karegi.`), this.menuChips(c))];
    }
    if (c.intents.includes("human") && f.tries < 2) {
      f.tries++;
      return [reply(this.L(c.lang, "Sure 🙏 Please share your *mobile number* and the doctor/staff will call you back.", "Zaroor 🙏 Apna *mobile number* bhejiye, doctor/staff aapko call karenge."))];
    }
    if (this.hasOtherIntent(c) || f.tries >= 2) {
      c.s.flow = null;
      if (this.hasOtherIntent(c)) return null;
      return [reply(this.L(c.lang, "No problem! The staff will reply here in this chat. Anything else?", "Koi baat nahi! Staff isi chat mein reply karenge. Aur kuch?"), this.menuChips(c))];
    }
    f.tries++;
    if (name) c.s.name = name;
    return [reply(this.L(c.lang, "Please share a *10-digit mobile number* so the team can call you 🙏", "Please *10-digit mobile number* bhejiye taaki team call kar sake 🙏"))];
  }

  // ---------------- Answers ----------------

  private medicalDisclaimer(c: Ctx): string {
    const consult = this.service(c.clinic, c.clinic.defaultServiceId);
    return this.L(c.lang,
      `I'm the clinic's assistant, so I can't diagnose or suggest medicines 🙏 — that needs the doctor to examine you properly.\nA *${consult.name}* is ${consult.price}. If it's severe, please call ${c.clinic.phone}.`,
      `Main clinic ki assistant hoon, isliye diagnosis ya dawai suggest nahi kar sakti 🙏 — iske liye doctor ka check karna zaroori hai.\n*${consult.nameHi ?? consult.name}*: ${consult.price}. Zyada takleef ho to ${c.clinic.phone} par call kijiye.`);
  }

  private answerFaq(c: Ctx, intents: Intent[]): string {
    const { clinic, lang, t, now } = c;
    const parts: string[] = [];
    for (const i of intents.slice(0, 3)) {
      switch (i) {
        case "timings": {
          const dh = extractDate(t, now);
          if (dh) {
            parts.push(isOpenDay(clinic, dh.date)
              ? this.L(lang, `🕐 Yes, we're open on *${fmtDate(dh.date, now)}*: ${this.dayHours(clinic, dh.date)}.`, `🕐 Haan, *${fmtDate(dh.date, now, "hi")}* clinic khula hai: ${this.dayHours(clinic, dh.date)}.`)
              : this.L(lang, `🕐 Sorry, we're *closed on ${dayName(dh.date)}*. Next open: ${fmtDate(nextOpenDay(clinic, dh.date), now)}.`, `🕐 Sorry, ${dayName(dh.date)} ko clinic *band* hai. Agla din: ${fmtDate(nextOpenDay(clinic, dh.date), now, "hi")}.`));
          } else {
            parts.push(`🕐 *${this.L(lang, "Clinic timings", "Clinic timing")}*\n${this.L(lang, clinic.hoursText, clinic.hoursTextHi)}\n${this.openStatus(c)}`);
          }
          break;
        }
        case "fees": {
          const svc = extractService(t, clinic);
          if (svc) parts.push(this.serviceInfo(c, svc));
          else parts.push(`💰 *${this.L(lang, "Fees", "Fees")}*\n${clinic.services.map((s) => `• ${lang === "hi" ? s.nameHi ?? s.name : s.name}: ${s.price}`).join("\n")}\n_${this.L(lang, "Final treatment cost is confirmed by the doctor after the check-up.", "Final kharcha doctor check-up ke baad batayenge.")}_`);
          break;
        }
        case "location":
          parts.push(`📍 *${clinic.name}*\n${clinic.address}\n${this.L(lang, "Landmark", "Landmark")}: ${clinic.landmark}\n🗺️ ${clinic.mapsUrl}`);
          break;
        case "doctors":
          parts.push(`👩‍⚕️ *${this.L(lang, "Our doctors", "Hamare doctors")}*\n${clinic.doctors.map((d) => `• *${d.name}* — ${d.qualification}\n   ${d.specialty}${d.days ? ` (${d.days})` : ""}`).join("\n")}`);
          break;
        case "services":
          parts.push(`${clinic.avatarEmoji} *${this.L(lang, "Services", "Services")}*\n${clinic.services.map((s) => `• ${lang === "hi" ? s.nameHi ?? s.name : s.name}`).join("\n")}${clinic.extraFaqs.length ? `\n${this.L(lang, "…and more — just ask!", "…aur bhi — poochhiye!")}` : ""}`);
          break;
        case "parking":
          parts.push(`🅿️ ${clinic.parking}`);
          break;
        case "payment":
          parts.push(`💳 *${this.L(lang, "Payment modes", "Payment options")}*\n${clinic.paymentModes.map((p) => `• ${p}`).join("\n")}`);
          break;
        case "insurance":
          parts.push(`🧾 ${clinic.insurance}`);
          break;
        case "languages":
          parts.push(this.L(lang, `🗣️ Our team speaks ${clinic.languages.join(", ")}. You can chat with me in English or Hinglish.`, `🗣️ Hamari team ${clinic.languages.join(", ")} bolti hai. Mujhse English ya Hinglish mein baat kar sakte hain.`));
          break;
        case "emergency_policy":
          parts.push(`🚑 ${this.L(lang, clinic.emergencyPolicy, clinic.emergencyPolicyHi)}`);
          break;
        case "extra_faq":
          for (const f of clinic.extraFaqs.filter((x) => hasAny(t, x.keywords))) parts.push(`ℹ️ ${lang === "hi" ? f.answerHi ?? f.answer : f.answer}`);
          break;
        case "contact":
          parts.push(`📞 ${this.L(lang, "Call / WhatsApp", "Call / WhatsApp")}: ${clinic.phone}`);
          break;
      }
    }
    return parts.join("\n\n");
  }

  private serviceInfo(c: Ctx, s: Service): string {
    return `${c.clinic.avatarEmoji} *${c.lang === "hi" ? s.nameHi ?? s.name : s.name}*: ${s.price}${s.duration ? ` · ${s.duration}` : ""}\n_${this.L(c.lang, "Exact cost is confirmed by the doctor after examination.", "Exact kharcha doctor check karke batayenge.")}_`;
  }

  private openStatus(c: Ctx): string {
    const { clinic, now, lang } = c;
    const today = clinic.hours[now.weekday];
    const cur = today.find((s) => now.minutes >= toMinutes(s.start) && now.minutes < toMinutes(s.end));
    if (cur) return this.L(lang, `🟢 Open now (until ${fmtTime(cur.end)})`, `🟢 Abhi khula hai (${fmtTime(cur.end)} tak)`);
    const later = today.find((s) => toMinutes(s.start) > now.minutes);
    const when = later
      ? this.L(lang, `today at ${fmtTime(later.start)}`, `aaj ${fmtTime(later.start)} baje`)
      : (() => {
        const d = nextOpenDay(clinic, now.date);
        return `${fmtDate(d, now, lang)} ${fmtTime(clinic.hours[weekdayOf(d)][0].start)}`;
      })();
    return this.L(lang, `🔴 Closed right now — opens ${when}. I can still book your appointment 24×7!`, `🔴 Abhi band hai — ${when} khulega. Appointment main abhi book kar sakti hoon!`);
  }

  private dayHours(clinic: ClinicConfig, date: string) {
    return clinic.hours[weekdayOf(date)].map((s) => `${fmtTime(s.start)} – ${fmtTime(s.end)}`).join(" & ");
  }

  private welcome(clinic: ClinicConfig, now: LocalNow, lang: Lang, again = false): OutboundMessage {
    const open = isOpenNow(clinic, now);
    const text = again
      ? this.L(lang, `Hello! 👋 How can I help you today?`, `Namaste! 🙏 Bataiye, main kya madad kar sakti hoon?`)
      : `Namaste 🙏 Welcome to *${clinic.name}*, ${clinic.area}!\nI'm the clinic's virtual assistant — I can *book appointments*, share *fees & timings*, or connect you to the doctor.${open ? "" : "\n\n🌙 The clinic is closed right now, but I can book your appointment 24×7."}\n\n_Aap Hindi / Hinglish mein bhi likh sakte hain._`;
    return reply(text, this.menuChips({ lang } as Ctx));
  }

  private menuChips(c: Pick<Ctx, "lang">): string[] {
    return c.lang === "hi"
      ? ["📅 Appointment book karo", "💰 Fees kitni hai?", "🕐 Timing kya hai?", "📍 Clinic kahan hai?", "👩‍⚕️ Doctors"]
      : ["📅 Book appointment", "💰 Fees", "🕐 Timings", "📍 Location", "👩‍⚕️ Doctors"];
  }

  private afterFaqChips(c: Ctx, asked: Intent[]): string[] {
    const book = this.L(c.lang, "📅 Book appointment", "📅 Appointment book karo");
    const opts: [Intent, string][] = [["fees", "💰 Fees"], ["timings", "🕐 Timings"], ["location", "📍 Location"], ["doctors", "👩‍⚕️ Doctors"], ["parking", "🅿️ Parking"], ["payment", "💳 Payment"]];
    return [book, ...opts.filter(([i]) => !asked.includes(i)).slice(0, 3).map(([, l]) => l)];
  }

  private async dateChips(c: Ctx): Promise<string[]> {
    const appts = await this.store.listAppointments(c.clinic.id);
    const chips: string[] = [];
    let d = c.now.date;
    for (let i = 0; i < 10 && chips.length < 5; i++, d = addDays(d, 1)) {
      if (!isOpenDay(c.clinic, d) || !freeSlots(c.clinic, d, appts, c.now).length) continue;
      const delta = diffDays(c.now.date, d);
      chips.push(delta === 0 ? this.L(c.lang, "Today", "Aaj") : delta === 1 ? this.L(c.lang, "Tomorrow", "Kal") : fmtDate(d, c.now).replace(",", ""));
    }
    return chips;
  }

  private groupedSlots(slots: string[]): string {
    const morning = slots.filter((x) => toMinutes(x) < 12 * 60);
    const aft = slots.filter((x) => toMinutes(x) >= 12 * 60 && toMinutes(x) < 16 * 60);
    const eve = slots.filter((x) => toMinutes(x) >= 16 * 60);
    return [["🌅", morning], ["☀️", aft], ["🌆", eve]]
      .filter(([, l]) => (l as string[]).length)
      .map(([e, l]) => `${e} ${(l as string[]).map(fmtTime).join(", ")}`)
      .join("\n");
  }

  private slotLines(slots: string[]) {
    return slots.map((x) => `• ${fmtTime(x)}`).join("\n");
  }

  private periodHi(p: Period) {
    return { morning: "subah", afternoon: "dopahar", evening: "shaam", night: "raat" }[p];
  }

  private service(clinic: ClinicConfig, id: string): Service {
    return clinic.services.find((s) => s.id === id) ?? clinic.services[0];
  }

  private shortService(s: Service): string {
    return s.name.replace(/\s*\(.*\)$/, "").replace(/ \/ .*$/, "");
  }

  private hasFaq(c: Ctx) {
    return c.intents.some((i) => FAQ_INTENTS.includes(i));
  }

  private L(lang: Lang, en: string, hi: string) {
    return lang === "hi" ? hi : en;
  }

  private event(s: Session, e: string, replaces?: string) {
    if (replaces) {
      const idx = s.events.lastIndexOf(replaces);
      if (idx !== -1) s.events.splice(idx, 1);
    }
    if (s.events[s.events.length - 1] !== e) s.events.push(e);
  }

  // ---------------- Owner-facing enquiry log ----------------

  private async saveEnquiry(c: Ctx, at: Date, out: OutboundMessage[]) {
    const { s, clinic, now } = c;
    const iso = at.toISOString();
    let e: Enquiry | null = s.enquiryId ? await this.store.getEnquiry(clinic.id, s.enquiryId) : null;
    if (!e) {
      e = {
        id: s.enquiryId ?? randomUUID(), clinicId: clinic.id, channel: s.channel, userId: s.userId, name: null, phone: null, lang: s.lang,
        intents: [], summary: "", urgent: false, afterHours: false, handoff: false, booked: false, messageCount: 0, lastMessage: "",
        transcript: [], createdAt: iso, updatedAt: iso,
      };
      s.enquiryId = e.id;
    }
    e.transcript.push({ from: "patient", text: c.text, at: iso });
    for (const o of out) e.transcript.push({ from: "bot", text: o.text, at: iso });
    if (e.transcript.length > MAX_TRANSCRIPT) e.transcript.splice(0, e.transcript.length - MAX_TRANSCRIPT);
    e.messageCount += 1;
    e.lastMessage = c.text.slice(0, 200);
    e.name = s.name ?? (s.flow?.kind === "book" ? s.flow.data.name : undefined) ?? e.name ?? null;
    e.phone = s.phone ?? (s.flow?.kind === "book" ? s.flow.data.phone : undefined) ?? e.phone ?? null;
    e.lang = s.lang;
    e.intents = [...s.intents];
    e.urgent = e.urgent || Boolean(s.urgentAlertId);
    e.handoff = e.handoff || s.intents.includes("handoff");
    e.booked = e.booked || s.events.some((x) => x.startsWith("Booked"));
    e.afterHours = e.afterHours || !isOpenNow(clinic, now);
    const events = [...s.events];
    const inProgress = s.flow?.kind === "book" && s.flow.data.date ? `Booking in progress (${fmtDate(s.flow.data.date, now)}${s.flow.data.time ? `, ${fmtTime(s.flow.data.time)}` : ""})` : null;
    const shown = events.filter((x) => !(x === "Started booking" && inProgress));
    e.summary = [...shown.slice(-4), ...(inProgress ? [inProgress] : [])].join(" · ") || `Said: “${c.text.slice(0, 80)}”`;
    e.updatedAt = iso;
    await this.store.saveEnquiry(e);
  }
}
