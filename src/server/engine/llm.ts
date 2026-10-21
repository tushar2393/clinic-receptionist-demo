// Optional LLM layer. Used only when OPENAI_API_KEY or ANTHROPIC_API_KEY is set (and LLM_DISABLED is not).
// The LLM writes the natural-language reply for free-form questions, grounded strictly in the clinic config,
// and returns a structured "action" so the deterministic engine still owns booking, slots, cancel and reschedule.
import type { ClinicConfig } from "../clinics.js";
import type { Lang } from "../storage/types.js";

export type LlmAction = "answer" | "book" | "reschedule" | "cancel" | "handoff" | "urgent";
export interface LlmDecision {
  action: LlmAction;
  reply: string;
  intent: string; // short label for the owner dashboard, e.g. "fees", "parking"
}

export interface LlmTurn {
  role: "user" | "assistant";
  content: string;
}

type Provider = { name: "openai" | "anthropic"; model: string };

export function llmProvider(): Provider | null {
  if (/^(1|true|yes)$/i.test(process.env.LLM_DISABLED ?? "")) return null;
  if (process.env.OPENAI_API_KEY) return { name: "openai", model: process.env.OPENAI_MODEL || "gpt-4o-mini" };
  if (process.env.ANTHROPIC_API_KEY) return { name: "anthropic", model: process.env.ANTHROPIC_MODEL || "claude-3-5-haiku-latest" };
  return null;
}

function systemPrompt(clinic: ClinicConfig, lang: Lang, nowText: string): string {
  const facts = {
    name: clinic.name, kind: clinic.kind, address: clinic.address, landmark: clinic.landmark, mapsUrl: clinic.mapsUrl,
    phone: clinic.phone, hours: clinic.hoursText, doctors: clinic.doctors,
    services: clinic.services.map((s) => ({ name: s.name, price: s.price, duration: s.duration, note: s.note })),
    emergencyPolicy: clinic.emergencyPolicy, languages: clinic.languages, parking: clinic.parking,
    paymentModes: clinic.paymentModes, insurance: clinic.insurance, otherFaqs: clinic.extraFaqs.map((f) => f.answer),
  };
  return [
    `You are the WhatsApp receptionist for ${clinic.name} (${clinic.kind}, ${clinic.area}, ${clinic.city}). Current clinic time: ${nowText}.`,
    `Reply like a warm, efficient Indian clinic receptionist on WhatsApp: short (max ~70 words), friendly, light emoji, *bold* for key facts.`,
    lang === "hi"
      ? "The patient is writing in Hindi/Hinglish: reply in natural Hinglish (Roman script)."
      : "Reply in the patient's language (English unless they write Hindi/Hinglish).",
    "STRICT RULES:",
    "1. Use ONLY the CLINIC FACTS below. Never invent prices, doctors, timings, services or policies. If the answer is not in the facts, set action=\"handoff\" and say you'll check with the doctor/staff and get back.",
    "2. Never diagnose, never suggest medicines or doses, never interpret symptoms. Say the doctor needs to examine, and offer a consultation.",
    "3. Severe pain, swelling, bleeding, injury, breathing trouble etc. => action=\"urgent\", be empathetic, give the clinic phone and the emergency policy.",
    "4. If the patient wants to book / check availability => action=\"book\" (the booking system will offer real slots; do NOT promise any specific slot). Wants to change => \"reschedule\". Wants to cancel => \"cancel\".",
    "5. Otherwise action=\"answer\".",
    'Respond with ONLY a JSON object: {"action": "answer|book|reschedule|cancel|handoff|urgent", "reply": "...", "intent": "one-word topic"}',
    `CLINIC FACTS: ${JSON.stringify(facts)}`,
  ].join("\n");
}

function parseDecision(raw: string): LlmDecision | null {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const actions: LlmAction[] = ["answer", "book", "reschedule", "cancel", "handoff", "urgent"];
    if (!actions.includes(j.action) || typeof j.reply !== "string" || !j.reply.trim()) return null;
    return { action: j.action, reply: j.reply.trim().slice(0, 1200), intent: String(j.intent ?? j.action).slice(0, 30) };
  } catch {
    return null;
  }
}

/** Returns null on any error/timeout so the caller can fall back to the rule engine. */
export async function llmDecide(clinic: ClinicConfig, lang: Lang, nowText: string, history: LlmTurn[], text: string): Promise<LlmDecision | null> {
  const p = llmProvider();
  if (!p) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(process.env.LLM_TIMEOUT_MS) || 8000);
  const messages = [...history.slice(-8), { role: "user" as const, content: text }];
  try {
    if (p.name === "openai") {
      const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        signal: ctrl.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
        body: JSON.stringify({
          model: p.model, temperature: 0.3, max_tokens: 400, response_format: { type: "json_object" },
          messages: [{ role: "system", content: systemPrompt(clinic, lang, nowText) }, ...messages],
        }),
      });
      if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
      const j: any = await res.json();
      return parseDecision(j?.choices?.[0]?.message?.content ?? "");
    }
    const base = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": String(process.env.ANTHROPIC_API_KEY),
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: p.model, max_tokens: 400, temperature: 0.3, system: systemPrompt(clinic, lang, nowText), messages }),
    });
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`);
    const j: any = await res.json();
    return parseDecision((j?.content ?? []).map((c: any) => c?.text ?? "").join(""));
  } catch (err: any) {
    console.warn(`LLM call failed, using rule engine: ${err?.message ?? err}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
