import type { WhatsappLine } from "@workspace/api-client-react";

// Which of our WhatsApp numbers a conversation is on, in plain words.
export const WHATSAPP_LINE_LABELS: Record<WhatsappLine, string> = { main: "Main number", ed: "Ed's number", other: "Other number" };
