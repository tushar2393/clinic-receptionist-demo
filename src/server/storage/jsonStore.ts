import { promises as fs } from "node:fs";
import path from "node:path";
import type { Alert, Appointment, BookResult, Enquiry, SeedData, Store, WaContact } from "./types.js";
import { nowIso } from "./types.js";

interface FileShape {
  appointments: Appointment[];
  enquiries: Enquiry[];
  alerts: Alert[];
  sessions: Record<string, { clinicId: string; data: unknown; updatedAt: number }>;
  waContacts: WaContact[];
  processedIds: string[]; // most recent webhook message ids (dedupe), oldest first
}

const MAX_PROCESSED_IDS = 5000;
const SESSION_KEEP_MS = 7 * 86_400_000;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/**
 * JSON-file store (default). Mutations are serialised through a promise queue so
 * "check slot -> insert" is atomic within the process; writes go via temp file + rename.
 */
export class JsonStore implements Store {
  readonly kind = "json" as const;
  private data: FileShape = { appointments: [], enquiries: [], alerts: [], sessions: {}, waContacts: [], processedIds: [] };
  private processed = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly file: string) {}

  async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8"));
      this.data = {
        appointments: Array.isArray(parsed.appointments) ? parsed.appointments : [],
        enquiries: Array.isArray(parsed.enquiries) ? parsed.enquiries : [],
        alerts: Array.isArray(parsed.alerts) ? parsed.alerts : [],
        sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {},
        waContacts: Array.isArray(parsed.waContacts) ? parsed.waContacts : [],
        processedIds: Array.isArray(parsed.processedIds) ? parsed.processedIds : [],
      };
      this.processed = new Set(this.data.processedIds);
    } catch (err: any) {
      if (err?.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
      if (err instanceof SyntaxError) console.warn(`Data file ${this.file} was unreadable; starting fresh.`);
      await this.persist();
    }
  }

  async hasData(clinicId: string) {
    return [...this.data.appointments, ...this.data.enquiries, ...this.data.alerts].some((r) => r.clinicId === clinicId);
  }

  async listAppointments(clinicId: string) {
    return clone(this.data.appointments.filter((a) => a.clinicId === clinicId));
  }

  private slotTaken(a: Pick<Appointment, "clinicId" | "date" | "time">, exceptId?: string) {
    return this.data.appointments.some(
      (x) => x.clinicId === a.clinicId && x.status === "booked" && x.date === a.date && x.time === a.time && x.id !== exceptId,
    );
  }

  createAppointment(a: Appointment): Promise<BookResult> {
    return this.enqueue(async () => {
      if (this.slotTaken(a)) return { ok: false as const, reason: "slot_taken" as const };
      this.data.appointments.push(clone(a));
      await this.persist();
      return { ok: true as const, appointment: clone(a) };
    });
  }

  updateAppointment(clinicId: string, id: string, patch: Partial<Appointment>): Promise<BookResult> {
    return this.enqueue(async () => {
      const idx = this.data.appointments.findIndex((x) => x.id === id && x.clinicId === clinicId);
      if (idx === -1) return { ok: false as const, reason: "not_found" as const };
      const next: Appointment = { ...this.data.appointments[idx], ...patch, id, clinicId, updatedAt: nowIso() };
      if (next.status === "booked" && this.slotTaken(next, id)) return { ok: false as const, reason: "slot_taken" as const };
      this.data.appointments[idx] = next;
      await this.persist();
      return { ok: true as const, appointment: clone(next) };
    });
  }

  async listEnquiries(clinicId: string) {
    return clone(this.data.enquiries.filter((e) => e.clinicId === clinicId));
  }

  async getEnquiry(clinicId: string, id: string) {
    const e = this.data.enquiries.find((x) => x.id === id && x.clinicId === clinicId);
    return e ? clone(e) : null;
  }

  saveEnquiry(e: Enquiry): Promise<void> {
    return this.enqueue(async () => {
      const idx = this.data.enquiries.findIndex((x) => x.id === e.id);
      if (idx === -1) this.data.enquiries.push(clone(e));
      else this.data.enquiries[idx] = clone(e);
      await this.persist();
    });
  }

  async listAlerts(clinicId: string) {
    return clone(this.data.alerts.filter((a) => a.clinicId === clinicId));
  }

  createAlert(a: Alert): Promise<void> {
    return this.enqueue(async () => {
      this.data.alerts.push(clone(a));
      await this.persist();
    });
  }

  updateAlert(clinicId: string, id: string, patch: Partial<Alert>): Promise<Alert | null> {
    return this.enqueue(async () => {
      const idx = this.data.alerts.findIndex((x) => x.id === id && x.clinicId === clinicId);
      if (idx === -1) return null;
      this.data.alerts[idx] = { ...this.data.alerts[idx], ...patch, id, clinicId };
      await this.persist();
      return clone(this.data.alerts[idx]);
    });
  }

  async loadSession(clinicId: string, key: string) {
    const s = this.data.sessions[key];
    return s && s.clinicId === clinicId ? clone(s.data) : null;
  }

  saveSession(clinicId: string, key: string, data: unknown): Promise<void> {
    return this.enqueue(async () => {
      const now = Date.now();
      this.data.sessions[key] = { clinicId, data: clone(data), updatedAt: now };
      for (const [k, v] of Object.entries(this.data.sessions)) if (now - v.updatedAt > SESSION_KEEP_MS) delete this.data.sessions[k];
      await this.persist();
    });
  }

  async listWaContacts(clinicId: string) {
    return clone(this.data.waContacts.filter((c) => c.clinicId === clinicId));
  }

  async getWaContact(clinicId: string, waId: string) {
    const c = this.data.waContacts.find((x) => x.clinicId === clinicId && x.waId === waId);
    return c ? clone(c) : null;
  }

  saveWaContact(c: WaContact): Promise<void> {
    return this.enqueue(async () => {
      const idx = this.data.waContacts.findIndex((x) => x.id === c.id);
      if (idx === -1) this.data.waContacts.push(clone(c));
      else this.data.waContacts[idx] = clone(c);
      await this.persist();
    });
  }

  markProcessed(messageId: string): Promise<boolean> {
    // Check synchronously so two concurrent deliveries of the same id can't both pass.
    if (this.processed.has(messageId)) return Promise.resolve(false);
    this.processed.add(messageId);
    return this.enqueue(async () => {
      this.data.processedIds.push(messageId);
      if (this.data.processedIds.length > MAX_PROCESSED_IDS) {
        for (const old of this.data.processedIds.splice(0, this.data.processedIds.length - MAX_PROCESSED_IDS)) this.processed.delete(old);
      }
      await this.persist();
      return true;
    });
  }

  reset(clinicId: string, seed: SeedData): Promise<void> {
    return this.enqueue(async () => {
      for (const [k, v] of Object.entries(this.data.sessions)) if (v.clinicId === clinicId) delete this.data.sessions[k];
      this.data.waContacts = this.data.waContacts.filter((x) => x.clinicId !== clinicId);
      this.data.appointments = this.data.appointments.filter((x) => x.clinicId !== clinicId).concat(clone(seed.appointments));
      this.data.enquiries = this.data.enquiries.filter((x) => x.clinicId !== clinicId).concat(clone(seed.enquiries));
      this.data.alerts = this.data.alerts.filter((x) => x.clinicId !== clinicId).concat(clone(seed.alerts));
      await this.persist();
    });
  }

  async close() {
    await this.queue;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async persist() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), "utf8");
    await fs.rename(tmp, this.file);
  }
}
