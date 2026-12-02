import type { WhatsappLine } from "@workspace/api-client-react";

// Which of our WhatsApp numbers a conversation is on, in plain words. Both are
// public business numbers, so they are shown in full.
export const WHATSAPP_LINE_LABELS: Record<WhatsappLine, string> = { main: "Main · 07418 605601", ed: "Ed's · 07732 727119", other: "Other number" };
