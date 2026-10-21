// Small helpers shared by the browser pages.

export const qs = new URLSearchParams(location.search);
export const clinicParam = (qs.get("clinic") || "").toLowerCase();

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

/** WhatsApp-style formatting (*bold*, _italic_, ~strike~), newlines, links and tap-to-call numbers. */
export function waFormat(text: string): string {
  let h = esc(text);
  h = h.replace(/(https?:\/\/[^\s<]+)/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u.length > 42 ? u.slice(0, 40) + "…" : u}</a>`);
  h = h.replace(/(\+91[\s-]?\d{5}[\s-]?\d{5})/g, (p) => `<a href="tel:${p.replace(/[\s-]/g, "")}">${p}</a>`);
  h = h.replace(/(^|[\s(>])\*([^*\n]+)\*(?=[\s).,!?:<]|$)/g, "$1<b>$2</b>");
  h = h.replace(/(^|[\s(>])_([^_\n]+)_(?=[\s).,!?:<]|$)/g, "$1<i>$2</i>");
  h = h.replace(/(^|[\s(>])~([^~\n]+)~(?=[\s).,!?:<]|$)/g, "$1<s>$2</s>");
  return h.replace(/\n/g, "<br>");
}

export function clockTime(d: Date = new Date()): string {
  return d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" }).replace(/\s?(am|pm)$/i, (m) => " " + m.trim().toUpperCase());
}

export async function api<T = any>(url: string, opts: RequestInit & { pin?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.pin) headers["x-owner-pin"] = opts.pin;
  const res = await fetch(url, { ...opts, headers: { ...headers, ...(opts.headers as Record<string, string> | undefined) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body?.error || `HTTP ${res.status}`), { status: res.status });
  return body as T;
}

export function withClinic(path: string, clinic: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}clinic=${encodeURIComponent(clinic)}`;
}

export const PIN_KEY = "crd-owner-pin";
