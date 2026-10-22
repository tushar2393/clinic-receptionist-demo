# Putting the receptionist on real WhatsApp

This guide is in plain language. It has two parts:

1. **Test it on Meta's free test number** (about 30–60 minutes, no clinic involvement). Do this first.
2. **Go live on the clinic's existing number** while staff keep using the WhatsApp Business app on the clinic phone
   ("coexistence").

Meta's screens change often. If a button has moved, search the Meta docs for the name in **bold**.
Checked against Meta's docs in October 2026.

---

## What you end up with

- Patients message the clinic's normal WhatsApp number. The bot answers FAQs, books, reschedules and cancels, in English or Hinglish.
- Staff can still open the **WhatsApp Business app** on the clinic phone, see every chat (the bot's replies too), and reply.
- **When a staff member replies from the phone, the bot goes quiet for that patient for 30 minutes**, so it never talks over a human.
  You can change the 30 minutes with `WHATSAPP_HUMAN_TAKEOVER_MINUTES`.
- The owner dashboard (`/owner`) shows the real WhatsApp chats, bookings and urgent cases. A **📱 WhatsApp patients** card has
  a **Pause bot / Resume bot** button for each patient.

---

## Part 1 — Test with Meta's free test number

### 1. Create the Meta app

1. Go to <https://developers.facebook.com/apps> and log in with Facebook. Register as a developer if it asks.
2. Click **Create app**. Pick the use case **Connect with customers through WhatsApp** (it may also be listed under "Other → Business").
3. Connect a **business portfolio** (create one if you have none). Use your own business for now. The clinic's portfolio comes later.
4. Open **WhatsApp → API Setup** in the left menu. Meta gives you:
   - a **test phone number** (free, it can only message up to 5 numbers you add),
   - its **Phone number ID**, a long number. This is `WHATSAPP_PHONE_NUMBER_ID`. It is **not** the phone number.
   - a **temporary access token**, valid for about 24 hours. This is `WHATSAPP_TOKEN` for testing.
5. Under **To**, add your own mobile number and confirm it with the code WhatsApp sends you.
6. Open **App settings → Basic** and click **Show** next to **App secret**. This is `WHATSAPP_APP_SECRET`.

### 2. Put the app online

The webhook has to be reachable on the internet over HTTPS. Two ways:

- **Render** (already set up in `render.yaml`): deploy and use `https://<your-app>.onrender.com`. On the free plan the server
  sleeps after 15 minutes of inactivity and takes about 30 seconds to wake up. Meta retries, but for a real clinic use a paid instance
  (no sleeping) **and** set `DATABASE_URL` (Neon or Supabase Postgres), because the free disk is wiped on every restart.
- **Your laptop** for a quick test: `npm run build && npm start`, then expose port 3000 with a tunnel such as
  `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`. Use the https URL it prints.

### 3. Set the environment variables

| Variable | What to put | Secret? |
| --- | --- | --- |
| `CLINIC_ID` | Which clinic in `src/server/clinics.ts` answers on WhatsApp, e.g. `dental` | no |
| `WHATSAPP_TOKEN` | The access token (temporary for testing, then a permanent one, see step 6) | **yes** |
| `WHATSAPP_PHONE_NUMBER_ID` | The Phone number ID from API Setup | yes |
| `WHATSAPP_VERIFY_TOKEN` | Any random password you make up, e.g. `clinic-7f3k29xq`. You paste the same text into Meta in step 4 | **yes** |
| `WHATSAPP_APP_SECRET` | The App secret from App settings → Basic. Used to check that webhooks really come from Meta | **yes** |
| `WHATSAPP_GRAPH_VERSION` | `v26.0` (the latest Graph API version in Oct 2026) | no |
| `WHATSAPP_HUMAN_TAKEOVER_MINUTES` | `30` (0 turns the auto-pause off) | no |
| `DATABASE_URL` | Postgres URL, strongly recommended for a real clinic | **yes** |
| `OWNER_PIN` | Change it from `1234` before real patients use it | **yes** |

On Render: **Dashboard → your service → Environment**. Secrets are already marked `sync: false` in `render.yaml`, so Render asks
for them and never stores them in git. Restart the service after changing them.

Check: open `https://<your-app>/healthz`. You should see `"whatsapp":{"live":true,...}`. `"receiving":true,"sending":false` means the
token or phone number ID is missing: the bot then only *logs* its replies ("dry run").

### 4. Connect the webhook

1. In the Meta app open **WhatsApp → Configuration → Webhook → Edit**.
2. **Callback URL:** `https://<your-app>/webhook/whatsapp`
3. **Verify token:** exactly the same text as `WHATSAPP_VERIFY_TOKEN`.
4. Click **Verify and save**. If it fails, the server isn't reachable, the URL is wrong, or the two tokens don't match.
5. Under **Webhook fields**, click **Subscribe** next to **`messages`**.

### 5. Try it

Send "Hi" from your phone to the test number. You should get the clinic's welcome message within a few seconds. Try
"kal 5 baje cleaning ka appointment" and finish a booking. Then open `/owner`: the booking, the chat and the
**📱 WhatsApp patients** card are all there.

If nothing comes back, check the server logs. `Bad signature` (401) means `WHATSAPP_APP_SECRET` is wrong.
`WhatsApp API 401` means the token expired. Temporary tokens last about 24 hours.

### 6. Get a permanent token (before the clinic uses it)

1. Open <https://business.facebook.com/settings> → **Users → System users** → **Add**. Pick role **Admin**.
2. **Assign assets**: your app (full control) and the WhatsApp account (full control).
3. **Generate new token**: choose the app, set expiry to **Never**, and tick `whatsapp_business_messaging` and
   `whatsapp_business_management`.
4. Put it in `WHATSAPP_TOKEN` and restart.
5. Add a payment method in **Billing Hub**. Since **1 Oct 2026**, Meta charges for service replies after the first **1,000 a month**
   per number. Without a card, replies stop once those 1,000 free ones are used up.

---

## Part 2 — Go live on the clinic's existing number (coexistence)

### What coexistence means

The clinic keeps its **WhatsApp Business app** on the phone, with the same number and the same chats, **and** the same number is
connected to the Cloud API (this bot). WhatsApp keeps both in sync:

- Messages the bot sends show up in the phone app.
- Messages staff send from the phone app reach us as **`smb_message_echoes`** webhooks. That is what pauses the bot.
- Up to **6 months** of 1:1 chat history and the phone's WhatsApp contacts can be synced, if the owner agrees during setup.

### Check these first

- The number must be on the **WhatsApp Business app**, not the normal personal WhatsApp. If the clinic uses personal WhatsApp,
  move it to the Business app first: install WhatsApp Business on the same phone and it offers to move the account. Then use it for a while.
- Business app **version 2.24.17 or newer**.
- India **is supported**. Meta's page doesn't list countries, but partner docs say only Nigeria and South Africa are excluded
  (I couldn't confirm this on a Meta page).
- The number should have been used in the Business app for **at least 7 days** (Wati says 30–60 days is safer; Gupshup says 3 months).
  This comes from BSP documentation; Meta's page doesn't state a number.
- **Open the Business app on the phone at least every 13–14 days**, or Meta disconnects the API. Don't uninstall it.
- The phone must be with the owner during setup (QR scan), with the app open and online.

### Things that change for the clinic after connecting

From Meta's feature table:

- **Turned off in the app:** disappearing messages, view-once messages, live location (1:1 chats), and **broadcast lists**
  (existing ones become read-only, new ones can't be made).
- **Unlinked:** WhatsApp Web/Desktop on other devices. They have to be linked again afterwards. **WhatsApp for Windows and WearOS
  are not supported.** Messages read there show a placeholder, and messages from those devices don't reach the bot.
- **Not synced to the API:** group chats, calls, catalog, status, channels, labels, quick replies, greeting and away messages.
  They keep working in the app but the bot doesn't see them.
  **Turn off the app's own greeting/away messages** so patients don't get two welcome messages.
- Speed is fixed at 20 messages per second, which is plenty for a clinic.
- Replies staff type in the phone app stay **free**. Only messages the bot sends through the API are billed.

### The catch: who can run the coexistence sign-up

Meta's docs say coexistence sign-up has to go through **Embedded Signup**, and the app running it **"must already be a Solution
Partner or Tech Provider."** A plain developer app like the one from Part 1 can't onboard an existing Business-app number by itself.
(A plain app *can* use the clinic number if the clinic deletes its WhatsApp account first. Then they lose the phone app and their chat
history, which is exactly what they don't want.)

There are two ways to get there.

**Option A: become a Tech Provider yourself.** This keeps all the code in this repo as it is.
1. **Verify your business** with Meta (Business settings → Security centre → Business verification). You'll need GST, Udyam or
   other company documents plus a website or domain in the business's name. Usually takes a few days to two weeks.
2. In the app dashboard, start **Become a Tech Provider** and pass **App Review** for *Advanced access* to
   `whatsapp_business_messaging` and `whatsapp_business_management`. Meta asks for screen-recording videos of sending a message and
   creating a template.
3. Add an **Embedded Signup** button to a small web page (Meta's JavaScript SDK), using a configuration ID from **Facebook Login for
   Business**, with `featureType: "whatsapp_business_app_onboarding"`. **This page isn't built yet; it's the next coding task.** After
   the flow, the page exchanges the returned code for a business token, subscribes your app to the clinic's WhatsApp account, and
   within 24 hours calls the "SMB app data" API to sync contacts and history.
4. In **WhatsApp → Configuration → Webhook fields**, also subscribe to **`smb_message_echoes`** (needed for the human-takeover pause),
   plus `account_update`, `history` and `smb_app_state_sync` (Meta requires them for coexistence; this server receives and logs them).

**Option B: use a BSP that supports coexistence.** It's faster, but you work inside their product.
Interakt, AiSensy, Gupshup, 360dialog and Wati all advertise coexistence for Indian numbers. They run the Embedded Signup page for
you. Most give you their own inbox and chatbot builder rather than passing Meta's raw webhooks to this server. Some (360dialog,
Gupshup's partner API) forward the webhooks and let you send through their API. Using this code with them means a small adapter: a
different send URL, auth header and signature header. **I haven't built or tested that.**

### The clinic owner's steps on the day

These are the same with Option A and Option B.

1. Have the clinic phone in hand, **WhatsApp Business app updated**, app open, phone on Wi-Fi or data and charged.
2. On a laptop, open the sign-up link (your Embedded Signup page, or the BSP's **Connect existing WhatsApp Business app** button)
   and log in with the clinic's Facebook account.
3. Choose **Connect your existing WhatsApp Business app** and enter the clinic's number. With Embedded Signup v4 it detects the
   number automatically.
4. Check the business profile Meta shows (name, photo, category) and pick or create the **business portfolio**.
5. A **QR code** appears on the laptop, and WhatsApp also sends the phone a message with a link to it. In the Business app, follow the
   prompt (**Connect** → **Connect to the Business Platform**) and **scan the QR code**. Tap **Confirm** to share chat history
   (optional but recommended).
6. Confirm the account name, choose time zone **Asia/Kolkata**, accept the terms and click **Finish**.
7. **Keep the app open for a few minutes** while history and contacts sync. The app then says it is connected to the API.
8. Re-link WhatsApp Web on the reception computer if they used it (not WhatsApp for Windows).
9. Turn **off** the Business app's greeting and away messages.

Then on your side: put the clinic's **Phone number ID** in `WHATSAPP_PHONE_NUMBER_ID`, set a token that can message for that
account, set `CLINIC_ID`, restart, and send a test "Hi" from another phone.

To disconnect later, the owner opens **Business app → Settings → Account → Business Platform → Disconnect Account**.

### Costs in India (Meta's rates from 1 Oct 2026; BSPs add their own margin)

- Patient messages first → the bot's replies are **service** messages: the first **1,000 per month per number are free**, then about
  **₹0.115 each**.
- **Appointment reminders** sent later than 24 hours after the patient's last message need a pre-approved **utility template**:
  about **₹0.115 each** (cheaper at high volume), and charged even inside the 24-hour window. (Reminders aren't built yet.)
- Marketing templates: about ₹0.86 each.
- Messages staff send from the phone app: free.

Meta publishes the rates as CSV/PDF on <https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing>.
The ₹ figures above come from news coverage of that rate card (Mint and BusinessWorld, Oct 2026), so check the CSV before you
quote a clinic.

---

## How the bot behaves (for staff)

- A staff member replies from the phone app → the bot is silent for that patient for 30 minutes after **each** staff message. It
  still logs the patient's messages and still raises an **🚨 Urgent** card if they describe an emergency.
- The owner can **Pause bot** (24 hours) or **Resume bot** for any patient on the dashboard.
- Voice notes, photos and stickers get a polite "please type your question, or call us" reply.
- The bot only ever replies to a patient who messaged first, so it stays inside WhatsApp's 24-hour window and needs no templates.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| "Verify and save" fails | URL not reachable over https, the Render service is asleep, or the verify token doesn't match |
| Server log `Bad signature` / 401 | `WHATSAPP_APP_SECRET` is wrong (it is the **App secret**, not the token) |
| `WhatsApp API 401` / code 190 | Token expired (temporary tokens last ~24 h) → use a System User token |
| `code 131030` | Test number: the recipient isn't in the allowed "To" list |
| `code 131047` | More than 24 h since the patient's last message → needs a template |
| Bot keeps talking while staff reply | `smb_message_echoes` isn't subscribed, or the number isn't on coexistence |
| `ignoring webhook for phone_number_id` | `WHATSAPP_PHONE_NUMBER_ID` is for a different number than the one messaging |

## Sources

- Meta: Onboard WhatsApp Business app users (coexistence) —
  <https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users>
- Meta: Embedded Signup flow screens (QR step) —
  <https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/default-flow>
- Meta: Become a Tech Provider —
  <https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/get-started-for-tech-providers>
- Meta: Pricing — <https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing>
- Meta: Graph API versions — <https://developers.facebook.com/docs/graph-api/changelog/>
- 360dialog coexistence notes (13-day app-open rule) — <https://docs.360dialog.com/docs/resources/phone-numbers/coexistence>
