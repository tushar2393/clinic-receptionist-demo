import pg from "pg";
import type { Alert, Appointment, BookResult, Enquiry, SeedData, Store, WaContact } from "./types.js";
import { nowIso } from "./types.js";

type Kind = "appointment" | "enquiry" | "alert";

// One document table keeps the schema tiny; the partial unique index is the real guard against double-booking.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS receptionist_records (
  id         text PRIMARY KEY,
  clinic_id  text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('appointment', 'enquiry', 'alert')),
  data       jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS receptionist_records_clinic_kind_idx ON receptionist_records (clinic_id, kind);
CREATE UNIQUE INDEX IF NOT EXISTS receptionist_booked_slot_uq
  ON receptionist_records (clinic_id, (data->>'date'), (data->>'time'))
  WHERE kind = 'appointment' AND data->>'status' = 'booked';

-- Engine conversation state + WhatsApp contacts (human-takeover state). Separate table so the CHECK above stays unchanged.
CREATE TABLE IF NOT EXISTS receptionist_state (
  kind       text NOT NULL CHECK (kind IN ('session', 'wa_contact')),
  id         text NOT NULL,
  clinic_id  text NOT NULL,
  data       jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS receptionist_state_clinic_idx ON receptionist_state (clinic_id, kind);

-- Webhook de-duplication (Meta retries deliveries). Old rows are pruned on startup.
CREATE TABLE IF NOT EXISTS receptionist_processed_messages (
  message_id   text PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);
`;

/** Postgres store (Neon, Supabase, Render Postgres...). Used when DATABASE_URL is set. */
export class PgStore implements Store {
  readonly kind = "postgres" as const;
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    // TLS comes from the URL (Neon/Supabase strings include ?sslmode=require).
    this.pool = new pg.Pool({ connectionString, max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 15_000 });
    this.pool.on("error", (err) => console.error("Postgres pool error (will reconnect):", err.message));
  }

  async init() {
    await this.pool.query(SCHEMA);
    await this.pool.query("DELETE FROM receptionist_processed_messages WHERE processed_at < now() - interval '14 days'");
    await this.pool.query("DELETE FROM receptionist_state WHERE kind = 'session' AND updated_at < now() - interval '7 days'");
  }

  private async putState(kind: "session" | "wa_contact", id: string, clinicId: string, data: unknown) {
    await this.pool.query(
      `INSERT INTO receptionist_state (kind, id, clinic_id, data, updated_at) VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, clinic_id = EXCLUDED.clinic_id, updated_at = now()`,
      [kind, id, clinicId, JSON.stringify(data)],
    );
  }

  async loadSession(clinicId: string, key: string) {
    const { rows } = await this.pool.query<{ data: unknown }>(
      "SELECT data FROM receptionist_state WHERE kind = 'session' AND id = $1 AND clinic_id = $2",
      [key, clinicId],
    );
    return rows[0]?.data ?? null;
  }

  async saveSession(clinicId: string, key: string, data: unknown) {
    await this.putState("session", key, clinicId, data);
  }

  async listWaContacts(clinicId: string) {
    const { rows } = await this.pool.query<{ data: WaContact }>(
      "SELECT data FROM receptionist_state WHERE kind = 'wa_contact' AND clinic_id = $1 ORDER BY updated_at DESC",
      [clinicId],
    );
    return rows.map((r) => r.data);
  }

  async getWaContact(clinicId: string, waId: string) {
    const { rows } = await this.pool.query<{ data: WaContact }>(
      "SELECT data FROM receptionist_state WHERE kind = 'wa_contact' AND id = $1",
      [`${clinicId}:${waId}`],
    );
    return rows[0]?.data ?? null;
  }

  async saveWaContact(c: WaContact) {
    await this.putState("wa_contact", c.id, c.clinicId, c);
  }

  async markProcessed(messageId: string) {
    const { rows } = await this.pool.query(
      "INSERT INTO receptionist_processed_messages (message_id) VALUES ($1) ON CONFLICT (message_id) DO NOTHING RETURNING message_id",
      [messageId],
    );
    return rows.length === 1;
  }

  private async list<T>(clinicId: string, kind: Kind): Promise<T[]> {
    const { rows } = await this.pool.query<{ data: T }>(
      "SELECT data FROM receptionist_records WHERE clinic_id = $1 AND kind = $2 ORDER BY created_at, id",
      [clinicId, kind],
    );
    return rows.map((r) => r.data);
  }

  private async upsert(kind: Kind, rec: { id: string; clinicId: string; createdAt: string }, client: pg.Pool | pg.PoolClient = this.pool) {
    await client.query(
      `INSERT INTO receptionist_records (id, clinic_id, kind, data, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [rec.id, rec.clinicId, kind, JSON.stringify(rec), rec.createdAt],
    );
  }

  async hasData(clinicId: string) {
    const { rowCount } = await this.pool.query("SELECT 1 FROM receptionist_records WHERE clinic_id = $1 LIMIT 1", [clinicId]);
    return Boolean(rowCount);
  }

  listAppointments(clinicId: string) {
    return this.list<Appointment>(clinicId, "appointment");
  }

  async createAppointment(a: Appointment): Promise<BookResult> {
    try {
      await this.upsert("appointment", a);
      return { ok: true, appointment: a };
    } catch (err: any) {
      if (err?.code === "23505") return { ok: false, reason: "slot_taken" };
      throw err;
    }
  }

  async updateAppointment(clinicId: string, id: string, patch: Partial<Appointment>): Promise<BookResult> {
    const { rows } = await this.pool.query<{ data: Appointment }>(
      "SELECT data FROM receptionist_records WHERE id = $1 AND clinic_id = $2 AND kind = 'appointment'",
      [id, clinicId],
    );
    if (!rows[0]) return { ok: false, reason: "not_found" };
    const next: Appointment = { ...rows[0].data, ...patch, id, clinicId, updatedAt: nowIso() };
    try {
      await this.upsert("appointment", next);
      return { ok: true, appointment: next };
    } catch (err: any) {
      if (err?.code === "23505") return { ok: false, reason: "slot_taken" };
      throw err;
    }
  }

  listEnquiries(clinicId: string) {
    return this.list<Enquiry>(clinicId, "enquiry");
  }

  async getEnquiry(clinicId: string, id: string) {
    const { rows } = await this.pool.query<{ data: Enquiry }>(
      "SELECT data FROM receptionist_records WHERE id = $1 AND clinic_id = $2 AND kind = 'enquiry'",
      [id, clinicId],
    );
    return rows[0]?.data ?? null;
  }

  async saveEnquiry(e: Enquiry) {
    await this.upsert("enquiry", e);
  }

  listAlerts(clinicId: string) {
    return this.list<Alert>(clinicId, "alert");
  }

  async createAlert(a: Alert) {
    await this.upsert("alert", a);
  }

  async updateAlert(clinicId: string, id: string, patch: Partial<Alert>) {
    const { rows } = await this.pool.query<{ data: Alert }>(
      "SELECT data FROM receptionist_records WHERE id = $1 AND clinic_id = $2 AND kind = 'alert'",
      [id, clinicId],
    );
    if (!rows[0]) return null;
    const next = { ...rows[0].data, ...patch, id, clinicId };
    await this.upsert("alert", next);
    return next;
  }

  async reset(clinicId: string, seed: SeedData) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM receptionist_records WHERE clinic_id = $1", [clinicId]);
      await client.query("DELETE FROM receptionist_state WHERE clinic_id = $1", [clinicId]);
      for (const a of seed.appointments) await this.upsert("appointment", a, client);
      for (const e of seed.enquiries) await this.upsert("enquiry", e, client);
      for (const al of seed.alerts) await this.upsert("alert", al, client);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}
