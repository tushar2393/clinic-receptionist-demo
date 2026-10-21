// WhatsApp Cloud API webhook — STUB. Nothing here sends real WhatsApp messages.
//
// TODO (to go live on WhatsApp):
//  1. Create a Meta app + WhatsApp Business Account, add the clinic's number, get a permanent access token.
//  2. Set env: WHATSAPP_VERIFY_TOKEN (any secret string), WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APP_SECRET.
//  3. In the Meta dashboard set the webhook URL to https://<your-app>/webhook/whatsapp and subscribe to "messages".
//  4. Verify the X-Hub-Signature-256 header with WHATSAPP_APP_SECRET (needs the raw request body).
//  5. Map each phone_number_id -> clinic id (multi-clinic), instead of the single default below.
//  6. Implement sendWhatsApp(): POST https://graph.facebook.com/v20.0/<PHONE_NUMBER_ID>/messages
//     with {messaging_product:"whatsapp", to, type:"text", text:{body}}; map quickReplies to
//     interactive "button" messages (max 3) or a "list" message (max 10 rows).
//  7. Outside the 24-hour customer-care window, reminders must use pre-approved template messages.
//  8. De-duplicate by message id (Meta retries webhooks) and respond 200 fast (process async).
import type { Request, Response, Router } from "express";
import express from "express";
import type { ConversationEngine, OutboundMessage } from "../engine/types.js";
import { DEFAULT_CLINIC_ID } from "../clinics.js";

export function whatsappRouter(engine: ConversationEngine): Router {
  const r = express.Router();

  // Meta's one-time verification handshake.
  r.get("/", (req: Request, res: Response) => {
    const expected = process.env.WHATSAPP_VERIFY_TOKEN;
    if (expected && req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === expected) {
      res.status(200).send(String(req.query["hub.challenge"] ?? ""));
      return;
    }
    res.status(403).send("Forbidden");
  });

  // Inbound messages. Parses the Cloud API payload and runs the same engine as the web chat,
  // but only LOGS the replies (sending is a TODO).
  r.post("/", async (req: Request, res: Response) => {
    res.sendStatus(200); // acknowledge immediately, as Meta expects
    try {
      const value = req.body?.entry?.[0]?.changes?.[0]?.value;
      const msg = value?.messages?.[0];
      if (!msg) return;
      const text: string = msg.text?.body ?? msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title ?? msg.button?.text ?? "";
      if (!text) return;
      const replies = await engine.handle({
        channel: "whatsapp",
        clinicId: DEFAULT_CLINIC_ID, // TODO: look up by value.metadata.phone_number_id
        userId: String(msg.from),
        text,
        at: msg.timestamp ? new Date(Number(msg.timestamp) * 1000) : new Date(),
        profileName: value?.contacts?.[0]?.profile?.name,
      });
      for (const out of replies) await sendWhatsApp(String(msg.from), out);
    } catch (err) {
      console.error("WhatsApp webhook error", err);
    }
  });
  return r;
}

async function sendWhatsApp(to: string, out: OutboundMessage): Promise<void> {
  // TODO: call the Graph API here. Intentionally not implemented in the demo.
  console.log(`[whatsapp stub] would send to ${to}: ${out.text.slice(0, 120).replace(/\n/g, " ")}${out.quickReplies ? ` [buttons: ${out.quickReplies.join(" | ")}]` : ""}`);
}
