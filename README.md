# AI WhatsApp Receptionist for Clinics — demo prototype

**“Never miss a patient on WhatsApp again.”**

**Watch the 64-second end-to-end demo:** [docs/clinic-receptionist-demo.mp4](docs/clinic-receptionist-demo.mp4)

A demo-ready prototype for small clinics in Pune: a WhatsApp-style patient chat that answers FAQs, books /
reschedules / cancels appointments in English and Hinglish, flags emergencies, and hands unknown questions to
staff, plus a live owner dashboard. It ships with two fictional clinics:

| Preset | URL | What it is |
|---|---|---|
| `dental` (default) | `/?clinic=dental` | **Sharma Dental Clinic**, Kothrud, Pune: 2 dentists, RCT / braces / whitening… |
| `general` | `/?clinic=general` | **City Care Clinic**, Kothrud, Pune: general physician + paediatrics |

Pages:

- `/`: pitch landing page with the value prop, the **live patient chat** (phone frame) next to the **owner dashboard**
  (they turn into tabs on mobile), a **QR code** that opens the chat on a phone, the owner PIN, a clinic switcher and **↺ Reset demo**.
- `/chat`: mobile-first WhatsApp look-alike (green header, bubbles, ticks, typing indicator, quick-reply chips).
- `/owner`: owner dashboard behind `OWNER_PIN` (default **1234**). It shows today's and upcoming appointments
  (mark ✓ Done / Cancel / Undo), urgent flags, the "needs staff reply" queue, enquiries with an AI summary and intent tags,
  stats (enquiries handled, bookings made, after-hours answered), and it auto-refreshes every 3 s.

## Run locally

```bash
npm install
npm run build
npm start               # http://localhost:3000
# options:
CLINIC=general OWNER_PIN=4321 PORT=4000 npm start
```

Node 18+ (tested on Node 20). Runtime dependencies: `express`, `pg`, `qrcode-generator`.

**QR code on a laptop:** the QR points at the URL the page was opened with. `localhost` won't open on a phone, so either
open the landing page via your laptop's Wi-Fi IP (e.g. `http://192.168.1.5:3000`) or set `PUBLIC_URL`, or use the deployed
Render URL (it detects the URL automatically).

## Deploy to Render (free, Singapore)

1. Push this folder to a GitHub repo.
2. In Render, go to **New → Blueprint**, pick the repo, and it reads `render.yaml` (free plan, `singapore`, health check `/healthz`).
3. Optional env vars: `DATABASE_URL` (Neon/Supabase Postgres, for data that survives restarts), `OWNER_PIN`, `CLINIC`,
   `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`.
4. Open `https://<service>.onrender.com/`.

Notes: free Render services **sleep after ~15 min idle**, and the first request then takes ~30–60 s. **Open the URL 2 minutes before a
meeting.** Without `DATABASE_URL`, data lives in `data/store.json` on Render's ephemeral disk, so it resets to the seeded demo on every
restart. For a demo that's a feature.

## Configuration: one file

Everything clinic-specific is in **`src/server/clinics.ts`**: name, address, landmark, Maps link (placeholder), phone,
timings per weekday (slots are generated every 30 min inside them), doctors, services with ₹ price ranges and the
words patients use for them (English + Hinglish), emergency policy, languages, parking, payment modes, insurance and extra FAQs.
To onboard a real clinic, copy a preset, edit it, and add it to `CLINICS`. Select it with `CLINIC=<id>` or `?clinic=<id>`.

Seed/sample data (appointments, enquiries, urgent + handoff items, all relative to "today" IST) is in `src/server/seed.ts`.
It loads on first run and again when you press **Reset demo**.

## How it works

```
src/server/
  clinics.ts            clinic presets (the only file you edit per clinic)
  engine/types.ts       channel-agnostic contract: InboundMessage -> OutboundMessage[] (ConversationEngine)
  engine/engine.ts      conversation engine: routing, booking / reschedule / cancel flows, urgent, handoff, enquiry log
  engine/nlu.ts         rule-based intents + entity parsing (English + Hinglish): dates, times, phone, name, service
  engine/schedule.ts    slot generation (30-min, within timings, excludes booked, today's past slots)
  engine/time.ts        IST date helpers (works on UTC servers)
  engine/llm.ts         optional OpenAI / Anthropic layer
  storage/              Store interface, JsonStore (default), PgStore (when DATABASE_URL is set)
  channels/whatsapp.ts  real WhatsApp Cloud API: webhook verify + X-Hub-Signature-256, parsing, dedupe, Graph API send,
                        mark-as-read, buttons/lists, coexistence echoes -> per-patient human takeover
  index.ts              Express API + static pages
src/client/             chat.ts, owner.ts, landing.ts (compiled to public/js)
scripts/test-conversations.mjs   end-to-end scripted conversations (web chat + dashboard)
scripts/test-whatsapp.mjs        WhatsApp Cloud API tests (mock Graph API; no network)
scripts/run-tests.mjs            `npm test`: starts a throwaway server and runs both suites
```

- **Rule engine (default, no API key needed).** It detects intents such as timings, fees (overall or per service), location, doctors,
  services, parking, payment, insurance, languages, emergency policy, booking, reschedule, cancel, "my appointment", talk to staff,
  greetings and yes/no. It parses dates like *today/aaj, tomorrow/kal, day after/parso, weekdays (also somvar…ravivar), next monday,
  25th, 25 Oct, 25/10*, times of day like *morning/subah, afternoon/dopahar, evening/shaam, night/raat*, and times like
  *5 pm, 5:30, 17:30, 6 baje, saade 5*. Replies come back in Hinglish when the patient writes Hinglish.
- **Booking** collects the day, then the slot, the reason / service, the name, the 10-digit mobile number, and finally a confirmation.
  Anything the patient says up front ("cleaning tomorrow at 5 pm") is used straight away. A booked or past slot triggers the nearest
  free alternatives. Closed days get a polite refusal. Side questions mid-booking ("fees kitni hai?") are answered before it carries on.
  Double-booking is prevented atomically (a serialised queue in JSON mode, a partial unique index in Postgres).
- **Reschedule / cancel** look up upcoming appointments **by phone number**.
- **Urgent keywords** (severe pain, swelling, bleeding, accident, *bahut dard, sujan, khoon*, plus clinic-specific ones such as chest
  pain or high fever for the GP) trigger an empathetic reply with the clinic number and 108 advice, an **URGENT** card for the owner,
  a call-back number request and the earliest slot.
- **Fallback:** "I'll ask the doctor/staff and get back to you". It logs a handoff item and asks for a call-back number.
- **Safety:** no diagnosis and no medicines. Medical-advice questions get a disclaimer and an offer to book a consultation.
- **LLM mode (optional).** When `OPENAI_API_KEY` (or `ANTHROPIC_API_KEY`) is set, free-form messages outside an active booking go to the LLM
  with a strict system prompt containing only the clinic facts. It must return JSON `{action, reply, intent}` where
  `action ∈ answer | book | reschedule | cancel | handoff | urgent`. The deterministic engine still runs booking, slots, cancel and
  reschedule, and urgent keywords are always checked by rules first. Any LLM error or timeout (8 s) falls back to the rule engine.

### Real WhatsApp (Cloud API)

The same engine now answers on real WhatsApp when the `WHATSAPP_*` env vars are set. **Step-by-step guide: [SETUP-WHATSAPP.md](SETUP-WHATSAPP.md).**

- `GET /webhook/whatsapp` answers Meta's verification (`hub.mode` / `hub.verify_token` / `hub.challenge`).
- `POST /webhook/whatsapp` rejects anything without a valid `X-Hub-Signature-256` (HMAC of the raw body with `WHATSAPP_APP_SECRET`),
  answers 200 at once and processes in the background, one patient at a time, de-duplicated by message id (Meta retries).
- Text, button taps and list picks go to the engine, keyed per patient number; conversation state is persisted, so a restart
  mid-booking is fine. The patient's WhatsApp number pre-fills the booking phone. Voice notes, photos without captions, stickers
  and locations get a polite "please type" reply (English + Hinglish). Replies go out via `POST /{phone-number-id}/messages`
  (Graph `WHATSAPP_GRAPH_VERSION`, default `v26.0`); quick replies become reply buttons (≤3) or a list message (≤10). Incoming
  messages are marked read.
- **Coexistence / human takeover:** when clinic staff reply from the WhatsApp Business app on the phone, Meta sends an
  `smb_message_echoes` webhook. The bot then stays silent for that patient for `WHATSAPP_HUMAN_TAKEOVER_MINUTES` (default 30), still
  logs their messages and still raises an **urgent** card if they describe an emergency. The owner dashboard has a
  **📱 WhatsApp patients** card with "bot paused / resume bot" per patient; staff messages show up in the transcript.
- When WhatsApp is live for a clinic, that clinic starts without fake demo data and "Reset demo" is blocked for it
  (`SEED_DEMO_DATA=1` / `ALLOW_DEMO_RESET=1` override). The `/chat` simulator keeps working for every clinic.
- Not done yet: appointment reminders (need an approved **utility template** because they go outside the 24-hour window), media
  download, multiple clinics on one server (one `WHATSAPP_PHONE_NUMBER_ID` → one `CLINIC_ID`).

## Tests

```bash
npm run build
npm test            # starts a throwaway server (temp data file, WhatsApp in dry-run) and runs both suites
```

`test-conversations.mjs` covers FAQs (English and Hinglish), full English and Hinglish bookings, an invalid phone, a slot conflict, a
mid-booking FAQ, a closed Sunday, stop, reschedule, cancel, emergency (English and Hinglish), fallback handoff, owner auth and actions,
stats, the general preset, webhook signature enforcement and reset (68 checks). `test-whatsapp.mjs` covers config, signature validation,
webhook verification, payload parsing (text, buttons, lists, captions, voice notes, echoes, statuses), outbound formatting, Graph API
send + mark-read with a mock `fetch`, de-duplication, a full WhatsApp booking, state surviving a restart, echo → pause → auto-resume,
owner pause/resume, urgent-while-paused, and the owner dashboard API on a running server (84 checks). You can still run the conversation
suite against your own server: `DATA_FILE=/tmp/crd-test.json PORT=3311 npm start`, then `BASE=http://localhost:3311 npm run test:conversations`.

---

## 🎬 2-minute demo script (for the clinic meeting)

**Before the meeting (1 min):** open the Render URL so it wakes up, then click **↺ Reset demo**. Keep the landing page open on the laptop
(chat and dashboard side by side). Scan the QR with your phone, or hand the phone to the doctor. For a GP, use `/?clinic=general`.

| Time | Do / type | Say |
|---|---|---|
| 0:00 | Show the landing page | "How many WhatsApp messages come in while you're with a patient, or after 9 PM? Each one that waits is a patient who may book elsewhere." |
| 0:15 | On the phone, type **`Root canal ka kitna kharcha hai?`** | "Instant, correct answer from *your* price list, in the patient's language." |
| 0:30 | Type **`kal shaam ko appointment milega?`** and tap a slot | "It only offers *free* slots from your timings. No double-booking." |
| 0:45 | Type **`Root canal`**, then **`Rahul Patil 9876543210`**, then **`haan`** | "Name, number, confirmation and a booking reference. Done in 20 seconds, even at midnight." |
| 1:05 | Point at the dashboard: the new **🤖 AI booked** row and the new enquiry with its AI summary | "Your staff sees everything live: no notebook, no missed calls." |
| 1:20 | Type **`bahut dard aur sujan hai`** | "Emergencies are never left waiting. It gives your number, 108 advice, and a red **URGENT** card appears for you." |
| 1:40 | Show **Needs staff reply** (*"Do you accept Star Health cashless?"*) and the stats (after-hours answered) | "When it doesn't know, it doesn't guess. It asks you. And it never gives medical advice." |
| 1:50 | Close | "We can put this on your clinic's WhatsApp number in a few days, with your prices and timings. Want to try a 14-day pilot?" |

Optional extras if they're engaged: `reschedule my appointment`, then `9876543210`, then `parso 11 baje`, then `haan`. Or `Are you open on Sunday?`.
Or switch to **City Care Clinic** and type `bukhar hai, kal subah doctor milenge?`.

## 💰 Suggested pricing talk-track (SUGGESTIONS ONLY, validate with real clinics)

> These numbers are suggestions to test in early conversations, not researched market rates.

- **One-time setup: ₹4,999–₹9,999.** WhatsApp Business API number onboarding, loading your prices, timings, doctors and FAQs,
  staff walkthrough.
- **Monthly: ₹1,999–₹3,999 per clinic.** Starter (1–2 doctors) at the lower end. Multi-doctor clinics, appointment
  reminders, a Marathi tone and monthly reports at the higher end.
- **WhatsApp/Meta message charges** (e.g. reminder templates) are passed through at cost. Check Meta's current India rates.
- **Founding-clinic offer:** a 14-day free pilot, or setup fee waived for the first 5 clinics in exchange for a testimonial.
- **ROI line:** "One root-canal patient is ₹4,000–₹7,000. If this saves even one missed patient a month, it pays for itself."
- Avoid per-message pricing for the clinic. A flat monthly fee is easier for them to say yes to.

## Caveats (prototype)

- Real WhatsApp needs a Meta app + (for the clinic's existing number) coexistence onboarding — see SETUP-WHATSAPP.md.
- One booking per 30-min slot per clinic (no per-doctor calendars, no slot capacity, no buffer times, no holidays).
- The rule engine covers common phrasings, not everything. Unknown messages go to the staff queue by design.
- The owner PIN is a demo-grade shared secret (no user accounts). Change `OWNER_PIN` for anything real, and add proper auth
  before storing real patient data. Plan for DPDP Act consent and data-retention before going live.
- Conversation state is persisted (JSON file or Postgres) and expires after 6 h of silence. On Render's free plan without
  `DATABASE_URL` the JSON file is wiped on every restart — use Postgres for a real clinic.
- The Maps link and phone numbers in the presets are placeholders.
