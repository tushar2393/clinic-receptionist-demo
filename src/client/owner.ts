import { api, clinicParam, esc, PIN_KEY, qs, waFormat, withClinic } from "./common.js";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
let clinic = clinicParam;
let pin = localStorage.getItem(PIN_KEY) || "";
let timer: number | undefined;
const seen = new Set<string>();
let firstLoad = true;
const openTranscripts = new Set<string>();
let showAllEnq = false;
let lastData: any = null;

function fmtTime(hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}
function fmtDay(date: string, today: string) {
  const d = new Date(date + "T00:00:00Z");
  const diff = Math.round((d.getTime() - new Date(today + "T00:00:00Z").getTime()) / 86_400_000);
  const base = d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  return diff === 0 ? `Today · ${base}` : diff === 1 ? `Tomorrow · ${base}` : base;
}
function ago(iso: string) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} hr ago`;
  return new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
}
const istClock = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
const phoneFmt = (p?: string | null) => (p && p.length === 10 ? `${p.slice(0, 5)} ${p.slice(5)}` : p || "");
const isNew = (id: string) => !firstLoad && !seen.has(id);

function showLogin(msg = "") {
  $("#login").hidden = false;
  $("#dash").hidden = true;
  $("#loginErr").textContent = msg;
}

async function load() {
  try {
    const d = await api<any>(withClinic("/api/owner/summary", clinic), { pin });
    render(d);
    $("#login").hidden = true;
    $("#dash").hidden = false;
  } catch (e: any) {
    if (e.status === 401) {
      localStorage.removeItem(PIN_KEY);
      pin = "";
      clearInterval(timer);
      showLogin(firstLoad ? "" : "Wrong PIN");
    }
  }
}

function render(d: any) {
  lastData = d;
  clinic = d.clinic.id;
  document.title = `${d.clinic.name} · Owner dashboard`;
  $("#clinicName").textContent = d.clinic.name;
  const av = $<HTMLDivElement>("#ownerAvatar");
  av.textContent = d.clinic.avatarEmoji;
  av.style.background = d.clinic.avatarColor;
  $("#openState").innerHTML = d.clinic.openNow ? `<span class="dot green"></span>Clinic open now` : `<span class="dot grey"></span>Clinic closed — AI is answering`;
  $<HTMLAnchorElement>("#chatLink").href = withClinic("/chat", clinic);

  const s = d.stats;
  $("#stats").innerHTML = [
    ["💬", s.enquiriesHandled, "Enquiries handled", "last 7 days, by AI"],
    ["📅", s.bookingsMade, "Bookings made", "by AI, last 7 days"],
    ["🌙", s.afterHoursAnswered, "After-hours answered", "while clinic was closed"],
    ["🚨", s.urgentOpen + s.handoffOpen, "Need your attention", `${s.urgentOpen} urgent · ${s.handoffOpen} questions`],
  ].map(([i, n, l, sub], idx) => `<div class="stat ${idx === 3 && Number(n) > 0 ? "warn" : ""}"><div class="stat-i">${i}</div><div><div class="stat-n">${n}</div><div class="stat-l">${l}</div><div class="stat-s">${sub}</div></div></div>`).join("");

  // Today
  const today = d.todayAppointments as any[];
  $("#todayTitle").textContent = `Today's appointments (${today.filter((a) => a.status !== "cancelled").length})`;
  $("#today").innerHTML = today.length
    ? today.map((a) => apptRow(a, true)).join("")
    : `<div class="empty">No appointments today${d.clinic.openNow ? "" : " — enjoy the break ☕"}</div>`;

  // Upcoming grouped by day
  const groups = new Map<string, any[]>();
  for (const a of d.upcomingAppointments) groups.set(a.date, [...(groups.get(a.date) ?? []), a]);
  $("#upcoming").innerHTML = groups.size
    ? [...groups].map(([date, list]) => `<div class="day">${fmtDay(date, d.today)}</div>${list.map((a) => apptRow(a, false)).join("")}`).join("")
    : `<div class="empty">Nothing booked yet</div>`;

  // Alerts
  const alerts = d.alerts as any[];
  const urgent = alerts.filter((a) => a.type === "urgent" && a.status === "open");
  const handoff = alerts.filter((a) => a.type === "handoff" && a.status === "open");
  const resolved = alerts.filter((a) => a.status === "resolved").slice(0, 3);
  $("#urgentCount").textContent = String(urgent.length);
  $("#handoffCount").textContent = String(handoff.length);
  $("#urgent").innerHTML = urgent.length ? urgent.map(alertRow).join("") : `<div class="empty">No urgent cases 🙌</div>`;
  $("#handoff").innerHTML = (handoff.length ? handoff.map(alertRow).join("") : `<div class="empty">All questions answered ✅</div>`) +
    (resolved.length ? `<div class="resolved-h">Recently resolved</div>${resolved.map(alertRow).join("")}` : "");

  // WhatsApp patients (real Cloud API conversations) + human-takeover toggle
  const wa = d.whatsapp;
  const waContacts = (wa?.contacts ?? []) as any[];
  const waByUser = new Map(waContacts.map((c) => [c.waId, c]));
  const showWa = Boolean(wa && wa.thisClinic && (wa.receiving || waContacts.length));
  $("#waCard").hidden = !showWa;
  if (showWa) {
    $("#waMinutes").textContent = String(wa.takeoverMinutes);
    $("#waState").innerHTML = wa.receiving && wa.sending ? `<span class="tag green">connected</span>` : wa.receiving ? `<span class="tag">dry-run: replies not sent</span>` : `<span class="tag grey">not connected</span>`;
    $("#waList").innerHTML = waContacts.length ? waContacts.map(waRow).join("") : `<div class="empty">No WhatsApp messages yet — send "Hi" to the clinic number to test.</div>`;
  }

  // Enquiries
  const allEnq = d.enquiries as any[];
  const shownEnq = showAllEnq ? allEnq : allEnq.slice(0, 8);
  $("#enquiries").innerHTML = shownEnq.map((e) => {
    const who = e.name ? esc(e.name) : e.phone ? phoneFmt(e.phone) : "New visitor";
    const wc = e.channel === "whatsapp" ? waByUser.get(e.userId) : undefined;
    const tags = [
      wc?.paused ? `<span class="tag amber">🧑‍⚕️ staff handling · bot paused</span>` : "",
      e.urgent ? `<span class="tag red">urgent</span>` : "",
      e.booked ? `<span class="tag green">booked</span>` : "",
      e.afterHours ? `<span class="tag night">🌙 after hours</span>` : "",
      e.lang === "hi" ? `<span class="tag">Hinglish</span>` : "",
      ...(e.intents as string[]).filter((i) => !["urgent", "booking"].includes(i) || (!e.urgent && !e.booked)).slice(0, 4).map((i) => `<span class="tag">${esc(i)}</span>`),
    ].join("");
    const open = openTranscripts.has(e.id);
    return `<div class="enq ${isNew(e.id + e.updatedAt) ? "flash" : ""}" data-id="${e.id}">
      <div class="enq-top"><div class="enq-who"><span class="ch">${e.channel === "whatsapp" ? "WA" : "Web"}</span>${who}${e.phone && e.name ? `<span class="muted"> · ${phoneFmt(e.phone)}</span>` : ""}</div><div class="muted small">${ago(e.updatedAt)}</div></div>
      <div class="enq-sum"><span class="ai">AI summary</span> ${esc(e.summary)}</div>
      <div class="tags">${tags}</div>
      <button class="link toggle" data-id="${e.id}">${open ? "Hide" : "View"} conversation (${e.messageCount} msg)</button>
      <div class="transcript" ${open ? "" : "hidden"}>${(e.transcript as any[]).map((m) => `<div class="tm ${m.from}"><div>${waFormat(m.text)}</div><span>${istClock(m.at)}</span></div>`).join("")}</div>
    </div>`;
  }).join("") + (allEnq.length > shownEnq.length ? `<button class="link more" id="moreEnq">Show ${allEnq.length - shownEnq.length} more</button>` : "") || `<div class="empty">No enquiries yet</div>`;

  for (const a of [...today, ...d.upcomingAppointments]) seen.add(a.id + a.status);
  for (const a of alerts) seen.add(a.id + a.status);
  for (const e of d.enquiries) seen.add(e.id + e.updatedAt);
  firstLoad = false;
  $("#updated").textContent = `Live · updated ${new Date().toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "Asia/Kolkata" })}`;
}

const waPhone = (waId: string) => (/^91\d{10}$/.test(waId) ? `+91 ${waId.slice(2, 7)} ${waId.slice(7)}` : `+${waId}`);

function waRow(c: any) {
  const status = c.paused
    ? `<span class="tag amber">⏸ Bot paused until ${istClock(c.pausedUntil)}${c.pausedBy === "staff_reply" ? " · staff replied from phone" : " · by you"}</span>`
    : `<span class="tag green">🤖 Bot active</span>`;
  const btn = c.paused
    ? `<button class="btn sm ok" data-wa="resume" data-wa-id="${esc(c.waId)}">▶ Resume bot</button>`
    : `<button class="btn sm ghost" data-wa="pause" data-wa-id="${esc(c.waId)}">⏸ Pause bot</button>`;
  return `<div class="wa-row ${c.paused ? "paused" : ""}">
    <div class="wa-main"><div class="enq-who">${c.name ? esc(c.name) : "WhatsApp patient"} <span class="muted small">· <a href="https://wa.me/${esc(c.waId)}" target="_blank" rel="noopener">${waPhone(c.waId)}</a></span></div>
      <div class="muted small">${c.lastMessage ? `“${esc(String(c.lastMessage).slice(0, 90))}”` : ""} ${c.lastInboundAt ? `· ${ago(c.lastInboundAt)}` : ""}</div>
      <div>${status}</div></div>
    <div class="acts">${btn}</div></div>`;
}

function apptRow(a: any, actions: boolean) {
  const st = a.status;
  const badge = st === "done" ? `<span class="tag green">done</span>` : st === "cancelled" ? `<span class="tag grey">cancelled</span>` : a.source === "chat" || a.source === "whatsapp" ? `<span class="tag ai-tag">🤖 AI booked</span>` : "";
  const btns = actions && st === "booked"
    ? `<div class="acts"><button class="btn sm ok" data-act="done" data-id="${a.id}">✓ Done</button><button class="btn sm ghost" data-act="cancelled" data-id="${a.id}">Cancel</button></div>`
    : actions && st !== "booked" ? `<div class="acts"><button class="btn sm ghost" data-act="booked" data-id="${a.id}">Undo</button></div>` : "";
  return `<div class="appt ${st} ${isNew(a.id + a.status) ? "flash" : ""}">
    <div class="appt-time">${fmtTime(a.time)}</div>
    <div class="appt-main"><div class="appt-name">${esc(a.name)} ${badge}</div>
      <div class="muted small">${esc(a.service)}${a.concern ? ` · “${esc(a.concern.slice(0, 60))}”` : ""}</div>
      <div class="muted small">📱 ${phoneFmt(a.phone)} · ${esc(a.ref)}${a.rescheduledFrom ? ` · rescheduled` : ""}</div></div>
    ${btns}</div>`;
}

function alertRow(a: any) {
  const who = [a.name ? esc(a.name) : "", a.phone ? `<a href="tel:+91${a.phone}">📞 ${phoneFmt(a.phone)}</a>` : `<span class="muted">no number yet</span>`].filter(Boolean).join(" · ");
  return `<div class="alert ${a.type} ${a.status} ${isNew(a.id + a.status) ? "flash" : ""}">
    <div class="alert-txt">“${esc(a.text)}”</div>
    <div class="alert-meta"><span>${who}</span><span class="muted small">${ago(a.createdAt)}</span></div>
    ${a.status === "open" ? `<button class="btn sm ${a.type === "urgent" ? "danger" : "ok"}" data-alert="${a.id}">${a.type === "urgent" ? "Called back ✓" : "Mark answered ✓"}</button>` : `<span class="tag green">resolved</span>`}
  </div>`;
}

document.addEventListener("click", async (e) => {
  const t = e.target as HTMLElement;
  const act = t.closest<HTMLElement>("[data-act]");
  if (act) {
    act.setAttribute("disabled", "");
    await api(withClinic(`/api/owner/appointments/${act.dataset.id}`, clinic), { method: "POST", pin, body: JSON.stringify({ status: act.dataset.act }) }).catch((err) => alert(err.message));
    return load();
  }
  const wb = t.closest<HTMLElement>("[data-wa]");
  if (wb) {
    wb.setAttribute("disabled", "");
    const action = wb.dataset.wa === "resume" ? "resume" : "pause";
    await api(withClinic(`/api/owner/whatsapp/${encodeURIComponent(wb.dataset.waId!)}/${action}`, clinic), { method: "POST", pin, body: JSON.stringify(action === "pause" ? { minutes: 24 * 60 } : {}) }).catch((err) => alert(err.message));
    return load();
  }
  const al = t.closest<HTMLElement>("[data-alert]");
  if (al) {
    al.setAttribute("disabled", "");
    await api(withClinic(`/api/owner/alerts/${al.dataset.alert}`, clinic), { method: "POST", pin, body: JSON.stringify({ status: "resolved" }) }).catch(() => undefined);
    return load();
  }
  if (t.id === "moreEnq") {
    showAllEnq = true;
    if (lastData) render(lastData);
    return;
  }
  const tg = t.closest<HTMLElement>(".toggle");
  if (tg) {
    const id = tg.dataset.id!;
    if (openTranscripts.has(id)) openTranscripts.delete(id);
    else openTranscripts.add(id);
    const box = tg.nextElementSibling as HTMLElement;
    box.hidden = !openTranscripts.has(id);
    tg.textContent = tg.textContent!.replace(/^(View|Hide)/, openTranscripts.has(id) ? "Hide" : "View");
  }
});

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const val = $<HTMLInputElement>("#pin").value.trim();
  try {
    await api("/api/owner/login", { method: "POST", pin: val });
    pin = val;
    localStorage.setItem(PIN_KEY, pin);
    firstLoad = true;
    start();
  } catch {
    showLogin("Wrong PIN — try again");
  }
});
$("#logout").addEventListener("click", () => {
  localStorage.removeItem(PIN_KEY);
  pin = "";
  clearInterval(timer);
  showLogin();
});

function start() {
  clearInterval(timer);
  void load();
  timer = window.setInterval(load, 3000);
}

async function init() {
  if (qs.get("embed") === "1") document.body.classList.add("embed");
  const cfg = await api<any>(withClinic("/api/config", clinic)).catch(() => null);
  if (cfg) {
    clinic = cfg.clinic.id;
    if (cfg.demoPin) {
      $("#pinHint").textContent = `Demo PIN: ${cfg.demoPin}`;
      $<HTMLInputElement>("#pin").value = cfg.demoPin;
    }
  }
  if (pin) start();
  else showLogin();
}
void init();
