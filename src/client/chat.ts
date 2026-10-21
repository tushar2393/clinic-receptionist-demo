import { api, clinicParam, clockTime, esc, qs, waFormat, withClinic } from "./common.js";

interface Out { text: string; quickReplies?: string[] }
interface Stored { who: "me" | "bot"; text: string; time: string; chips?: string[] }

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const body = $<HTMLDivElement>("#messages");
const input = $<HTMLInputElement>("#text");
const form = $<HTMLFormElement>("#composer");
const chipsBar = $<HTMLDivElement>("#chips");
const status = $<HTMLSpanElement>("#status");

let clinic = clinicParam;
const storeKey = () => `crd-chat-${clinic}`;
let sid = "";
let history: Stored[] = [];
let busy = false;

function newSid() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return "w" + Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

function save() {
  sessionStorage.setItem(storeKey(), JSON.stringify({ sid, history: history.slice(-80) }));
}

function scrollDown() {
  requestAnimationFrame(() => body.scrollTo({ top: body.scrollHeight, behavior: "smooth" }));
}

function renderBubble(m: Stored, animate = true) {
  const row = document.createElement("div");
  row.className = `row ${m.who}${animate ? " pop" : ""}`;
  const ticks = m.who === "me" ? `<svg class="ticks" viewBox="0 0 16 11" width="16" height="11"><path d="M11.07.65 4.6 7.1 1.93 4.44.52 5.85 4.6 9.93l7.88-7.87zM15.07.65 8.6 7.1l-.8-.8-1.41 1.41 2.21 2.22 7.88-7.87z" fill="currentColor"/></svg>` : "";
  row.innerHTML = `<div class="bubble"><div class="txt">${waFormat(m.text)}</div><span class="meta">${esc(m.time)}${ticks}</span></div>`;
  body.appendChild(row);
  return row;
}

function setChips(chips?: string[]) {
  chipsBar.innerHTML = "";
  if (!chips?.length) {
    chipsBar.hidden = true;
    return;
  }
  for (const c of chips) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = c;
    b.onclick = () => send(c);
    chipsBar.appendChild(b);
  }
  chipsBar.hidden = false;
  chipsBar.scrollLeft = 0;
}

function typing(on: boolean) {
  status.textContent = on ? "typing…" : "online";
  status.classList.toggle("typing", on);
  let el = document.getElementById("typing");
  if (on && !el) {
    el = document.createElement("div");
    el.id = "typing";
    el.className = "row bot pop";
    el.innerHTML = `<div class="bubble typing-bubble"><span></span><span></span><span></span></div>`;
    body.appendChild(el);
    scrollDown();
  } else if (!on && el) el.remove();
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function showBotReplies(replies: Out[]) {
  for (let i = 0; i < replies.length; i++) {
    const r = replies[i];
    typing(true);
    await wait(Math.min(1400, 450 + r.text.length * 4));
    typing(false);
    const m: Stored = { who: "bot", text: r.text, time: clockTime(), chips: r.quickReplies };
    history.push(m);
    renderBubble(m);
    if (i === replies.length - 1) setChips(r.quickReplies);
    scrollDown();
    if (i < replies.length - 1) await wait(250);
  }
  document.querySelectorAll(".row.me .ticks").forEach((t) => t.classList.add("read"));
  save();
}

async function send(textRaw: string) {
  const text = textRaw.trim();
  if (!text || busy) return;
  busy = true;
  input.value = "";
  setChips();
  const m: Stored = { who: "me", text, time: clockTime() };
  history.push(m);
  renderBubble(m);
  scrollDown();
  save();
  try {
    await wait(300);
    const res = await api<{ replies: Out[] }>(withClinic("/api/chat", clinic), { method: "POST", body: JSON.stringify({ sessionId: sid, text, clinic }) });
    await showBotReplies(res.replies);
  } catch (err: any) {
    typing(false);
    await showBotReplies([{ text: err?.status === 429 ? "You're typing very fast 🙂 Please wait a few seconds." : "Network issue — please try again 🙏" }]);
  } finally {
    busy = false;
    if (matchMedia("(pointer: fine)").matches) input.focus();
  }
}

async function startFresh() {
  sid = newSid();
  history = [];
  body.querySelectorAll(".row").forEach((r) => r.remove());
  save();
  const res = await api<{ replies: Out[] }>(withClinic("/api/chat/start", clinic), { method: "POST", body: JSON.stringify({ sessionId: sid, clinic }) });
  await showBotReplies(res.replies);
}

async function init() {
  const cfg = await api<any>(withClinic("/api/config", clinic));
  clinic = cfg.clinic.id;
  document.title = `${cfg.clinic.name} · WhatsApp`;
  $("#name").textContent = cfg.clinic.name;
  const av = $<HTMLDivElement>("#avatar");
  av.textContent = cfg.clinic.avatarEmoji;
  av.style.background = cfg.clinic.avatarColor;
  $("#tip").innerHTML = `🔒 Demo chat with <b>${esc(cfg.clinic.name)}</b>'s AI receptionist. Try <i>“kal shaam ko appointment milega?”</i> or <i>“root canal fees?”</i>`;
  if (qs.get("embed") === "1") document.body.classList.add("embed");

  const saved = sessionStorage.getItem(storeKey());
  if (saved) {
    try {
      const s = JSON.parse(saved);
      sid = s.sid;
      history = s.history || [];
    } catch { /* ignore */ }
  }
  if (sid && history.length) {
    history.forEach((m) => renderBubble(m, false));
    document.querySelectorAll(".row.me .ticks").forEach((t) => t.classList.add("read"));
    setChips([...history].reverse().find((m) => m.who === "bot")?.chips);
    body.scrollTop = body.scrollHeight;
  } else await startFresh();
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  void send(input.value);
});
$("#menu").addEventListener("click", () => {
  if (confirm("Clear this chat and start over?")) void startFresh();
});
window.addEventListener("message", (e) => {
  if (e.origin === location.origin && e.data === "crd-reset") void startFresh();
});
input.addEventListener("input", () => form.classList.toggle("has-text", input.value.trim().length > 0));

init().catch(() => {
  body.insertAdjacentHTML("beforeend", `<div class="sys">Couldn't reach the server. Please refresh.</div>`);
});
