// Rule-based understanding for English + Hinglish: intents, dates, times, phone numbers, names, services.
import type { ClinicConfig, Service } from "../clinics.js";
import { addDays, type LocalNow, WEEKDAY_INDEX } from "./time.js";
import type { Lang } from "../storage/types.js";

export type Period = "morning" | "afternoon" | "evening" | "night";

export type Intent =
  | "emergency" | "medical_advice" | "cancel_appt" | "reschedule" | "book" | "my_appointment"
  | "timings" | "fees" | "location" | "doctors" | "services" | "parking" | "payment" | "insurance"
  | "languages" | "emergency_policy" | "extra_faq" | "contact" | "greeting" | "thanks" | "bye" | "human"
  | "yes" | "no" | "stop" | "any_slot";

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\p{L}\p{N}₹:/.,'?!+\-\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole-word / whole-phrase match for any of the given words. */
export function hasAny(t: string, words: string[]): boolean {
  return words.some((w) => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(w)}($|[^\\p{L}\\p{N}])`, "u").test(t));
}

// ---------- Language ----------
const HINGLISH = [
  "kya", "hai", "hain", "kitna", "kitne", "kitni", "kal", "parso", "aaj", "milega", "milegi", "chahiye", "kab", "kaha", "kahan",
  "mera", "meri", "mujhe", "naam", "aap", "aapka", "haan", "nahi", "nahin", "karna", "karni", "karo", "baje", "shaam", "sham",
  "subah", "dopahar", "dard", "daant", "dant", "theek", "thik", "accha", "acha", "ji", "hoga", "hogi", "sakta", "sakti", "kaise",
  "batao", "bataiye", "kaun", "kon", "wala", "wali", "ko", "se", "mein", "pe", "par", "bhi", "rehne", "khoon", "sujan", "bukhar",
  "karwana", "karvana", "dikhana", "abhi", "koi", "kuch", "lagega", "lagta", "paisa", "paise", "kharcha", "dena", "lena", "hu", "hoon",
];
export function detectLang(text: string, previous: Lang): Lang {
  const t = normalize(text);
  if (/[\u0900-\u097F]/.test(text)) return "hi";
  const words = t.split(/[^\p{L}]+/u).filter(Boolean);
  if (!words.length) return previous;
  const hits = words.filter((w) => HINGLISH.includes(w)).length;
  if (hits >= 2) return "hi";
  // One strong Hindi word in a short message ("fees kitna?", "haan") also counts; weak ones ("kal", "ji") keep the current language.
  const STRONG = ["kya", "hai", "hain", "kitna", "kitne", "kitni", "milega", "milegi", "chahiye", "nahi", "nahin", "haan", "batao", "bataiye", "kahan", "kaha", "kab", "kaise", "mujhe", "mera", "meri", "dard", "theek", "thik", "accha", "acha"];
  if (hits === 1 && words.length <= 4 && words.some((w) => STRONG.includes(w))) return "hi";
  // A clearly English sentence switches back; very short replies (yes/5 pm/name) keep the previous language.
  if (hits === 0 && words.length >= 3) return "en";
  return previous;
}

// ---------- Phone ----------
export function extractPhone(text: string): { phone: string; raw: string } | null {
  const m = text.match(/(?:\+?91[\s-]*)?(?:0)?([6-9](?:[\s-]*\d){9})(?!\d)/);
  if (!m) return null;
  const phone = m[1].replace(/\D/g, "");
  return phone.length === 10 ? { phone, raw: m[0] } : null;
}
export const fmtPhone = (p: string) => (p.length === 10 ? `${p.slice(0, 5)} ${p.slice(5)}` : p);

// ---------- Dates ----------
const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const WEEKDAY_WORDS: [RegExp, number][] = [
  [/\b(sunday|sun|ravivar|raviwar|itwar|itvar|etwar)\b/, 0],
  [/\b(monday|mon|somvar|somwar)\b/, 1],
  [/\b(tuesday|tue|tues|mangalvar|mangalwar)\b/, 2],
  [/\b(wednesday|wed|budhvar|budhwar)\b/, 3],
  [/\b(thursday|thu|thur|thurs|guruvar|guruwar|brihaspativar)\b/, 4],
  [/\b(friday|fri|shukravar|shukrawar)\b/, 5],
  [/\b(saturday|sat|shanivar|shaniwar)\b/, 6],
];

export interface DateHit {
  date: string;
  matched: string;
}

function isoFromYmd(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/** Pick the next future occurrence of day/month (this year or next). */
function upcomingDayMonth(now: LocalNow, d: number, m: number, y?: number): string | null {
  const year = Number(now.date.slice(0, 4));
  if (y) return isoFromYmd(y < 100 ? 2000 + y : y, m, d);
  const iso = isoFromYmd(year, m, d);
  if (iso && iso >= now.date) return iso;
  return isoFromYmd(year + 1, m, d);
}

export function extractDate(t: string, now: LocalNow): DateHit | null {
  let m: RegExpMatchArray | null;
  if ((m = t.match(/\b(day after tomorrow|day after tmrw|parso|parson|parsoon)\b/))) return { date: addDays(now.date, 2), matched: m[0] };
  if ((m = t.match(/\b(tomorrow|tomorow|tommorow|tommorrow|tmrw|tmr|tmrrw|kal|kl)\b/))) return { date: addDays(now.date, 1), matched: m[0] };
  if ((m = t.match(/\b(today|aaj|aj|abhi|right now|tonight|aaj raat)\b/))) return { date: now.date, matched: m[0] };
  if ((m = t.match(/\b(this weekend|weekend)\b/))) {
    const delta = (6 - WEEKDAY_INDEX[now.weekday] + 7) % 7;
    return { date: addDays(now.date, delta), matched: m[0] };
  }
  if ((m = t.match(/\bnext week\b/))) {
    const delta = ((1 - WEEKDAY_INDEX[now.weekday] + 7) % 7) || 7;
    return { date: addDays(now.date, delta), matched: m[0] };
  }
  // 22/10, 22-10-2026
  if ((m = t.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/))) {
    const iso = upcomingDayMonth(now, Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : undefined);
    if (iso) return { date: iso, matched: m[0] };
  }
  // 22 oct / 22nd october
  if ((m = t.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s*(?:of\s+)?(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)\b/))) {
    const iso = upcomingDayMonth(now, Number(m[1]), MONTHS[m[2]]);
    if (iso) return { date: iso, matched: m[0] };
  }
  // oct 22 / october 22nd
  if ((m = t.match(/\b(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)\s+(\d{1,2})(?:st|nd|rd|th)?\b/))) {
    const iso = upcomingDayMonth(now, Number(m[2]), MONTHS[m[1]]);
    if (iso) return { date: iso, matched: m[0] };
  }
  for (const [re, idx] of WEEKDAY_WORDS) {
    const wm = t.match(re);
    if (!wm) continue;
    // "sat"/"sun"/"wed" etc. are also ordinary words; require a little context for the 3-letter forms.
    if (wm[0].length <= 4 && !/^(tues|thur)/.test(wm[0])) {
      const ctx = /\b(on|this|next|coming|is|for|open|appointment|slot|book|ko|se|ka|ki)\b/.test(t) || t.trim() === wm[0];
      if (!ctx) continue;
    }
    const isNext = new RegExp(`\\b(next|agle|agla)\\s+${esc(wm[0])}`).test(t);
    let delta = (idx - WEEKDAY_INDEX[now.weekday] + 7) % 7;
    if (isNext && delta === 0) delta = 7;
    return { date: addDays(now.date, delta), matched: wm[0] };
  }
  // "on 25th"
  if ((m = t.match(/\b(?:on\s+)?(\d{1,2})(st|nd|rd|th)\b/))) {
    const d = Number(m[1]);
    const [y, mo] = now.date.split("-").map(Number);
    let iso = isoFromYmd(y, mo, d);
    if (iso && iso < now.date) iso = mo === 12 ? isoFromYmd(y + 1, 1, d) : isoFromYmd(y, mo + 1, d);
    if (iso) return { date: iso, matched: m[0] };
  }
  return null;
}

// ---------- Time of day ----------
export function extractPeriod(t: string): Period | null {
  if (/\b(night|raat|rat|late evening)\b/.test(t)) return "night";
  if (/\b(evening|eve|evng|evening time|shaam|sham|shaamko|shamko|after office|after work)\b/.test(t)) return "evening";
  if (/\b(afternoon|dopahar|dopehar|dupahar|noon|lunch)\b/.test(t)) return "afternoon";
  if (/\b(morning|morn|subah|subha|savere|sakal|before noon)\b/.test(t)) return "morning";
  return null;
}

function inferHour(h: number, period: Period | null, explicit?: "am" | "pm"): number {
  if (explicit === "am") return h === 12 ? 0 : h;
  if (explicit === "pm") return h === 12 ? 12 : h + 12;
  if (h > 12) return h;
  if (period === "morning") return h === 12 ? 12 : h;
  if (period === "afternoon") return h === 12 || h >= 11 ? h : h + 12;
  if (period === "evening" || period === "night") return h === 12 ? 12 : h + 12;
  // Clinic context: 1-8 without am/pm almost always means afternoon/evening.
  if (h >= 1 && h <= 8) return h + 12;
  return h; // 9, 10, 11 -> morning, 12 -> noon
}

export interface TimeHit {
  time: string; // HH:MM 24h
  matched: string;
}

/**
 * Finds a clock time. `loose` also accepts a bare number ("5", "5:30"), which we only do while
 * the user is picking a slot (otherwise "2 teeth" would look like a time).
 */
export function extractTime(t: string, period: Period | null, loose = false): TimeHit | null {
  let m: RegExpMatchArray | null;
  const mk = (h: number, min: number, matched: string): TimeHit | null =>
    h >= 0 && h < 24 && min >= 0 && min < 60 ? { time: `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`, matched } : null;
  if ((m = t.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/))) {
    const ap = m[3].startsWith("a") ? "am" : "pm";
    return mk(inferHour(Number(m[1]), period, ap), Number(m[2] ?? 0), m[0]);
  }
  if ((m = t.match(/\b(saade|sadhe|saadhe|sade)\s*(\d{1,2})\b/))) return mk(inferHour(Number(m[2]), period), 30, m[0]);
  if ((m = t.match(/\bhalf past\s*(\d{1,2})\b/))) return mk(inferHour(Number(m[1]), period), 30, m[0]);
  if ((m = t.match(/\b(dhai|dhaai)\b/))) return mk(inferHour(2, period), 30, m[0]);
  if ((m = t.match(/\b(derh|dedh|dhed)\b/))) return mk(inferHour(1, period), 30, m[0]);
  if ((m = t.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(baje|bje|bajey|bajay|o'?\s?clock|oclock|hrs|hours)\b/))) {
    return mk(inferHour(Number(m[1]), period), Number(m[2] ?? 0), m[0]);
  }
  if ((m = t.match(/\b(\d{1,2})[:.](\d{2})\b/))) return mk(inferHour(Number(m[1]), period), Number(m[2]), m[0]);
  if (loose && (m = t.match(/^(?:at\s+|around\s+)?(\d{1,2})(?:\s*(?:ko|pe|par|ke aas paas))?\s*$/))) return mk(inferHour(Number(m[1]), period), 0, m[0]);
  return null;
}

// ---------- Names ----------
const NOT_NAMES = new Set([
  "yes", "no", "ok", "okay", "hi", "hello", "hey", "haan", "ha", "han", "nahi", "nahin", "thanks", "thank you", "sure", "fine",
  "book", "appointment", "cancel", "stop", "help", "menu", "fees", "timing", "timings", "doctor", "pain", "dard", "test", "na",
]);
const NAME_STOP = /\b(in|having|not|feeling|looking|from|at|interested|available|free|coming|going|very|so|the|a|an|suffering|okay|ok|fine|here|calling|asking|new|old|patient)\b/;

const titleCase = (s: string) => s.replace(/\b\p{L}/gu, (c) => c.toUpperCase());

function cleanName(raw: string): string | null {
  const s = raw
    .replace(/\b(hai|hain|hu|hoon|ji|here|speaking|bol raha|bol rahi|bol raha hu|bol rahi hu)\b/g, " ")
    .replace(/[^\p{L}\s.]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length < 2 || s.length > 40) return null;
  const words = s.split(" ");
  if (words.length > 4) return null;
  if (NOT_NAMES.has(s)) return null;
  return titleCase(s);
}

/** Explicit patterns anywhere ("my name is Ravi"); with `raw`, the whole message may be the name. */
export function extractName(original: string, raw: boolean): string | null {
  const t = normalize(original).replace(/(?:\+?91[\s-]*)?\b[6-9](?:[\s-]*\d){9}\b/g, " ").trim();
  let m = t.match(/\b(?:my name is|my name's|name is|name:|naam hai|mera naam|mera nam|meraa naam|naam|name)\s+([\p{L}][\p{L}\s.]{1,40}?)(?:\s+(?:hai|h|and|aur|,|my|mobile|number|phone)\b|[,.!]|$)/u);
  if (m) {
    const n = cleanName(m[1]);
    if (n) return n;
  }
  m = t.match(/^(?:i am|i'm|im|this is|main|mai|me)\s+([\p{L}][\p{L}\s.]{1,30}?)(?:\s+(?:here|hu|hoon|and|,)\b|[,.!]|$)/u);
  if (m && !NAME_STOP.test(m[1])) {
    const n = cleanName(m[1]);
    if (n) return n;
  }
  // "Rahul 9876543210" / "Rahul Patil, 98xxxxxxxx": a short all-letters remainder next to a phone number is a name.
  if (t !== normalize(original) || raw) {
    const r = t.replace(/[,.]/g, " ").replace(/\s+/g, " ").trim();
    const notName = /\b(my|me|mera|meri|number|no|mobile|phone|contact|whatsapp|is|hai|call|cancel|reschedule|appointment|book|booking|slot|please|pls|plz|yes|haan|ok|okay|sir|madam|mam|doctor|here|it|this|the|on|for|to|and|aur|kal|aaj|parso|today|tomorrow|morning|evening|afternoon|night|shaam|sham|subah|raat|monday|tuesday|wednesday|thursday|friday|saturday|sunday|baje|pm|am|ko|se|time|date)\b/;
    if (!raw && r && /^[\p{L}]+(?: [\p{L}]+){0,2}$/u.test(r) && !NAME_STOP.test(r) && !NOT_NAMES.has(r) && !notName.test(r)) {
      const n = cleanName(r);
      if (n) return n;
    }
  }
  if (raw) {
    const r = t.replace(/^(it's|its|it is|naam|name)\s+/, "");
    if (/\d/.test(r) || NAME_STOP.test(r)) return null;
    return cleanName(r);
  }
  return null;
}

// ---------- Services ----------
export function extractService(t: string, clinic: ClinicConfig): Service | null {
  let best: { s: Service; len: number } | null = null;
  for (const s of clinic.services) {
    for (const k of [...s.keywords, s.name.toLowerCase()]) {
      if (hasAny(t, [k]) && (!best || k.length > best.len)) best = { s, len: k.length };
    }
  }
  return best?.s ?? null;
}

// ---------- Intents ----------
const EMERGENCY_WORDS = [
  "severe pain", "severe", "unbearable", "bahut dard", "bohot dard", "bahot dard", "bahut zyada dard", "tez dard", "bhayankar dard",
  "can't bear", "cant bear", "can't sleep", "cant sleep", "not able to sleep", "neend nahi", "swelling", "swollen", "swell", "sujan",
  "soojan", "suja", "sooj", "bleeding", "blood", "khoon", "accident", "injury", "injured", "chot", "fell down", "gir gaya", "gir gayi",
  "excruciating", "killing me", "throbbing", "painkiller not working", "emergency", "urgent", "turant", "jaldi dikhana",
];
const EMERGENCY_POLICY_Q = /\b(do you|kya aap|policy|handle|treat|take|after hours|night|raat ko|sunday|ravivar|emergency number|emergency me kya)\b/;

export function detectIntents(t: string, clinic: ClinicConfig): Intent[] {
  const out: Intent[] = [];
  const add = (i: Intent) => !out.includes(i) && out.push(i);

  const emergencyHit = hasAny(t, EMERGENCY_WORDS) || hasAny(t, clinic.emergencyKeywords);
  const onlyGenericEmergency = !hasAny(t, EMERGENCY_WORDS.filter((w) => w !== "emergency" && w !== "urgent")) && !hasAny(t, clinic.emergencyKeywords);
  if (emergencyHit) {
    if (onlyGenericEmergency && EMERGENCY_POLICY_Q.test(t)) add("emergency_policy");
    else add("emergency");
  }
  if (hasAny(t, ["which medicine", "what medicine", "konsi dawai", "kaunsi dawai", "kaun si dawai", "dawai", "dawa", "medicine", "tablet", "antibiotic", "painkiller", "pain killer", "is it serious", "diagnose", "diagnosis", "what is wrong", "home remedy", "gharelu", "should i take", "kya khau", "kya lu", "what happened to"])) add("medical_advice");

  const apptWord = hasAny(t, ["appointment", "appointmnt", "apointment", "appt", "booking", "slot", "visit"]);
  if (hasAny(t, ["cancel", "cancell", "radd", "nahi aa paunga", "nahi aa paungi", "can't come", "cant come", "won't come"]) && (apptWord || hasAny(t, ["cancel karna", "cancel karo", "cancel kar", "cancel it", "cancel my"]))) add("cancel_appt");
  if (hasAny(t, ["reschedule", "re-schedule", "postpone", "prepone", "change my appointment", "change appointment", "change the appointment", "shift my", "move my", "badalna", "badal", "badlo", "change karna", "change kar", "time change", "date change", "another time", "different time", "different day"])) add("reschedule");
  if (hasAny(t, ["my appointment", "meri appointment", "mera appointment", "appointment kab", "booking status", "check my booking", "my booking"]) && !out.includes("cancel_appt") && !out.includes("reschedule")) add("my_appointment");
  if (!out.includes("cancel_appt") && !out.includes("reschedule") && !out.includes("my_appointment") && (
    apptWord || hasAny(t, ["book", "milega", "milegi", "milenge", "milengi", "mil jayega", "mil jaayega", "mil jaega", "mil jayegi", "mil sakta", "mil sakti", "available", "free slot", "aana hai", "aa sakta", "aa sakti", "aau", "aaun", "come in", "come tomorrow", "come today", "see the doctor", "see doctor", "meet the doctor", "dikhana hai", "dikhana", "check karwana", "karwana hai", "karvana hai", "schedule", "reserve", "earliest slot", "earliest", "first available", "abhi aa"])
  )) add("book");

  if (hasAny(t, ["timing", "timings", "time table", "hours", "open", "opening", "close", "closing", "closed", "kab khulta", "kab khulega", "kab band", "kitne baje", "kab tak", "kab se", "khula", "khuli", "band", "working hours", "what time", "samay"])) add("timings");
  if (hasAny(t, ["fee", "fees", "price", "prices", "pricing", "cost", "costs", "charge", "charges", "kitna", "kitne", "kitni", "rate", "rates", "kharcha", "kharch", "paisa", "paise", "how much", "expensive", "cheap", "budget", "lagega", "lagenge"]) && !hasAny(t, ["kitne baje", "kitne din", "kitna time", "how much time", "kitni der"])) add("fees");
  if (hasAny(t, ["address", "location", "located", "where", "kahan", "kaha", "kidhar", "map", "maps", "direction", "directions", "route", "landmark", "pata", "reach", "how to come"])) add("location");
  if (hasAny(t, ["doctor", "doctors", "dr", "dentist", "specialist", "kaun doctor", "who is", "qualification", "experience", "orthodontist", "physician", "paediatrician", "pediatrician"]) && !out.includes("book")) add("doctors");
  if (hasAny(t, ["services", "treatments", "what treatments", "what do you do", "what all", "kya kya", "facilities", "procedures", "list of services", "which treatments"]) && !out.includes("fees")) add("services");
  if (hasAny(t, ["parking", "park", "car", "bike", "scooter", "gaadi", "gadi", "vehicle"])) add("parking");
  if (hasAny(t, ["payment", "pay", "upi", "gpay", "google pay", "phonepe", "paytm", "card", "cash", "emi", "online payment", "credit", "debit"])) add("payment");
  if (hasAny(t, ["insurance", "mediclaim", "cashless", "claim", "reimbursement", "star health", "tpa"])) add("insurance");
  if (hasAny(t, ["language", "languages", "marathi", "hindi", "english", "bhasha"])) add("languages");
  if (clinic.extraFaqs.some((f) => hasAny(t, f.keywords))) add("extra_faq");
  if (hasAny(t, ["human", "staff", "receptionist", "real person", "talk to someone", "talk to staff", "baat karni", "baat karna", "call me", "call back", "callback", "mujhe call", "call karo", "call kijiye"])) add("human");
  if (hasAny(t, ["phone number", "contact", "call you", "number", "mobile number of clinic", "clinic number", "call"]) && !out.length) add("contact");

  if (/^(hi+|hii+|hello+|hey+|helo|hlo|namaste|namaskar|namaskaar|good morning|good afternoon|good evening|hola|yo|start|menu|help)\b/.test(t)) add("greeting");
  if (hasAny(t, ["thanks", "thank you", "thank u", "thx", "ty", "dhanyavad", "dhanyawad", "shukriya", "great", "perfect", "awesome"])) add("thanks");
  if (/^(bye|goodbye|see you|tata|ok bye)\b/.test(t)) add("bye");
  if (/^(yes|y|yeah|yep|yup|ya|haan|han|ha|haa|hanji|haan ji|ha ji|ji|ji haan|ok|okay|okk|ok done|done|sure|confirm|confirmed|correct|right|theek|theek hai|thik hai|thik|theek h|chalega|book it|go ahead|please book|yes please|yes confirm|bilkul|kar do|kardo|perfect)\b/.test(t)) add("yes");
  if (/^(no|n|nope|nah|nahi|nahin|na|mat karo|change|not now|wrong|galat)\b/.test(t)) add("no");
  if (/^(stop|exit|quit|leave it|rehne do|rehnedo|chhodo|chodo|forget it|never mind|nevermind)\b/.test(t)) add("stop");
  if (hasAny(t, ["any", "anything", "koi bhi", "kuch bhi", "earliest", "first available", "jo bhi", "sabse pehle", "jaldi"])) add("any_slot");
  return out;
}

export const FAQ_INTENTS: Intent[] = ["timings", "fees", "location", "doctors", "services", "parking", "payment", "insurance", "languages", "emergency_policy", "extra_faq", "contact"];
