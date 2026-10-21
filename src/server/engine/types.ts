// Channel-agnostic conversation contract. The web chat (/api/chat) and the future WhatsApp Cloud API
// webhook (/webhook/whatsapp) both translate their payloads into InboundMessage and render OutboundMessage.

export interface InboundMessage {
  channel: "web" | "whatsapp" | string;
  clinicId: string;
  userId: string; // web: random session id; WhatsApp: the sender's wa_id (phone number)
  text: string;
  at?: Date;
  profileName?: string; // WhatsApp profile name, when available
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
  /** Forget in-memory conversation state (used by "Reset demo"). */
  resetSessions(clinicId?: string): void;
}
