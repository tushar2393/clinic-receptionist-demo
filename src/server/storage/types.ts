export type ApptStatus = "booked" | "done" | "cancelled";
export type Lang = "en" | "hi";

export interface Appointment {
  id: string;
  ref: string; // short human reference, e.g. SDC-4821
  clinicId: string;
  name: string;
  phone: string; // 10-digit Indian mobile
  serviceId: string;
  service: string;
  concern?: string;
  date: string; // YYYY-MM-DD (IST)
  time: string; // HH:MM (IST)
  status: ApptStatus;
  source: "chat" | "whatsapp" | "seed" | "staff";
  enquiryId?: string | null;
  rescheduledFrom?: string | null; // "YYYY-MM-DD HH:MM"
  createdAt: string; // ISO UTC
  updatedAt: string;
}

export interface ChatMessage {
  from: "patient" | "bot" | "staff"; // "staff" = sent by clinic staff from the WhatsApp Business app (coexistence echo)
  text: string;
  at: string; // ISO UTC
}

export interface Enquiry {
  id: string;
  clinicId: string;
  channel: string; // "web" | "whatsapp"
  userId: string; // web session id or WhatsApp number
  name?: string | null;
  phone?: string | null;
  lang: Lang;
  intents: string[]; // e.g. ["fees", "booking"]
  summary: string; // one-line owner-facing summary
  urgent: boolean;
  afterHours: boolean;
  handoff: boolean;
  booked: boolean;
  messageCount: number;
  lastMessage: string;
  transcript: ChatMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface Alert {
  id: string;
  clinicId: string;
  enquiryId?: string | null;
  type: "urgent" | "handoff";
  text: string; // what the patient said / asked
  name?: string | null;
  phone?: string | null;
  status: "open" | "resolved";
  createdAt: string;
  resolvedAt?: string | null;
}

export interface SeedData {
  appointments: Appointment[];
  enquiries: Enquiry[];
  alerts: Alert[];
}

/** One WhatsApp patient (per clinic), keyed by their wa_id. Holds the human-takeover state. */
export interface WaContact {
  id: string; // `${clinicId}:${waId}`
  clinicId: string;
  waId: string; // international format without "+", e.g. 919876543210
  name?: string | null; // WhatsApp profile name
  enquiryId?: string | null;
  /** While set and in the future, the bot stays silent for this patient (staff is replying from the phone app). */
  pausedUntil?: string | null; // ISO UTC
  pausedBy?: "staff_reply" | "owner" | null;
  lastInboundAt?: string | null;
  lastStaffAt?: string | null;
  lastBotAt?: string | null;
  lastMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type BookResult = { ok: true; appointment: Appointment } | { ok: false; reason: "slot_taken" | "not_found" };

/** Storage backend. Implemented by JsonStore (file, default) and PgStore (when DATABASE_URL is set). */
export interface Store {
  readonly kind: "json" | "postgres";
  init(): Promise<void>;
  hasData(clinicId: string): Promise<boolean>;
  listAppointments(clinicId: string): Promise<Appointment[]>;
  /** Inserts unless another "booked" appointment already holds the same clinic/date/time. */
  createAppointment(a: Appointment): Promise<BookResult>;
  /** Patches an appointment; if date/time change, re-checks the slot atomically. */
  updateAppointment(clinicId: string, id: string, patch: Partial<Appointment>): Promise<BookResult>;
  listEnquiries(clinicId: string): Promise<Enquiry[]>;
  getEnquiry(clinicId: string, id: string): Promise<Enquiry | null>;
  saveEnquiry(e: Enquiry): Promise<void>;
  listAlerts(clinicId: string): Promise<Alert[]>;
  createAlert(a: Alert): Promise<void>;
  updateAlert(clinicId: string, id: string, patch: Partial<Alert>): Promise<Alert | null>;
  /** Persisted engine conversation state (survives restarts). */
  loadSession(clinicId: string, key: string): Promise<unknown | null>;
  saveSession(clinicId: string, key: string, data: unknown): Promise<void>;
  listWaContacts(clinicId: string): Promise<WaContact[]>;
  getWaContact(clinicId: string, waId: string): Promise<WaContact | null>;
  saveWaContact(c: WaContact): Promise<void>;
  /** Records a processed webhook message id. Resolves true the first time an id is seen, false for duplicates. */
  markProcessed(messageId: string): Promise<boolean>;
  /** Wipes one clinic's data and loads the given seed. */
  reset(clinicId: string, seed: SeedData): Promise<void>;
  close(): Promise<void>;
}

export const nowIso = () => new Date().toISOString();
