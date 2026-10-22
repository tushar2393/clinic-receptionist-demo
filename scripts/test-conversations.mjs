// Scripted end-to-end conversation tests against a running server.
//   Terminal 1: DATA_FILE=/tmp/crd-test.json PORT=3311 npm start
//   Terminal 2: BASE=http://localhost:3311 npm test
// The script resets the demo data first, so never point it at a server you're demoing from.
const BASE = process.env.BASE || "http://localhost:3000";
const PIN = process.env.OWNER_PIN || "1234";
let pass = 0, fail = 0;
const failures = [];

function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 400).replace(/\n/g, "\n      ")}` : ""}`); }
}
async function j(path, opts = {}) {
  const res = await fetch(BASE + path, { ...opts, headers: { "content-type": "application/json", ...(opts.pin ? { "x-owner-pin": opts.pin } : {}), ...(opts.headers || {}) } });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}
let n = 0;
function chat(clinic = "dental") {
  const sid = `test${Date.now().toString(36)}${(n++).toString(36)}xx`;
  const say = async (text) => {
    const r = await j("/api/chat", { method: "POST", body: JSON.stringify({ sessionId: sid, text, clinic }) });
    const all = (r.body.replies || []).map((x) => x.text).join("\n---\n");
    const chips = (r.body.replies || []).flatMap((x) => x.quickReplies || []);
    return { text: all, chips };
  };
  return { sid, say };
}
const owner = (clinic = "dental") => j(`/api/owner/summary?clinic=${clinic}`, { pin: PIN }).then((r) => r.body);

// ---- date helpers (IST) so the tests work on any day of the week ----
const istNow = () => new Date(Date.now() + 5.5 * 3600_000);
const isoDay = (offset) => { const d = istNow(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
const dow = (iso) => new Date(iso + "T00:00:00Z").getUTCDay();
const ddmm = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
// Dental is closed on Sunday (0). Pick open days at least 1 day ahead.
const openDays = [];
for (let i = 1; openDays.length < 4 && i < 10; i++) if (dow(isoDay(i)) !== 0) openDays.push(isoDay(i));
const tomorrowOpen = dow(isoDay(1)) !== 0;
const sundayIso = (() => { for (let i = 1; i < 8; i++) if (dow(isoDay(i)) === 0) return isoDay(i); })();

async function main() {
  console.log(`Testing ${BASE}`);
  console.log("\n# Health, config, reset");
  const h = await j("/healthz");
  check("healthz ok", h.status === 200 && h.body.ok === true, JSON.stringify(h.body));
  const cfg = await j("/api/config?clinic=dental");
  check("config returns Sharma Dental Clinic", cfg.body.clinic?.name === "Sharma Dental Clinic");
  check("config with ?clinic=general returns City Care Clinic", (await j("/api/config?clinic=general")).body.clinic?.name === "City Care Clinic");
  check("reset requires PIN", (await j("/api/demo/reset?clinic=all", { method: "POST" })).status === 401);
  const rs = await j("/api/demo/reset?clinic=all", { method: "POST", pin: PIN });
  check("reset with PIN ok", rs.status === 200 && rs.body.reset?.length === 2, JSON.stringify(rs.body));
  const seeded = await owner();
  check("seed: dashboard has appointments", seeded.todayAppointments.length + seeded.upcomingAppointments.length >= 5);
  check("seed: dashboard has enquiries", seeded.enquiries.length >= 5);
  check("seed: has open urgent + handoff", seeded.stats.urgentOpen >= 1 && seeded.stats.handoffOpen >= 1);
  const seedEnq = seeded.enquiries.length;

  console.log("\n# FAQ answers (English)");
  {
    const c = chat();
    check("timings", /10:00 AM/.test((await c.say("What are your timings?")).text));
    check("fees list includes consultation ₹300", /₹300/.test((await c.say("how much are your fees")).text));
    const rct = (await c.say("root canal cost?")).text;
    check("service-specific price (root canal)", /Root Canal/.test(rct) && /₹4,000/.test(rct), rct);
    check("location", /Karve Road/.test((await c.say("where is the clinic located?")).text));
    check("doctors", /Dr\. Anjali Sharma/.test((await c.say("who are the doctors?")).text));
    check("parking", /parking/i.test((await c.say("is there parking?")).text));
    check("payment modes", /UPI/.test((await c.say("can I pay by gpay or card?")).text));
    const sun = (await c.say("Are you open on Sunday?")).text;
    check("sunday closed", /closed on Sunday/i.test(sun), sun);
    const med = (await c.say("which medicine should I take for tooth pain?")).text;
    check("no medical advice / disclaimer", /can't diagnose/i.test(med), med);
  }

  console.log("\n# FAQ answers (Hinglish)");
  {
    const c = chat();
    const f = (await c.say("fees kitna hai?")).text;
    check("'fees kitna hai' -> fee list in Hinglish", /₹300/.test(f) && /kharcha|batayenge/.test(f), f);
    const t = (await c.say("clinic kab khulta hai?")).text;
    check("'kab khulta hai' -> timings", /10/.test(t) && /(baje|AM)/.test(t), t);
    check("'clinic kahan hai' -> address", /Kothrud/.test((await c.say("clinic kahan hai?")).text));
  }

  console.log("\n# Full booking (English) + slot conflict");
  const day1 = openDays[1]; // avoid the seeded "tomorrow" slots changing the expectation
  let engRef = null;
  {
    const c = chat();
    let r = await c.say(`I'd like to book a teeth cleaning on ${ddmm(day1)} at 11 am`);
    check("asks for name after date+time+service given", /name/i.test(r.text), r.text);
    r = await c.say("Anita Desai");
    check("asks for phone", /mobile number/i.test(r.text), r.text);
    r = await c.say("12345");
    check("rejects invalid phone", /valid 10-digit/i.test(r.text), r.text);
    r = await c.say("98220 55555");
    check("shows confirmation summary", /confirm/i.test(r.text) && /11:00 AM/.test(r.text) && /Teeth Cleaning/.test(r.text), r.text);
    r = await c.say("yes");
    engRef = (r.text.match(/SDC-\d{4}/) || [])[0];
    check("booking confirmed with ref", /Appointment confirmed/.test(r.text) && engRef, r.text);
  }
  {
    const c = chat();
    const r = await c.say(`book appointment ${ddmm(day1)} 11 am`);
    check("slot conflict detected & alternatives offered", /already booked/i.test(r.text) && !r.chips.includes("11:00 AM") && r.chips.length > 0, r.text + "\n" + r.chips);
    const pick = r.chips[0];
    const r2 = await c.say(pick);
    check("picking an alternative continues to service question", /visit for/i.test(r2.text), r2.text);
  }
  {
    const d = await owner();
    const a = [...d.todayAppointments, ...d.upcomingAppointments].find((x) => x.ref === engRef);
    check("owner dashboard shows the new booking", a && a.name === "Anita Desai" && a.time === "11:00" && a.date === day1, JSON.stringify(a));
  }

  console.log("\n# Full booking (Hinglish)");
  let hiPhone = "9811100001";
  {
    const c = chat();
    const when = tomorrowOpen ? "kal" : ddmm(openDays[0]);
    let r = await c.say(`${when} shaam ko appointment milega?`);
    check(`'${when} shaam ko appointment milega?' -> evening slots`, /slots khali hain/.test(r.text) && r.chips.every((x) => /PM/.test(x)) && r.chips.length > 0, r.text + "\n" + r.chips);
    const slot = r.chips[0];
    r = await c.say(slot);
    check("Hinglish: asks visit reason", /Visit kis liye/.test(r.text), r.text);
    r = await c.say("daant mein keeda hai, filling karwana hai");
    check("Hinglish: asks name", /naam/i.test(r.text), r.text);
    r = await c.say("mera naam Suresh Pawar hai");
    check("Hinglish: name parsed, asks number", /Suresh/.test(r.text) && /mobile number/.test(r.text), r.text);
    r = await c.say(hiPhone);
    check("Hinglish: confirmation with Filling", /Filling/.test(r.text) && /Book kar doon/.test(r.text), r.text);
    r = await c.say("haan");
    check("Hinglish: booked", /confirm ho gaya/.test(r.text) && /CDC|SDC-\d{4}/.test(r.text), r.text);
  }

  console.log("\n# FAQ digression mid-booking");
  {
    const c = chat();
    let r = await c.say("I want an appointment");
    check("asks which day", /Which day/i.test(r.text), r.text);
    r = await c.say("what's the fee for consultation?");
    check("answers fee and re-prompts for day", /₹300/.test(r.text) && /Which day/i.test(r.text), r.text);
    r = await c.say("sunday");
    check("Sunday booking -> closed message", /closed on Sunday/i.test(r.text), r.text);
    r = await c.say("stop");
    check("stop exits the booking", /stopped/i.test(r.text), r.text);
  }

  console.log("\n# Reschedule by phone");
  {
    const c = chat();
    let r = await c.say("I need to reschedule my appointment");
    check("reschedule asks for phone", /mobile number/i.test(r.text), r.text);
    r = await c.say("98220 55555");
    check("finds Anita's appointment", new RegExp(engRef).test(r.text), r.text);
    const target = openDays[2];
    r = await c.say(`${ddmm(target)} 12:30 pm`);
    check("asks to confirm the move", /Move your/.test(r.text) && /12:30 PM/.test(r.text), r.text);
    r = await c.say("yes");
    check("rescheduled", /rescheduled/i.test(r.text), r.text);
    const d = await owner();
    const a = [...d.todayAppointments, ...d.upcomingAppointments].find((x) => x.ref === engRef);
    check("owner sees new date/time", a && a.date === target && a.time === "12:30" && a.rescheduledFrom, JSON.stringify(a));
  }

  console.log("\n# Cancel by phone");
  {
    const c = chat();
    let r = await c.say(`please cancel my appointment, number ${hiPhone}`);
    check("cancel finds appointment and asks to confirm", /Cancel this appointment/.test(r.text), r.text);
    r = await c.say("Yes, cancel it");
    check("cancelled", /cancelled/i.test(r.text), r.text);
    const d = await owner();
    check("no booked appointment left for that phone", ![...d.todayAppointments, ...d.upcomingAppointments].some((x) => x.phone === hiPhone && x.status === "booked"));
  }

  console.log("\n# Emergency flag");
  {
    const c = chat();
    let r = await c.say("I have severe pain and my gums are bleeding");
    check("empathetic urgent reply with clinic phone", /sorry/i.test(r.text) && /98220 12345/.test(r.text) && /URGENT/.test(r.text) && /108/.test(r.text), r.text);
    r = await c.say("Vikas 9811177777");
    check("collects call-back number", /98111 77777/.test(r.text), r.text);
    const d = await owner();
    const al = d.alerts.find((a) => a.type === "urgent" && a.status === "open" && /bleeding/.test(a.text));
    check("owner sees open urgent alert with phone", al && al.phone === "9811177777", JSON.stringify(al));
    const r2 = await chat().say("bahut dard ho raha hai, sujan bhi hai");
    check("Hinglish emergency detected", /URGENT/.test(r2.text), r2.text);
  }

  console.log("\n# Fallback -> human handoff");
  {
    const c = chat();
    let r = await c.say("Do you do laser gum surgery?");
    check("fallback says it will ask the doctor/staff", /ask the doctor\/staff/i.test(r.text), r.text);
    r = await c.say("Kiran Rao, 9811122233");
    check("thanks with number", /98111 22233/.test(r.text), r.text);
    const d = await owner();
    const al = d.alerts.find((a) => a.type === "handoff" && /laser/.test(a.text));
    check("handoff queued for owner with phone", al && al.phone === "9811122233" && al.status === "open", JSON.stringify(al));
  }

  console.log("\n# Owner dashboard actions");
  {
    check("wrong PIN rejected", (await j("/api/owner/summary", { pin: "0000" })).status === 401);
    const d = await owner();
    check("stats present", typeof d.stats.enquiriesHandled === "number" && d.stats.enquiriesHandled > seedEnq, JSON.stringify(d.stats));
    check("bookings counted", d.stats.bookingsMade >= 3, JSON.stringify(d.stats));
    const target = [...d.todayAppointments, ...d.upcomingAppointments].find((x) => x.status === "booked");
    const m = await j(`/api/owner/appointments/${target.id}?clinic=dental`, { method: "POST", pin: PIN, body: JSON.stringify({ status: "done" }) });
    check("mark appointment done", m.status === 200 && m.body.appointment.status === "done");
    const cx = await j(`/api/owner/appointments/${target.id}?clinic=dental`, { method: "POST", pin: PIN, body: JSON.stringify({ status: "cancelled" }) });
    check("cancel appointment from dashboard", cx.status === 200 && cx.body.appointment.status === "cancelled");
    const al = d.alerts.find((a) => a.status === "open");
    const ra = await j(`/api/owner/alerts/${al.id}?clinic=dental`, { method: "POST", pin: PIN, body: JSON.stringify({ status: "resolved" }) });
    check("resolve alert", ra.status === 200 && ra.body.alert.status === "resolved");
    const latest = (await owner()).enquiries[0];
    check("enquiries carry an AI summary + intents", latest.summary.length > 5 && latest.intents.length > 0, JSON.stringify({ s: latest.summary, i: latest.intents }));
  }

  console.log("\n# General clinic preset");
  {
    const c = chat("general");
    const f = (await c.say("consultation fees?")).text;
    check("City Care consultation ₹500", /₹500/.test(f), f);
    const s = (await c.say("Are you open on Sunday?")).text;
    check("City Care open Sunday morning", /open/i.test(s) && /10:00 AM/.test(s), s);
    const e = (await chat("general").say("my mother has chest pain")).text;
    check("City Care emergency -> 108", /108/.test(e) && /URGENT/.test(e), e);
  }

  console.log("\n# WhatsApp webhook (signature required)");
  {
    const v = await fetch(`${BASE}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123`);
    check("verify rejects bad token", v.status === 403);
    const payload = { entry: [{ changes: [{ value: { contacts: [{ profile: { name: "Test" } }], messages: [{ from: "919800000000", id: "wamid.x", timestamp: String(Math.floor(Date.now() / 1000)), text: { body: "timings?" }, type: "text" }] } }] }] };
    const p = await fetch(`${BASE}/webhook/whatsapp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    check("unsigned inbound webhook rejected (401/503)", p.status === 401 || p.status === 503, String(p.status));
    if (process.env.WA_SECRET) {
      const { createHmac } = await import("node:crypto");
      const raw = JSON.stringify({ object: "whatsapp_business_account", ...payload });
      const sig = "sha256=" + createHmac("sha256", process.env.WA_SECRET).update(raw).digest("hex");
      const ok = await fetch(`${BASE}/webhook/whatsapp`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sig }, body: raw });
      check("signed inbound webhook acknowledged 200", ok.status === 200);
    }
  }

  console.log("\n# Reset restores seed");
  {
    await j("/api/demo/reset?clinic=all", { method: "POST", pin: PIN });
    const d = await owner();
    check("enquiries back to seed count", d.enquiries.length === seedEnq, `${d.enquiries.length} vs ${seedEnq}`);
    check("test bookings gone", ![...d.todayAppointments, ...d.upcomingAppointments].some((x) => x.ref === engRef || x.name === "Anita Desai"));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log("Failed:\n - " + failures.join("\n - ")); process.exit(1); }
}
main().catch((e) => { console.error(e); process.exit(1); });
