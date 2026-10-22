// Channel-agnostic conversation contract. The web chat (/api/chat) and the future WhatsApp Cloud API
// webhook (/webhook/whatsapp) both translate their payloads into InboundMessage and render OutboundMessage.

export interface InboundMessage {
  channel: "web" | "whatsapp" | string;
  clinicId: string;
  userId: string; // web: random session id; WhatsApp: the sender's wa_id (phone number)
  text: string;
  at?: Date;
  profileName?: string; // WhatsApp profile name, when available
  phoneHint?: string; // 10-digit Indian mobile derived from the WhatsApp number (pre-fills bookings)
}

/** A message to log in the conversation without generating a bot reply. */
export interface RecordedMessage {
  channel: string;
  clinicId: string;
  userId: string;
  from: "patient" | "staff" | "bot";
  text: string;
  at?: Date;
  profileName?: string;
  phoneHint?: string;
}

export interface OutboundMessage {
  text: string; // WhatsApp-style formatting: *bold*, _italic_, newlines
  quickReplies?: string[]; // web: chips; WhatsApp: up to 3 reply buttons or a list message
}

export interface ConversationEngine {
  /** Greeting for a brand-new conversation (web chat opens with this). */
  start(clinicId: string, channel: string, userId: string): Promise<OutboundMessage[]>;
  /** Handle one inbound patient message and return the replies to send back. */
  handle(msg: InboundMessage): Promise<OutboundMessage[]>;
  /** Log a patient/staff message without replying (human takeover, coexistence echoes). */
  record(msg: RecordedMessage): Promise<{ enquiryId: string }>;
  /** The owner-dashboard enquiry id and detected language for this conversation. */
  conversationInfo(clinicId: string, channel: string, userId: string): Promise<{ enquiryId: string | null; lang: "en" | "hi" }>;
  /** Forget in-memory conversation state (used by "Reset demo"). */
  resetSessions(clinicId?: string): void;
}
