// WhatsApp Cloud API integration tests (no network: the Graph API is a mock fetch).
//   npm run build && node scripts/test-whatsapp.mjs
// Optional: BASE=http://localhost:3311 WA_SECRET=... also runs HTTP checks against a running server
// (scripts/run-tests.mjs starts one for you).
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { JsonStore } from "../dist/server/storage/jsonStore.js";
import { RuleEngine } from "../dist/server/engine/engine.js";
import {
  WhatsAppChannel, WhatsAppClient, loadWhatsAppConfig, messageText, nonTextReply, parseWebhook, signBody,
  toWhatsAppMessages, verifySignature, whatsappRouter, indianMobile, DEFAULT_GRAPH_VERSION,
} from "../dist/server/channels/whatsapp.js";

process.env.LLM_DISABLED = "1"; // deterministic rule engine
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 500).replace(/\n/g, "\n      ")}` : ""}`); }
}

const SECRET = "test-app-secret";
const VERIFY = "verify-me-123";
const PNID = "106540352242922";
const BIZ = "919800000000";
const PATIENT = "919876543210";
const tmp = mkdtempSync(path.join(tmpdir(), "wa-test-"));
const quiet = { log: console.log, warn: console.warn };

function cfg(extra = {}) {
  return loadWhatsAppConfig({
    WHATSAPP_TOKEN: "EAAG-test-token", WHATSAPP_PHONE_NUMBER_ID: PNID, WHATSAPP_VERIFY_TOKEN: VERIFY, WHATSAPP_APP_SECRET: SECRET,
    CLINIC_ID: "dental", WHATSAPP_HUMAN_TAKEOVER_MINUTES: "30", ...extra,
  });
}

/** Mock Graph API: records every call, returns a fresh wamid. */
function mockFetch({ failWith } = {}) {
  const calls = [];
  let n = 0;
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (failWith && body.type) return { ok: false, status: failWith, json: async () => ({ error: { message: "Re-engagement message", code: 131047 } }) };
    return { ok: true, status: 200, json: async () => (body.status === "read" ? { success: true } : { messaging_product: "whatsapp", contacts: [{ wa_id: body.to }], messages: [{ id: `wamid.SENT${++n}` }] }) };
  };
  fn.calls = calls;
  fn.sends = () => calls.filter((c) => c.body.type);
  fn.reads = () => calls.filter((c) => c.body.status === "read");
  return fn;
}

let seq = 0;
const wamid = () => `wamid.IN${Date.now().toString(36)}${(seq++).toString(36)}`;
function inbound(msg, { from = PATIENT, name = "Rahul Patil", pnid = PNID } = {}) {
  const m = { from, id: msg.id ?? wamid(), timestamp: String(Math.floor(Date.now() / 1000)), ...msg };
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "WABA1", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { display_phone_number: BIZ, phone_number_id: pnid },
      contacts: [{ profile: { name }, wa_id: from }], messages: [m],
    } }] }],
  };
}
const text = (body, opts) => inbound({ type: "text", text: { body } }, opts);
function echo(body, { to = PATIENT, id = `wamid.ECHO${seq++}` } = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "WABA1", changes: [{ field: "smb_message_echoes", value: {
      messaging_product: "whatsapp", metadata: { display_phone_number: BIZ, phone_number_id: PNID },
      message_echoes: [{ from: BIZ, to, id, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }],
    } }] }],
  };
}

async function setup(name, cfgExtra = {}, fetchOpts = {}) {
  const store = new JsonStore(path.join(tmp, `${name}.json`));
  await store.init();
  const engine = new RuleEngine(store);
  const fetch = mockFetch(fetchOpts);
  const channel = new WhatsAppChannel({ engine, store, config: cfg(cfgExtra), fetchImpl: fetch });
  return { store, engine, fetch, channel };
}
const sentTexts = (fetch) => fetch.sends().map((c) => c.body.text?.body ?? c.body.interactive?.body?.text ?? "").join("\n---\n");

async function main() {
  console.log("# Config");
  {
    const c = loadWhatsAppConfig({ CLINIC_ID: "general" });
    check("defaults: Graph version is current (" + DEFAULT_GRAPH_VERSION + ")", c.graphVersion === DEFAULT_GRAPH_VERSION);
    check("WHATSAPP_GRAPH_VERSION override (adds 'v')", loadWhatsAppConfig({ WHATSAPP_GRAPH_VERSION: "25.0" }).graphVersion === "v25.0");
    check("CLINIC_ID picks the clinic config", c.clinicId === "general");
    check("unknown CLINIC_ID falls back to default clinic", loadWhatsAppConfig({ CLINIC_ID: "nope" }).clinicId === "dental");
    check("takeover minutes default 30, configurable", c.takeoverMinutes === 30 && loadWhatsAppConfig({ WHATSAPP_HUMAN_TAKEOVER_MINUTES: "45" }).takeoverMinutes === 45);
    check("indianMobile(9198...) -> 10 digits", indianMobile("919876543210") === "9876543210" && indianMobile("14155550100") === undefined);
  }

  console.log("\n# Signature (X-Hub-Signature-256)");
  {
    const raw = Buffer.from(JSON.stringify(text("hello")));
    const sig = signBody(raw, SECRET);
    check("valid signature accepted", verifySignature(raw, sig, SECRET));
    check("tampered body rejected", !verifySignature(Buffer.concat([raw, Buffer.from(" ")]), sig, SECRET));
    check("wrong secret rejected", !verifySignature(raw, signBody(raw, "other"), SECRET));
    check("missing header rejected", !verifySignature(raw, undefined, SECRET));
    check("header without sha256= prefix rejected", !verifySignature(raw, sig.slice(7), SECRET));
    check("garbage hex rejected (no throw)", !verifySignature(raw, "sha256=zz", SECRET));
    check("empty secret never validates", !verifySignature(raw, signBody(raw, ""), ""));
  }

  console.log("\n# Webhook parsing");
  {
    const t = parseWebhook(text("What are your timings?"));
    check("text message parsed", t.length === 1 && t[0].kind === "message" && t[0].text === "What are your timings?" && t[0].from === PATIENT && t[0].name === "Rahul Patil" && t[0].phoneNumberId === PNID, JSON.stringify(t));
    const btn = parseWebhook(inbound({ type: "interactive", interactive: { type: "button_reply", button_reply: { id: "✅ Yes, confirm", title: "✅ Yes, confirm" } } }));
    check("button reply -> option text (id)", btn[0].text === "✅ Yes, confirm");
    const list = parseWebhook(inbound({ type: "interactive", interactive: { type: "list_reply", list_reply: { id: "Teeth cleaning & polishing", title: "Teeth cleaning & polis…" } } }));
    check("list reply uses full id, not truncated title", list[0].text === "Teeth cleaning & polishing");
    check("template quick-reply button", messageText({ type: "button", button: { text: "Confirm", payload: "C" } }) === "Confirm");
    check("image with caption -> caption", parseWebhook(inbound({ type: "image", image: { id: "1", caption: "is this a cavity?" } }))[0].text === "is this a cavity?");
    const audio = parseWebhook(inbound({ type: "audio", audio: { id: "1", voice: true } }));
    check("voice note -> non-text (text null)", audio[0].kind === "message" && audio[0].text === null && audio[0].type === "audio");
    check("system message ignored", parseWebhook(inbound({ type: "system", system: { body: "changed number" } })).length === 0);
    const e = parseWebhook(echo("Hi Rahul, Dr. Sharma here"));
    check("smb_message_echoes parsed (to = patient)", e.length === 1 && e[0].kind === "echo" && e[0].to === PATIENT && e[0].text === "Hi Rahul, Dr. Sharma here", JSON.stringify(e));
    const st = parseWebhook({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: PNID }, statuses: [{ id: "wamid.X", status: "delivered", recipient_id: PATIENT }] } }] }] });
    check("status webhook parsed as status", st.length === 1 && st[0].kind === "status" && st[0].status === "delivered");
    const oth = parseWebhook({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "history", value: { history: [] } }] }] });
    check("history/other fields surfaced as 'other'", oth[0]?.kind === "other" && oth[0].field === "history");
    check("non-WhatsApp object ignored", parseWebhook({ object: "page", entry: [] }).length === 0 && parseWebhook(null).length === 0);
  }

  console.log("\n# Outbound formatting");
  {
    const plain = toWhatsAppMessages({ text: "Hello" });
    check("plain text message", plain.length === 1 && plain[0].type === "text" && plain[0].text.body === "Hello");
    const b = toWhatsAppMessages({ text: "Shall I book it?", quickReplies: ["✅ Yes, confirm", "Change time", "Change date"] });
    check("<=3 short chips -> reply buttons", b.length === 1 && b[0].interactive.type === "button" && b[0].interactive.action.buttons.length === 3 && b[0].interactive.action.buttons[0].reply.id === "✅ Yes, confirm");
    const l = toWhatsAppMessages({ text: "Pick a slot", quickReplies: ["10:00 AM", "10:30 AM", "11:00 AM", "11:30 AM", "Root canal treatment consultation"] });
    const rows = l[0].interactive?.action?.sections?.[0]?.rows ?? [];
    check(">3 chips -> list message", l[0].interactive?.type === "list" && rows.length === 5);
    check("list row titles <= 24 chars, full text kept in id", rows.every((r) => Array.from(r.title).length <= 24) && rows[4].id === "Root canal treatment consultation");
    const long = toWhatsAppMessages({ text: "x".repeat(1500), quickReplies: ["Yes", "No"] });
    check("long body + buttons -> text then short interactive body", long.length === 2 && long[0].type === "text" && long[1].interactive.body.text.length < 100);
    check("very long text split under 4096", toWhatsAppMessages({ text: "line\n".repeat(1500) }).every((m) => m.text.body.length <= 4096));
  }

  console.log("\n# Send via Graph API (mock fetch)");
  {
    const fetch = mockFetch();
    const client = new WhatsAppClient(cfg({ WHATSAPP_GRAPH_VERSION: "v26.0" }), fetch);
    const ids = await client.send(PATIENT, { text: "Hi!", quickReplies: ["Book", "Fees"] });
    const call = fetch.calls[0];
    check("POST https://graph.facebook.com/v26.0/{phone-number-id}/messages", call.url === `https://graph.facebook.com/v26.0/${PNID}/messages`, call.url);
    check("Bearer token header", call.headers.Authorization === "Bearer EAAG-test-token");
    check("payload: messaging_product, to, interactive", call.body.messaging_product === "whatsapp" && call.body.to === PATIENT && call.body.type === "interactive");
    check("returns wamid", ids[0] === "wamid.SENT1");
    await client.markRead("wamid.ABC");
    check("mark read payload", JSON.stringify(fetch.calls[1].body) === JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: "wamid.ABC" }));
    const bad = new WhatsAppClient(cfg(), mockFetch({ failWith: 400 }));
    let err = null;
    try { await bad.send(PATIENT, { text: "x" }); } catch (e) { err = e; }
    check("Graph API error surfaces code", err && err.code === 131047 && /400/.test(err.message));
    const dry = new WhatsAppClient(loadWhatsAppConfig({}), mockFetch());
    console.log = () => {};
    const dryIds = await dry.send(PATIENT, { text: "dry" });
    console.log = quiet.log;
    check("no token -> dry-run (no HTTP call)", dryIds[0]?.startsWith("dryrun."));
  }

  console.log("\n# Webhook HTTP endpoint (GET verify, POST signature)");
  {
    const { channel, fetch } = await setup("http");
    const app = express();
    app.use("/webhook/whatsapp", whatsappRouter(channel));
    const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}/webhook/whatsapp`;
    const g = await globalThis.fetch(`${base}?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=1158201444`);
    check("GET verify with right token -> 200 + challenge", g.status === 200 && (await g.text()) === "1158201444");
    check("GET verify with wrong token -> 403", (await globalThis.fetch(`${base}?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`)).status === 403);
    check("GET verify with wrong mode -> 403", (await globalThis.fetch(`${base}?hub.mode=unsubscribe&hub.verify_token=${VERIFY}&hub.challenge=1`)).status === 403);
    const raw = JSON.stringify(text("What are your timings?"));
    const post = (body, sig) => globalThis.fetch(base, { method: "POST", headers: { "content-type": "application/json", ...(sig ? { "x-hub-signature-256": sig } : {}) }, body });
    check("POST without signature -> 401", (await post(raw)).status === 401);
    check("POST with bad signature -> 401", (await post(raw, signBody(raw, "wrong"))).status === 401);
    check("unsigned/bad POSTs triggered no sends", fetch.calls.length === 0);
    const ok = await post(raw, signBody(raw, SECRET));
    check("POST with valid signature -> 200", ok.status === 200);
    await channel.drain();
    check("valid POST -> reply sent with timings", /10:00 AM/.test(sentTexts(fetch)), sentTexts(fetch));
    check("valid POST -> message marked read", fetch.reads().length === 1);
    const big = JSON.stringify({ ...text("hi"), pad: "x".repeat(200_000) });
    check("large (history-sized) payload accepted (>50kb)", (await post(big, signBody(big, SECRET))).status === 200);
    await channel.drain();
    const noSecret = new WhatsAppChannel({ engine: channel["engine"], store: channel["store"], config: loadWhatsAppConfig({ WHATSAPP_VERIFY_TOKEN: VERIFY }), fetchImpl: mockFetch() });
    const app2 = express(); app2.use("/w", whatsappRouter(noSecret));
    const s2 = await new Promise((r) => { const s = app2.listen(0, () => r(s)); });
    console.error = () => {};
    const r2 = await globalThis.fetch(`http://127.0.0.1:${s2.address().port}/w`, { method: "POST", body: raw, headers: { "content-type": "application/json" } });
    console.error = quiet.err;
    check("no WHATSAPP_APP_SECRET -> webhook refused (503)", r2.status === 503);
    server.close(); s2.close();
  }

  console.log("\n# Conversation over WhatsApp: dedupe, booking, non-text");
  {
    const { channel, fetch, store } = await setup("convo");
    const p = text("Hi");
    await channel.accept(p);
    const first = fetch.sends().length;
    check("greeting answered", first >= 1 && /Sharma Dental/i.test(sentTexts(fetch)), sentTexts(fetch));
    await channel.accept(p); // Meta retry: same message id
    await channel.accept(JSON.parse(JSON.stringify(p)));
    check("duplicate message id -> processed once", fetch.sends().length === first, `${fetch.sends().length} vs ${first}`);

    fetch.calls.length = 0;
    await channel.accept(inbound({ type: "audio", audio: { id: "media1", voice: true } }));
    check("voice note -> polite text-only reply", /only read \*text\*/.test(sentTexts(fetch)) && /voice notes/.test(sentTexts(fetch)), sentTexts(fetch));
    fetch.calls.length = 0;
    await channel.accept(inbound({ type: "reaction", reaction: { message_id: "x", emoji: "👍" } }));
    check("reaction -> no reply", fetch.sends().length === 0);

    // Book an appointment end-to-end via WhatsApp (phone number comes from WhatsApp itself).
    const say = async (t) => { fetch.calls.length = 0; await channel.accept(text(t)); return sentTexts(fetch); };
    const istTomorrow = new Date(Date.now() + 5.5 * 3600_000 + 86_400_000);
    const isSunday = istTomorrow.getUTCDay() === 0;
    let r = await say(isSunday ? "I want to book an appointment day after tomorrow at 11 am" : "I want to book an appointment tomorrow at 11 am");
    if (/What is the visit for/i.test(r) === false && /slot|time/i.test(r)) r = await say("11:00 AM");
    if (/visit for/i.test(r)) r = await say("Teeth cleaning");
    if (/name/i.test(r)) r = await say("Rahul Patil");
    check("booking reaches confirmation with WhatsApp number pre-filled (98765 43210)", /confirm/i.test(r) && /98765\s?43210/.test(r), r);
    r = await say("✅ Yes, confirm");
    check("booking confirmed over WhatsApp", /Appointment confirmed/i.test(r), r);
    const appts = (await store.listAppointments("dental")).filter((a) => a.source === "whatsapp");
    check("appointment stored with source=whatsapp and patient phone", appts.length === 1 && appts[0].phone === "9876543210" && appts[0].name === "Rahul Patil", JSON.stringify(appts));
    const contacts = await store.listWaContacts("dental");
    check("WhatsApp contact saved with profile name + enquiry link", contacts.length === 1 && contacts[0].name === "Rahul Patil" && contacts[0].enquiryId, JSON.stringify(contacts));
    const enq = await store.getEnquiry("dental", contacts[0].enquiryId);
    check("enquiry is channel=whatsapp, booked, transcript logged", enq.channel === "whatsapp" && enq.booked && enq.transcript.length > 6);

    // Conversation state persisted: a fresh engine (= server restart) continues mid-flow.
    fetch.calls.length = 0;
    await channel.accept(text("book appointment for root canal"));
    const engine2 = new RuleEngine(store);
    const channel2 = new WhatsAppChannel({ engine: engine2, store, config: cfg(), fetchImpl: fetch });
    fetch.calls.length = 0;
    await channel2.accept(text(isSunday ? "day after tomorrow" : "tomorrow"));
    const after = sentTexts(fetch);
    check("conversation state survives restart (still in booking flow)", !/Namaste|How can I help/i.test(after) && /(slot|time|AM|PM|name|visit)/i.test(after), after);
  }

  console.log("\n# Coexistence: staff replies from the phone app -> bot pauses (human takeover)");
  {
    let now = new Date();
    const { channel, fetch, store, engine } = await setup("echo");
    channel["now"] = () => now; // controllable clock
    const OTHER = "919812345678";
    await channel.accept(text("Hi"));
    fetch.calls.length = 0;
    console.log = () => {};
    await channel.accept(echo("Hi Rahul, this is Dr. Sharma. I'll handle your query personally."));
    console.log = quiet.log;
    let c = await store.getWaContact("dental", PATIENT);
    check("echo -> contact paused for 30 min", c && channel.isPaused(c) && Math.round((Date.parse(c.pausedUntil) - now.getTime()) / 60000) === 30 && c.pausedBy === "staff_reply", JSON.stringify(c));
    check("echo -> bot sends nothing", fetch.sends().length === 0);
    await channel.accept(text("Ok doctor, what are the timings?"));
    check("patient message while paused -> no bot reply, not marked read", fetch.calls.length === 0);
    const enq = await store.getEnquiry("dental", (await store.getWaContact("dental", PATIENT)).enquiryId);
    const tr = enq.transcript.map((m) => `${m.from}:${m.text}`).join(" | ");
    check("transcript shows staff message + patient message", /staff:Hi Rahul, this is Dr\. Sharma/.test(tr) && /patient:Ok doctor, what are the timings\?/.test(tr), tr);
    await channel.accept(text("severe pain and swelling, bleeding a lot"));
    const urgent = (await store.listAlerts("dental")).filter((a) => a.type === "urgent" && /while staff was handling/.test(a.text));
    check("emergency while paused -> urgent flag on dashboard (still no bot reply)", urgent.length === 1 && fetch.sends().length === 0, JSON.stringify(urgent));
    await channel.accept(text("What are your timings?", { from: OTHER, name: "Priya" }));
    check("other patients still get bot replies", fetch.sends().some((s) => s.body.to === OTHER));
    fetch.calls.length = 0;
    now = new Date(now.getTime() + 31 * 60_000);
    await channel.accept(text("What are your timings?"));
    check("after 30 min the bot resumes automatically", /10:00 AM/.test(sentTexts(fetch)), sentTexts(fetch));

    fetch.calls.length = 0;
    await channel.pause(PATIENT, 60, "owner");
    await channel.accept(text("fees?"));
    check("owner 'pause bot' toggle silences bot", fetch.sends().length === 0);
    await channel.resume(PATIENT);
    await channel.accept(text("fees?"));
    check("owner 'resume bot' toggle -> bot replies again", /₹/.test(sentTexts(fetch)), sentTexts(fetch));

    // An echo of a message the bot itself sent must not pause the bot.
    const ourId = fetch.sends().length ? "wamid.SENT" + fetch.calls.filter((x) => x.body.type).length : null;
    const before = await store.getWaContact("dental", PATIENT);
    await channel.accept(echo("bot text", { id: [...channel["sentIds"]].pop() }));
    const afterC = await store.getWaContact("dental", PATIENT);
    check("echo of our own API message does not pause", ourId && !channel.isPaused(afterC) && afterC.pausedUntil === before.pausedUntil);
    console.log = () => {};
    const dup = echo("staff again", { id: "wamid.ECHO-DUP" });
    await channel.accept(dup); await channel.accept(dup);
    console.log = quiet.log;
    const e2 = await store.getEnquiry("dental", afterC.enquiryId);
    check("duplicate echo logged once", e2.transcript.filter((m) => m.text === "staff again").length === 1);
    check("WHATSAPP_HUMAN_TAKEOVER_MINUTES=0 disables auto-pause", await (async () => {
      const s = await setup("nopause", { WHATSAPP_HUMAN_TAKEOVER_MINUTES: "0" });
      console.log = () => {};
      await s.channel.accept(echo("hello"));
      console.log = quiet.log;
      return !s.channel.isPaused(await s.store.getWaContact("dental", PATIENT));
    })());
    void engine;
  }

  console.log("\n# Robustness");
  {
    const { channel, fetch } = await setup("robust", {}, { failWith: 400 });
    console.error = () => {};
    await channel.accept(text("Hi"));
    console.error = quiet.err;
    check("Graph API send failure doesn't crash processing", fetch.sends().length >= 1);
    const s2 = await setup("pnid");
    console.warn = () => {};
    await s2.channel.accept(text("Hi", { pnid: "999" }));
    console.warn = quiet.warn;
    check("webhook for a different phone_number_id ignored", s2.fetch.calls.length === 0);
    check("nonTextReply mentions clinic phone", /\+91 98220 12345/.test(nonTextReply("image", "+91 98220 12345").text));
  }

  // ---- Optional: against a running server (owner dashboard API) ----
  if (process.env.BASE && process.env.WA_SECRET) {
    const BASE = process.env.BASE;
    const PIN = process.env.OWNER_PIN || "1234";
    console.log(`\n# Running server ${BASE}: webhook -> owner dashboard -> pause/resume`);
    const raw = JSON.stringify(text("Hi, what are your fees?", { from: "919811112222", name: "Server Test" }));
    const r = await globalThis.fetch(`${BASE}/webhook/whatsapp`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signBody(raw, process.env.WA_SECRET) }, body: raw });
    check("server accepts signed webhook", r.status === 200);
    const unsigned = await globalThis.fetch(`${BASE}/webhook/whatsapp`, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    check("server rejects unsigned webhook", unsigned.status === 401);
    const v = await globalThis.fetch(`${BASE}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(process.env.WA_VERIFY || "")}&hub.challenge=42`);
    check("server GET verification", v.status === 200 && (await v.text()) === "42");
    let sum;
    for (let i = 0; i < 20; i++) {
      sum = await (await globalThis.fetch(`${BASE}/api/owner/summary?clinic=dental`, { headers: { "x-owner-pin": PIN } })).json();
      if (sum.whatsapp?.contacts?.some((c) => c.waId === "919811112222")) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    const wc = sum.whatsapp.contacts.find((c) => c.waId === "919811112222");
    check("dashboard summary lists the WhatsApp patient", wc && wc.name === "Server Test" && wc.paused === false, JSON.stringify(sum.whatsapp).slice(0, 300));
    check("dashboard shows the WhatsApp enquiry", sum.enquiries.some((e) => e.channel === "whatsapp" && e.userId === "919811112222"));
    const post = (p, body = {}) => globalThis.fetch(`${BASE}${p}?clinic=dental`, { method: "POST", headers: { "content-type": "application/json", "x-owner-pin": PIN }, body: JSON.stringify(body) });
    check("pause endpoint requires PIN", (await globalThis.fetch(`${BASE}/api/owner/whatsapp/919811112222/pause?clinic=dental`, { method: "POST" })).status === 401);
    const pz = await (await post("/api/owner/whatsapp/919811112222/pause", { minutes: 60 })).json();
    check("pause endpoint -> paused", pz.ok && Date.parse(pz.contact.pausedUntil) > Date.now() + 50 * 60_000);
    const s2 = await (await globalThis.fetch(`${BASE}/api/owner/summary?clinic=dental`, { headers: { "x-owner-pin": PIN } })).json();
    check("summary reflects paused", s2.whatsapp.contacts.find((c) => c.waId === "919811112222")?.paused === true);
    const rs = await (await post("/api/owner/whatsapp/919811112222/resume")).json();
    check("resume endpoint -> active", rs.ok && rs.contact.pausedUntil === null);
    check("bad id rejected", (await post("/api/owner/whatsapp/<x>/pause")).status === 400 || (await post("/api/owner/whatsapp/%3Cx%3E/pause")).status === 400);
    const h = await (await globalThis.fetch(`${BASE}/healthz`)).json();
    check("healthz reports WhatsApp status", h.whatsapp && h.whatsapp.receiving === true);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  rmSync(tmp, { recursive: true, force: true });
  if (fail) {
    console.log("Failures:\n - " + failures.join("\n - "));
    process.exit(1);
  }
}
quiet.err = console.error;
main().catch((e) => { console.error(e); process.exit(1); });
