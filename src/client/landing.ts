import { api, clinicParam, PIN_KEY, withClinic } from "./common.js";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
let clinic = clinicParam;
let demoPin: string | null = null;

async function init() {
  const cfg = await api<any>(withClinic("/api/config", clinic));
  clinic = cfg.clinic.id;
  demoPin = cfg.demoPin;
  if (demoPin && !localStorage.getItem(PIN_KEY)) localStorage.setItem(PIN_KEY, demoPin);

  $("#clinicName").textContent = cfg.clinic.name;
  $("#clinicKind").textContent = `${cfg.clinic.kind} · ${cfg.clinic.area}, ${cfg.clinic.city} (fictional demo clinic)`;
  $("#pinInfo").innerHTML = demoPin ? `Owner PIN: <b>${demoPin}</b>` : "Owner PIN: set by you (OWNER_PIN)";
  $("#engineInfo").textContent = cfg.llm ? `AI: ${cfg.llm} LLM + booking engine` : "AI: built-in engine (works offline, no API key)";

  // Clinic preset switcher
  $("#presets").innerHTML = cfg.clinics.map((c: any) => `<a class="preset ${c.id === clinic ? "on" : ""}" href="/?clinic=${c.id}">${c.id === "dental" ? "🦷" : "🩺"} ${c.name}</a>`).join("");

  const chatPath = withClinic("/chat", clinic);
  const ownerPath = withClinic("/owner", clinic);
  $<HTMLIFrameElement>("#chatFrame").src = `${chatPath}&embed=1`;
  $<HTMLIFrameElement>("#ownerFrame").src = `${ownerPath}&embed=1`;
  $<HTMLAnchorElement>("#openChat").href = chatPath;
  $<HTMLAnchorElement>("#openOwner").href = ownerPath;
  $<HTMLAnchorElement>("#ctaChat").href = chatPath;
  $<HTMLAnchorElement>("#ctaOwner").href = ownerPath;

  $<HTMLImageElement>("#qr").src = `/api/qr.svg?text=${encodeURIComponent(cfg.chatUrl)}`;
  $("#qrUrl").textContent = cfg.chatUrl.replace(/^https?:\/\//, "");
  if (/localhost|127\.0\.0\.1/.test(cfg.chatUrl)) $("#qrNote").hidden = false;
}

// Tabs (mobile) — on wide screens both panes show side by side.
document.querySelectorAll<HTMLButtonElement>(".tab").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("on", x === b));
    $("#demo").dataset.show = b.dataset.tab!;
  }),
);

$("#reset").addEventListener("click", async () => {
  const btn = $<HTMLButtonElement>("#reset");
  let pin = localStorage.getItem(PIN_KEY) || demoPin || "";
  if (!pin) pin = prompt("Owner PIN to reset the demo:") || "";
  btn.disabled = true;
  btn.textContent = "Resetting…";
  try {
    await api(withClinic("/api/demo/reset", clinic), { method: "POST", pin });
    Object.keys(sessionStorage).filter((k) => k.startsWith("crd-chat-")).forEach((k) => sessionStorage.removeItem(k));
    $<HTMLIFrameElement>("#chatFrame").contentWindow?.postMessage("crd-reset", location.origin);
    $<HTMLIFrameElement>("#ownerFrame").contentWindow?.location.reload();
    btn.textContent = "✓ Demo reset";
  } catch (e: any) {
    if (e.status === 401) localStorage.removeItem(PIN_KEY);
    btn.textContent = e.status === 401 ? "Wrong PIN" : "Reset failed";
  }
  setTimeout(() => {
    btn.disabled = false;
    btn.textContent = "↺ Reset demo";
  }, 1800);
});

void init();
