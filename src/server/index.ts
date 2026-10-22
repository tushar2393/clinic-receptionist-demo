import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { CLINICS, DEFAULT_CLINIC_ID, getClinic, publicClinic } from "./clinics.js";
import { JsonStore } from "./storage/jsonStore.js";
import { PgStore } from "./storage/pgStore.js";
import type { ApptStatus, Store } from "./storage/types.js";
import { nowIso } from "./storage/types.js";
import { RuleEngine } from "./engine/engine.js";
import { llmProvider } from "./engine/llm.js";
import { buildSeed } from "./seed.js";
import { WhatsAppChannel, canReceive, canSend, loadWhatsAppConfig, whatsappRouter } from "./channels/whatsapp.js";
import { qrSvg } from "./qr.js";
import { localNow, isOpenNow } from "./engine/time.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PORT = Number(process.env.PORT) || 3000;
const DEFAULT_PIN = "1234";
const OWNER_PIN = (process.env.OWNER_PIN ?? "").trim() || DEFAULT_PIN;
const DATA_FILE = path.resolve(ROOT, process.env.DATA_FILE || "data/store.json");
const DATABASE_URL = (process.env.DATABASE_URL ?? "").trim();
const PUBLIC_URL = (process.env.PUBLIC_URL ?? "").trim().replace(/\/$/, "");

const store: Store = DATABASE_URL ? new PgStore(DATABASE_URL) : new JsonStore(DATA_FILE);
const engine = new RuleEngine(store);
const waConfig = loadWhatsAppConfig();
const whatsapp = new WhatsAppChannel({ engine, store, config: waConfig });
/** WhatsApp is "live" once Meta can reach us (app secret) and we can reply (token + phone number id). */
const WA_LIVE = canReceive(waConfig) && canSend(waConfig);
const flag = (k: string) => ["1", "true", "yes"].includes((process.env[k] ?? "").trim().toLowerCase());
// A real clinic on WhatsApp should not get fake demo patients or a "Reset demo" button that wipes real bookings.
const SEED_DEMO = (id: string) => !(WA_LIVE && id === waConfig.clinicId) || flag("SEED_DEMO_DATA");
const RESET_ALLOWED = (id: string) => !(WA_LIVE && id === waConfig.clinicId) || flag("ALLOW_DEMO_RESET");
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN"); // landing page embeds chat + owner view
  next();
});
// WhatsApp webhook goes BEFORE express.json(): the signature check needs the raw body.
app.use("/webhook/whatsapp", whatsappRouter(whatsapp));
app.use(express.json({ limit: "50kb" }));

// ---- tiny in-memory rate limiter ----
const hits = new Map<string, number[]>();
function rateLimit(max: number, windowMs: number, keyOf: (req: Request) => string = (req) => req.ip ?? "?") {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.path}:${keyOf(req)}`;
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    recent.push(now);
    hits.set(key, recent);
    if (recent.length > max) {
      res.status(429).json({ error: "Too many requests. Please slow down." });
      return;
    }
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (!v.some((t) => now - t < 120_000)) hits.delete(k);
}, 60_000).unref();

const clinicOf = (req: Request) => getClinic(req.query.clinic ?? req.body?.clinic);

async function ensureSeeded(clinicId: string) {
  if (SEED_DEMO(clinicId) && !(await store.hasData(clinicId))) await store.reset(clinicId, buildSeed(getClinic(clinicId)));
}

const waStatus = () => ({
  clinicId: waConfig.clinicId,
  receiving: canReceive(waConfig), // app secret set -> signed webhooks accepted
  sending: canSend(waConfig), // token + phone number id set -> real replies (else dry-run logs)
  verifyTokenSet: Boolean(waConfig.verifyToken),
  graphVersion: waConfig.graphVersion,
  takeoverMinutes: waConfig.takeoverMinutes,
});

// ---- health & config ----
const health = (_req: Request, res: Response) =>
  res.json({ ok: true, storage: store.kind, llm: llmProvider()?.name ?? null, whatsapp: { live: WA_LIVE, receiving: canReceive(waConfig), sending: canSend(waConfig), clinic: waConfig.clinicId } });
app.get("/healthz", health);
app.get("/api/health", health);

app.get("/api/config", (req, res) => {
  const clinic = clinicOf(req);
  const base = PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
  res.setHeader("Cache-Control", "no-store");
  res.json({
    clinic: { ...publicClinic(clinic), openNow: isOpenNow(clinic, localNow()) },
    clinics: Object.values(CLINICS).map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
    defaultClinic: DEFAULT_CLINIC_ID,
    demoPin: OWNER_PIN === DEFAULT_PIN ? DEFAULT_PIN : null, // only reveal the PIN while it is the public demo default
    llm: llmProvider()?.name ?? null,
    storage: store.kind,
    chatUrl: `${base}/chat?clinic=${clinic.id}`,
  });
});

app.get("/api/qr.svg", (req, res) => {
  const text = String(req.query.text ?? "");
  if (!/^https?:\/\/\S{1,300}$/.test(text)) {
    res.status(400).send("Bad text");
    return;
  }
  res.setHeader("Content-Type", "image/svg+xml");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(qrSvg(text));
});

// ---- patient chat (web channel) ----
function sessionId(req: Request): string | null {
  const id = String(req.body?.sessionId ?? "");
  return /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : null;
}

app.post("/api/chat/start", rateLimit(60, 60_000), async (req, res, next) => {
  try {
    const sid = sessionId(req);
    if (!sid) return void res.status(400).json({ error: "sessionId required" });
    const clinic = clinicOf(req);
    await ensureSeeded(clinic.id);
    res.json({ replies: await engine.start(clinic.id, "web", sid) });
  } catch (err) {
    next(err);
  }
});

// Per-IP cap (generous: a whole meeting room may share one Wi-Fi IP) plus a per-conversation cap.
app.post("/api/chat", rateLimit(240, 60_000), rateLimit(30, 60_000, (req) => `sid:${String(req.body?.sessionId ?? "")}`), async (req, res, next) => {
  try {
    const sid = sessionId(req);
    const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, 1000) : "";
    if (!sid || !text) return void res.status(400).json({ error: "sessionId and text required" });
    const clinic = clinicOf(req);
    await ensureSeeded(clinic.id);
    const replies = await engine.handle({ channel: "web", clinicId: clinic.id, userId: sid, text });
    res.json({ replies });
  } catch (err) {
    next(err);
  }
});


// ---- owner dashboard API (PIN protected) ----
function pinOk(given: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(OWNER_PIN);
  return a.length === b.length && timingSafeEqual(a, b);
}
function requireOwner(req: Request, res: Response, next: NextFunction) {
  const given = String(req.headers["x-owner-pin"] ?? req.body?.pin ?? "");
  if (!given || !pinOk(given)) {
    res.status(401).json({ error: "Wrong PIN" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  next();
}

app.post("/api/owner/login", rateLimit(10, 60_000), requireOwner, (_req, res) => res.json({ ok: true }));

app.get("/api/owner/summary", requireOwner, async (req, res, next) => {
  try {
    const clinic = clinicOf(req);
    await ensureSeeded(clinic.id);
    const now = localNow();
    const [appts, enquiries, alerts, waContacts] = await Promise.all([
      store.listAppointments(clinic.id), store.listEnquiries(clinic.id), store.listAlerts(clinic.id), store.listWaContacts(clinic.id),
    ]);
    const byTime = (a: { date: string; time: string }, b: { date: string; time: string }) => (a.date + a.time).localeCompare(b.date + b.time);
    const weekAgo = Date.now() - 7 * 86_400_000;
    const recentEnq = enquiries.filter((e) => Date.parse(e.createdAt) >= weekAgo);
    res.json({
      clinic: { ...publicClinic(clinic), openNow: isOpenNow(clinic, now) },
      today: now.date,
      nowMinutes: now.minutes,
      stats: {
        enquiriesHandled: recentEnq.length,
        bookingsMade: appts.filter((a) => (a.source === "chat" || a.source === "whatsapp") && Date.parse(a.createdAt) >= weekAgo).length,
        afterHoursAnswered: recentEnq.filter((e) => e.afterHours).length,
        urgentOpen: alerts.filter((a) => a.type === "urgent" && a.status === "open").length,
        handoffOpen: alerts.filter((a) => a.type === "handoff" && a.status === "open").length,
        todayCount: appts.filter((a) => a.date === now.date && a.status !== "cancelled").length,
      },
      todayAppointments: appts.filter((a) => a.date === now.date).sort(byTime),
      upcomingAppointments: appts.filter((a) => a.date > now.date && a.status === "booked").sort(byTime).slice(0, 30),
      enquiries: enquiries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 30),
      alerts: alerts.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      whatsapp: {
        ...waStatus(),
        thisClinic: clinic.id === waConfig.clinicId,
        resetAllowed: RESET_ALLOWED(clinic.id),
        contacts: waContacts
          .sort((a, b) => (b.lastInboundAt ?? b.updatedAt).localeCompare(a.lastInboundAt ?? a.updatedAt))
          .slice(0, 50)
          .map((c) => ({ ...c, paused: whatsapp.isPaused(c) })),
      },
    });
  } catch (err) {
    next(err);
  }
});

const APPT_STATUSES: ApptStatus[] = ["booked", "done", "cancelled"];
app.post("/api/owner/appointments/:id", requireOwner, async (req, res, next) => {
  try {
    const status = req.body?.status as ApptStatus;
    if (!APPT_STATUSES.includes(status)) return void res.status(400).json({ error: `status must be one of ${APPT_STATUSES.join(", ")}` });
    const r = await store.updateAppointment(clinicOf(req).id, String(req.params.id), { status });
    if (!r.ok) return void res.status(r.reason === "not_found" ? 404 : 409).json({ error: r.reason === "not_found" ? "Not found" : "That slot is taken by another booking" });
    res.json({ ok: true, appointment: r.appointment });
  } catch (err) {
    next(err);
  }
});

app.post("/api/owner/alerts/:id", requireOwner, async (req, res, next) => {
  try {
    const status = req.body?.status === "open" ? "open" : "resolved";
    const a = await store.updateAlert(clinicOf(req).id, String(req.params.id), { status, resolvedAt: status === "resolved" ? nowIso() : null });
    if (!a) return void res.status(404).json({ error: "Not found" });
    res.json({ ok: true, alert: a });
  } catch (err) {
    next(err);
  }
});

// Human takeover toggle per WhatsApp patient: pause the bot (staff is replying from the phone) or resume it.
const WA_ID = /^[0-9A-Za-z._-]{5,40}$/;
app.post("/api/owner/whatsapp/:waId/pause", requireOwner, async (req, res, next) => {
  try {
    const waId = String(req.params.waId);
    if (!WA_ID.test(waId)) return void res.status(400).json({ error: "Bad WhatsApp id" });
    if (clinicOf(req).id !== waConfig.clinicId) return void res.status(400).json({ error: "WhatsApp is connected to another clinic" });
    const minutes = Math.min(7 * 24 * 60, Math.max(1, Number(req.body?.minutes) || 24 * 60));
    res.json({ ok: true, contact: await whatsapp.pause(waId, minutes, "owner") });
  } catch (err) {
    next(err);
  }
});
app.post("/api/owner/whatsapp/:waId/resume", requireOwner, async (req, res, next) => {
  try {
    const waId = String(req.params.waId);
    if (!WA_ID.test(waId)) return void res.status(400).json({ error: "Bad WhatsApp id" });
    if (clinicOf(req).id !== waConfig.clinicId) return void res.status(400).json({ error: "WhatsApp is connected to another clinic" });
    res.json({ ok: true, contact: await whatsapp.resume(waId) });
  } catch (err) {
    next(err);
  }
});

// "Reset demo": reload fresh sample data for one clinic (or all with ?clinic=all).
app.post("/api/demo/reset", rateLimit(10, 60_000), requireOwner, async (req, res, next) => {
  try {
    const ids = (req.query.clinic === "all" || req.body?.clinic === "all" ? Object.keys(CLINICS) : [clinicOf(req).id]).filter(RESET_ALLOWED);
    if (!ids.length) return void res.status(403).json({ error: "Reset is disabled for the clinic connected to real WhatsApp (set ALLOW_DEMO_RESET=1 to override)." });
    for (const id of ids) {
      await store.reset(id, buildSeed(getClinic(id)));
      engine.resetSessions(id);
    }
    res.json({ ok: true, reset: ids });
  } catch (err) {
    next(err);
  }
});

// ---- static frontend ----
const page = (file: string) => (_req: Request, res: Response) => res.sendFile(path.join(ROOT, "public", file));
app.get("/", page("index.html"));
app.get("/chat", page("chat.html"));
app.get("/owner", page("owner.html"));
app.use(express.static(path.join(ROOT, "public"), { extensions: ["html"], maxAge: 0 }));
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));
app.use((_req, res) => res.redirect("/"));

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === "entity.parse.failed") return void res.status(400).json({ error: "Invalid JSON body." });
  if (err?.type === "entity.too.large") return void res.status(413).json({ error: "Request too large." });
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

await store.init();
for (const id of Object.keys(CLINICS)) await ensureSeeded(id);
if (store.kind === "json" && process.env.RENDER) {
  console.warn("NOTE: DATABASE_URL not set — using the JSON file on Render's ephemeral disk (fine for demos; data resets on restart).");
}
const server = app.listen(PORT, "0.0.0.0", () => {
  const llm = llmProvider();
  console.log(`Clinic receptionist demo on http://localhost:${PORT}  (default clinic: ${DEFAULT_CLINIC_ID})`);
  console.log(`WhatsApp: ${WA_LIVE ? `LIVE for clinic "${waConfig.clinicId}" (Graph ${waConfig.graphVersion}, human takeover ${waConfig.takeoverMinutes} min)` : canReceive(waConfig) ? "webhooks accepted, DRY-RUN replies (set WHATSAPP_TOKEN + WHATSAPP_PHONE_NUMBER_ID)" : "not configured (demo /chat only)"}`);
  console.log(`Storage: ${store.kind === "postgres" ? "Postgres (DATABASE_URL)" : `JSON file ${DATA_FILE}`} | Replies: ${llm ? `LLM (${llm.name}, ${llm.model}) + rule engine` : "built-in rule engine (no LLM key)"} | Owner PIN: ${OWNER_PIN === DEFAULT_PIN ? "1234 (demo default)" : "custom"}`);
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    server.close(() => void whatsapp.drain().then(() => store.close()).finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
