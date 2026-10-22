// WhatsApp Cloud API channel (real integration).
//
//  GET  /webhook/whatsapp  -> Meta's verification handshake (hub.mode / hub.verify_token / hub.challenge)
//  POST /webhook/whatsapp  -> X-Hub-Signature-256 check, then (async, after a fast 200):
//       * "messages"           : patient messages -> receptionist engine -> replies via Graph API
//       * "smb_message_echoes" : (coexistence) staff replied from the WhatsApp Business app on the phone
//                                -> bot pauses for that patient ("human takeover")
//       * statuses / history / smb_app_state_sync / account_update are acknowledged and logged.
//
// Everything is configured with env vars (see SETUP-WHATSAPP.md). Without WHATSAPP_TOKEN/WHATSAPP_PHONE_NUMBER_ID
// the channel runs in "dry run": it processes webhooks and logs the replies instead of sending them.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Request, Response, Router } from "express";
import express from "express";
import { CLINICS, DEFAULT_CLINIC_ID, getClinic } from "../clinics.js";
import type { ConversationEngine, OutboundMessage } from "../engine/types.js";
import { detectIntents, normalize } from "../engine/nlu.js";
import type { Alert, Store, WaContact } from "../storage/types.js";
import { nowIso } from "../storage/types.js";

export const DEFAULT_GRAPH_VERSION = "v26.0"; // latest Graph API version as of Oct 2026; override with WHATSAPP_GRAPH_VERSION

// ---------------- Config ----------------

export interface WhatsAppConfig {
  token: string;
  phoneNumberId: string;
  verifyToken: string;
  appSecret: string;
  graphVersion: string;
  graphBase: string; // https://graph.facebook.com
  clinicId: string;
  takeoverMinutes: number;
  markRead: boolean;
}

export function loadWhatsAppConfig(env: NodeJS.ProcessEnv = process.env): WhatsAppConfig {
  const v = (k: string) => (env[k] ?? "").trim();
  const clinicRaw = (v("CLINIC_ID") || v("CLINIC")).toLowerCase();
  const version = v("WHATSAPP_GRAPH_VERSION") || DEFAULT_GRAPH_VERSION;
  const minutes = Number(v("WHATSAPP_HUMAN_TAKEOVER_MINUTES") || 30);
  return {
    token: v("WHATSAPP_TOKEN"),
    phoneNumberId: v("WHATSAPP_PHONE_NUMBER_ID"),
    verifyToken: v("WHATSAPP_VERIFY_TOKEN"),
    appSecret: v("WHATSAPP_APP_SECRET"),
    graphVersion: version.startsWith("v") ? version : `v${version}`,
    graphBase: (v("WHATSAPP_GRAPH_BASE") || "https://graph.facebook.com").replace(/\/$/, ""),
    clinicId: CLINICS[clinicRaw] ? clinicRaw : DEFAULT_CLINIC_ID,
    takeoverMinutes: Number.isFinite(minutes) && minutes >= 0 ? minutes : 30,
    markRead: v("WHATSAPP_MARK_READ") !== "0",
  };
}

/** True when the channel can actually send (token + phone number id). */
export const canSend = (c: WhatsAppConfig) => Boolean(c.token && c.phoneNumberId);
/** True when webhooks can be accepted (they must be signed with the app secret). */
export const canReceive = (c: WhatsAppConfig) => Boolean(c.appSecret);

// ---------------- Signature ----------------

/** Validates Meta's X-Hub-Signature-256 header: "sha256=" + hex HMAC-SHA256(app secret, raw request body). */
export function verifySignature(rawBody: Buffer, header: string | undefined | null, appSecret: string): boolean {
  if (!appSecret || !header || !header.startsWith("sha256=")) return false;
  const given = Buffer.from(header.slice(7).trim(), "hex");
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function signBody(rawBody: Buffer | string, appSecret: string): string {
  return "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
}

// ---------------- Parsing ----------------

export type WaEvent =
  | {
      kind: "message";
      id: string;
      from: string; // patient wa_id (phone, intl format, no "+")
      name?: string;
      at: Date;
      type: string;
      text: string | null; // null => not something we can read (voice note, image without caption, sticker...)
      phoneNumberId?: string;
    }
  | { kind: "echo"; id: string; to: string; at: Date; type: string; text: string; phoneNumberId?: string }
  | { kind: "status"; id: string; status: string; recipient?: string; errors?: unknown; phoneNumberId?: string }
  | { kind: "other"; field: string; phoneNumberId?: string; value: unknown };

const tsToDate = (ts: unknown) => {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
};

/** Human-readable stand-in for non-text content (used in transcripts and echoes). */
function describe(m: any): string {
  const t = String(m?.type ?? "unknown");
  const cap = m?.[t]?.caption ? `: ${m[t].caption}` : "";
  const labels: Record<string, string> = {
    image: "📷 Photo", video: "🎥 Video", audio: "🎤 Voice note", document: "📄 Document", sticker: "Sticker",
    location: "📍 Location", contacts: "👤 Contact card", reaction: "Reaction", order: "🛒 Order", unsupported: "Unsupported message",
  };
  return `[${labels[t] ?? t}${cap}]`;
}

/** Extracts the patient's text from an inbound message, or null if it isn't text we can understand. */
export function messageText(m: any): string | null {
  switch (m?.type) {
    case "text":
      return typeof m.text?.body === "string" ? m.text.body : null;
    case "interactive": {
      const r = m.interactive?.button_reply ?? m.interactive?.list_reply;
      // We set the reply id to the full option text (titles are truncated to 20/24 chars).
      return r ? String(r.id || r.title || "") || null : null;
    }
    case "button":
      return m.button?.text ?? m.button?.payload ?? null;
    case "image":
    case "video":
    case "document":
      return typeof m[m.type]?.caption === "string" && m[m.type].caption.trim() ? m[m.type].caption : null;
    default:
      return null;
  }
}

export function parseWebhook(body: any): WaEvent[] {
  const out: WaEvent[] = [];
  if (!body || body.object !== "whatsapp_business_account" || !Array.isArray(body.entry)) return out;
  for (const entry of body.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const field = String(change?.field ?? "");
      const value = change?.value ?? {};
      const phoneNumberId = value?.metadata?.phone_number_id ? String(value.metadata.phone_number_id) : undefined;
      if (field === "messages" && (Array.isArray(value.messages) || Array.isArray(value.statuses))) {
        const contacts: any[] = Array.isArray(value.contacts) ? value.contacts : [];
        for (const m of Array.isArray(value.messages) ? value.messages : []) {
          const from = String(m?.from ?? m?.from_user_id ?? "");
          if (!m?.id || !from) continue;
          if (m.type === "system") continue; // e.g. "user changed number" notices
          const contact = contacts.find((c) => c?.wa_id === from || c?.user_id === from) ?? contacts[0];
          out.push({
            kind: "message", id: String(m.id), from, name: contact?.profile?.name, at: tsToDate(m.timestamp),
            type: String(m.type ?? "unknown"), text: messageText(m), phoneNumberId,
          });
        }
        for (const st of Array.isArray(value.statuses) ? value.statuses : []) {
          out.push({ kind: "status", id: String(st?.id ?? ""), status: String(st?.status ?? ""), recipient: st?.recipient_id, errors: st?.errors, phoneNumberId });
        }
      } else if (field === "smb_message_echoes" || Array.isArray(value.message_echoes)) {
        for (const m of Array.isArray(value.message_echoes) ? value.message_echoes : []) {
          const to = String(m?.to ?? m?.to_user_id ?? "");
          if (!m?.id || !to) continue;
          out.push({ kind: "echo", id: String(m.id), to, at: tsToDate(m.timestamp), type: String(m.type ?? "unknown"), text: m.type === "text" ? String(m.text?.body ?? "") : describe(m), phoneNumberId });
        }
      } else {
        out.push({ kind: "other", field: field || "unknown", phoneNumberId, value });
      }
    }
  }
  return out;
}

/** 919876543210 -> 9876543210 (Indian mobile), else undefined. */
export function indianMobile(waId: string): string | undefined {
  const d = waId.replace(/\D/g, "");
  return /^91[6-9]\d{9}$/.test(d) ? d.slice(2) : undefined;
}

// ---------------- Outbound formatting ----------------

const clip = (s: string, n: number) => (Array.from(s).length <= n ? s : Array.from(s).slice(0, n - 1).join("") + "…");

function splitText(text: string, max = 4096): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Renders one engine reply as Cloud API message bodies (without messaging_product/to).
 * Quick replies become reply buttons (<=3, titles <=20 chars) or a list message (<=10 rows, titles <=24 chars).
 * Each button/row id carries the full option text, which comes back in the patient's tap.
 */
export function toWhatsAppMessages(out: OutboundMessage, lang: "en" | "hi" = "en"): Record<string, unknown>[] {
  const chips = (out.quickReplies ?? []).filter(Boolean).slice(0, 10);
  const text = out.text || " ";
  if (!chips.length) return splitText(text).map((body) => ({ type: "text", text: { body, preview_url: false } }));

  const msgs: Record<string, unknown>[] = [];
  let body = text;
  if (body.length > 1024) {
    const parts = splitText(body);
    msgs.push(...parts.map((b) => ({ type: "text", text: { body: b, preview_url: false } })));
    body = lang === "hi" ? "Neeche se choose kijiye 👇" : "Please choose an option 👇";
  }
  if (chips.length <= 3 && chips.every((c) => Array.from(c).length <= 20)) {
    msgs.push({
      type: "interactive",
      interactive: { type: "button", body: { text: body }, action: { buttons: chips.map((c) => ({ type: "reply", reply: { id: clip(c, 256), title: c } })) } },
    });
  } else {
    msgs.push({
      type: "interactive",
      interactive: {
        type: "list",
        body: { text: body },
        action: {
          button: lang === "hi" ? "Options dekhiye" : "See options",
          sections: [{ title: lang === "hi" ? "Options" : "Options", rows: chips.map((c) => {
            const row: Record<string, string> = { id: clip(c, 200), title: clip(c, 24) };
            if (Array.from(c).length > 24) row.description = clip(c, 72);
            return row;
          }) }],
        },
      },
    });
  }
  return msgs;
}

// ---------------- Graph API client ----------------

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text?(): Promise<string> }>;

export class WhatsAppClient {
  constructor(private readonly cfg: WhatsAppConfig, private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike) {}

  get endpoint() {
    return `${this.cfg.graphBase}/${this.cfg.graphVersion}/${this.cfg.phoneNumberId}/messages`;
  }

  private async post(payload: Record<string, unknown>): Promise<any> {
    if (!canSend(this.cfg)) {
      console.log(`[whatsapp dry-run] ${JSON.stringify(payload).slice(0, 300)}`);
      return { dryRun: true, messages: [{ id: `dryrun.${randomUUID()}` }] };
    }
    const res = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.cfg.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = data?.error ?? {};
      throw Object.assign(new Error(`WhatsApp API ${res.status}: ${e.message ?? "request failed"}${e.code ? ` (code ${e.code})` : ""}`), { status: res.status, code: e.code, details: e });
    }
    return data;
  }

  /** Sends one engine reply (may become several WhatsApp messages). Returns the wamid(s) Meta assigned. */
  async send(to: string, out: OutboundMessage, lang: "en" | "hi" = "en"): Promise<string[]> {
    const ids: string[] = [];
    for (const m of toWhatsAppMessages(out, lang)) {
      const data = await this.post({ messaging_product: "whatsapp", recipient_type: "individual", to, ...m });
      const id = data?.messages?.[0]?.id;
      if (id) ids.push(String(id));
    }
    return ids;
  }

  async sendText(to: string, body: string): Promise<string[]> {
    return this.send(to, { text: body });
  }

  /** Blue ticks for the patient's message. */
  async markRead(messageId: string): Promise<void> {
    await this.post({ messaging_product: "whatsapp", status: "read", message_id: messageId });
  }
}

// ---------------- Channel (webhook processing, human takeover) ----------------

export interface ChannelDeps {
  engine: ConversationEngine;
  store: Store;
  config: WhatsAppConfig;
  client?: WhatsAppClient;
  fetchImpl?: FetchLike;
  now?: () => Date;
}

const contactKey = (clinicId: string, waId: string) => `${clinicId}:${waId}`;

export class WhatsAppChannel {
  readonly config: WhatsAppConfig;
  readonly client: WhatsAppClient;
  private readonly engine: ConversationEngine;
  private readonly store: Store;
  private readonly now: () => Date;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly pending = new Set<Promise<void>>();
  private readonly sentIds = new Set<string>(); // wamids we sent via the API (never treat them as staff echoes)
  private warnedPnid = false;

  constructor(deps: ChannelDeps) {
    this.config = deps.config;
    this.engine = deps.engine;
    this.store = deps.store;
    this.client = deps.client ?? new WhatsAppClient(deps.config, deps.fetchImpl);
    this.now = deps.now ?? (() => new Date());
  }

  get clinicId() {
    return this.config.clinicId;
  }

  /** Accepts a verified webhook body; work is queued per patient so their messages are handled in order. */
  accept(body: unknown): Promise<void> {
    const p = this.handlePayload(body).catch((err) => console.error("WhatsApp webhook processing error", err));
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
    return p;
  }

  /** Resolves when all accepted webhooks are fully processed (tests, graceful shutdown). */
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  async handlePayload(body: unknown): Promise<void> {
    const events = parseWebhook(body);
    const jobs: Promise<void>[] = [];
    for (const ev of events) {
      if (ev.phoneNumberId && this.config.phoneNumberId && ev.phoneNumberId !== this.config.phoneNumberId) {
        if (!this.warnedPnid) console.warn(`[whatsapp] ignoring webhook for phone_number_id ${ev.phoneNumberId} (configured: ${this.config.phoneNumberId})`);
        this.warnedPnid = true;
        continue;
      }
      if (ev.kind === "message") jobs.push(this.enqueue(ev.from, () => this.onMessage(ev)));
      else if (ev.kind === "echo") jobs.push(this.enqueue(ev.to, () => this.onEcho(ev)));
      else if (ev.kind === "status") {
        if (ev.status === "failed") console.warn(`[whatsapp] message ${ev.id} to ${ev.recipient} failed: ${JSON.stringify(ev.errors ?? "").slice(0, 300)}`);
      } else {
        // history / smb_app_state_sync / account_update etc. Logged so coexistence onboarding is visible in logs.
        console.log(`[whatsapp] webhook field "${ev.field}" received${ev.field === "account_update" ? `: ${JSON.stringify(ev.value).slice(0, 300)}` : ""}`);
      }
    }
    await Promise.all(jobs);
  }

  private enqueue(waId: string, job: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(waId) ?? Promise.resolve();
    const next = prev.then(job, job).catch((err) => console.error(`WhatsApp processing error for ${waId}`, err));
    this.queues.set(waId, next);
    void next.finally(() => {
      if (this.queues.get(waId) === next) this.queues.delete(waId);
    });
    return next;
  }

  // ---- contact / takeover state ----

  private async contact(waId: string, name?: string): Promise<WaContact> {
    const existing = await this.store.getWaContact(this.clinicId, waId);
    const iso = this.now().toISOString();
    const c: WaContact = existing ?? { id: contactKey(this.clinicId, waId), clinicId: this.clinicId, waId, name: null, enquiryId: null, pausedUntil: null, pausedBy: null, createdAt: iso, updatedAt: iso };
    if (name) c.name = name;
    return c;
  }

  isPaused(c: Pick<WaContact, "pausedUntil"> | null | undefined, at: Date = this.now()): boolean {
    return Boolean(c?.pausedUntil && Date.parse(c.pausedUntil) > at.getTime());
  }

  async pause(waId: string, minutes: number, by: WaContact["pausedBy"] = "owner"): Promise<WaContact> {
    const c = await this.contact(waId);
    const until = new Date(this.now().getTime() + Math.max(1, minutes) * 60_000);
    c.pausedUntil = until.toISOString();
    c.pausedBy = by;
    c.updatedAt = this.now().toISOString();
    await this.store.saveWaContact(c);
    return c;
  }

  async resume(waId: string): Promise<WaContact> {
    const c = await this.contact(waId);
    c.pausedUntil = null;
    c.pausedBy = null;
    c.updatedAt = this.now().toISOString();
    await this.store.saveWaContact(c);
    return c;
  }

  // ---- handlers ----

  private async onEcho(ev: Extract<WaEvent, { kind: "echo" }>) {
    if (this.sentIds.has(ev.id)) return; // our own API message
    if (!(await this.store.markProcessed(`echo:${ev.id}`))) return;
    const c = await this.contact(ev.to);
    const at = ev.at.getTime() > this.now().getTime() ? this.now() : ev.at;
    const until = new Date(this.now().getTime() + this.config.takeoverMinutes * 60_000);
    if (this.config.takeoverMinutes > 0 && (!c.pausedUntil || Date.parse(c.pausedUntil) < until.getTime())) {
      c.pausedUntil = until.toISOString();
      c.pausedBy = "staff_reply";
    }
    c.lastStaffAt = at.toISOString();
    c.lastMessage = `Staff: ${ev.text}`.slice(0, 200);
    const { enquiryId } = await this.engine.record({ channel: "whatsapp", clinicId: this.clinicId, userId: ev.to, from: "staff", text: ev.text, at, phoneHint: indianMobile(ev.to) });
    c.enquiryId = enquiryId;
    c.updatedAt = this.now().toISOString();
    await this.store.saveWaContact(c);
    console.log(`[whatsapp] staff replied to ${ev.to} from the phone app — bot paused until ${c.pausedUntil}`);
  }

  private async onMessage(ev: Extract<WaEvent, { kind: "message" }>) {
    if (ev.type === "reaction") return; // 👍 on a message: nothing to answer
    if (!(await this.store.markProcessed(`msg:${ev.id}`))) return; // Meta retry / duplicate delivery
    const clinic = getClinic(this.clinicId);
    const c = await this.contact(ev.from, ev.name);
    c.lastInboundAt = ev.at.toISOString();
    const shown = ev.text ?? describeType(ev.type);
    c.lastMessage = shown.slice(0, 200);
    const phoneHint = indianMobile(ev.from);
    const base = { channel: "whatsapp", clinicId: clinic.id, userId: ev.from, at: ev.at, profileName: ev.name, phoneHint };

    // Human takeover: staff is chatting from the phone app, so the bot stays quiet (but still logs + flags emergencies).
    if (this.isPaused(c)) {
      const { enquiryId } = await this.engine.record({ ...base, from: "patient", text: shown });
      c.enquiryId = enquiryId;
      if (ev.text && detectIntents(normalize(ev.text), clinic).includes("emergency")) await this.flagUrgent(c, ev.text, enquiryId, phoneHint);
      c.updatedAt = this.now().toISOString();
      await this.store.saveWaContact(c);
      return;
    }

    if (this.config.markRead) await this.client.markRead(ev.id).catch((err) => console.warn("[whatsapp] mark-as-read failed:", err.message));

    let replies: OutboundMessage[];
    let lang: "en" | "hi" = "en";
    if (ev.text === null) {
      const { enquiryId } = await this.engine.record({ ...base, from: "patient", text: shown });
      c.enquiryId = enquiryId;
      replies = [nonTextReply(ev.type, clinic.phone)];
      await this.engine.record({ ...base, from: "bot", text: replies[0].text });
    } else {
      replies = await this.engine.handle({ ...base, text: ev.text });
      const info = await this.engine.conversationInfo(clinic.id, "whatsapp", ev.from);
      c.enquiryId = info.enquiryId;
      lang = info.lang;
    }

    for (const r of replies) {
      try {
        const ids = await this.client.send(ev.from, r, lang);
        for (const id of ids) this.rememberSent(id);
      } catch (err: any) {
        console.error(`[whatsapp] send to ${ev.from} failed: ${err.message}`);
        break;
      }
    }
    c.lastBotAt = this.now().toISOString();
    c.updatedAt = this.now().toISOString();
    await this.store.saveWaContact(c);
  }

  private rememberSent(id: string) {
    this.sentIds.add(id);
    if (this.sentIds.size > 5000) this.sentIds.delete(this.sentIds.values().next().value as string);
  }

  private async flagUrgent(c: WaContact, text: string, enquiryId: string, phone?: string) {
    const alert: Alert = {
      id: randomUUID(), clinicId: this.clinicId, enquiryId, type: "urgent", text: `(while staff was handling the chat) ${text}`.slice(0, 500),
      name: c.name ?? null, phone: phone ?? null, status: "open", createdAt: nowIso(),
    };
    await this.store.createAlert(alert);
  }
}

function describeType(type: string): string {
  return describe({ type });
}

/** Polite reply for voice notes, photos, stickers, locations... (the engine only understands text). */
export function nonTextReply(type: string, clinicPhone: string): OutboundMessage {
  const what = type === "audio" ? "voice notes" : type === "image" ? "photos" : type === "video" ? "videos" : type === "document" ? "documents" : type === "location" ? "locations" : "this type of message";
  const whatHi = type === "audio" ? "voice note" : type === "image" ? "photo" : type === "video" ? "video" : type === "document" ? "document" : type === "location" ? "location" : "ye message";
  return {
    text: `🙏 Sorry, I can only read *text* messages — I can't open ${what} yet.\nPlease type your question (English or Hinglish), or call us on ${clinicPhone}.\n\n_Maaf kijiye, main abhi ${whatHi} nahi dekh/sun sakta. Please apna sawaal type kijiye ya ${clinicPhone} par call kijiye._`,
    quickReplies: ["Book appointment", "Timings", "Fees"],
  };
}

// ---------------- Express router ----------------

/**
 * Mount BEFORE any global express.json(): signature validation needs the exact raw bytes Meta signed.
 * Responds 200 immediately for valid requests and processes in the background (Meta retries slow/failed deliveries).
 */
export function whatsappRouter(channel: WhatsAppChannel): Router {
  const r = express.Router();
  const cfg = channel.config;

  r.get("/", (req: Request, res: Response) => {
    const mode = req.query["hub.mode"];
    const token = String(req.query["hub.verify_token"] ?? "");
    const a = Buffer.from(token);
    const b = Buffer.from(cfg.verifyToken);
    if (cfg.verifyToken && mode === "subscribe" && a.length === b.length && timingSafeEqual(a, b)) {
      res.status(200).type("text/plain").send(String(req.query["hub.challenge"] ?? ""));
      return;
    }
    res.sendStatus(403);
  });

  r.post("/", express.raw({ type: "*/*", limit: "5mb" }), (req: Request, res: Response) => {
    if (!canReceive(cfg)) {
      console.error("[whatsapp] WHATSAPP_APP_SECRET is not set — refusing unsigned webhook. See SETUP-WHATSAPP.md.");
      res.status(503).json({ error: "WhatsApp webhook not configured" });
      return;
    }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    if (!verifySignature(raw, req.get("x-hub-signature-256"), cfg.appSecret)) {
      res.status(401).json({ error: "Bad signature" });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      res.status(400).json({ error: "Invalid JSON" });
      return;
    }
    res.sendStatus(200);
    void channel.accept(body);
  });
  return r;
}
