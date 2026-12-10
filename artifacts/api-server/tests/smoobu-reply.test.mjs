import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import {
  buildSmoobuMessage, changedSince, conversationOf, isBookingId, newestId, sendPath, signedHeaders, SMOOBU_REASON_MESSAGES,
  smoobuOutcomeOf, smoobuReplyAvailability, smoobuReplyMode,
} from "../src/lib/smoobu-reply-core.ts";

test("mode is off unless test or live is set", () => {
  assert.equal(smoobuReplyMode(undefined), "off");
  assert.equal(smoobuReplyMode("LIVE"), "live");
  assert.equal(smoobuReplyMode(" test "), "test");
  assert.equal(smoobuReplyMode("on"), "off");
});

test("booking ids are digits only", () => {
  assert.equal(isBookingId("12345678"), true);
  assert.equal(isBookingId("1079-14567017"), false);
  assert.equal(isBookingId("../threads"), false);
  assert.equal(isBookingId(123), false);
});

test("the message is plain text, trimmed, up to 4,000 characters, with no subject", () => {
  assert.deepEqual(buildSmoobuMessage("  Hi Sam,\r\nsee you at 3pm\u0007 "), { messageBody: "Hi Sam,\nsee you at 3pm" });
  assert.throws(() => buildSmoobuMessage("   "));
  assert.throws(() => buildSmoobuMessage("x".repeat(4001)));
  assert.equal(buildSmoobuMessage("x".repeat(4000)).messageBody.length, 4000);
});

test("POST requests are signed over the exact body, like the read side", () => {
  const body = JSON.stringify({ messageBody: "Hello" });
  const path = sendPath("123");
  const headers = signedHeaders({ method: "post", path, body, key: "KEY", secret: "SECRET", timestamp: "2026-12-10T12:00:00Z", nonce: "11111111-1111-4111-8111-111111111111" });
  const canonical = ["POST", "/api/reservations/123/messages/send-message-to-guest", "", "2026-12-10T12:00:00Z", "11111111-1111-4111-8111-111111111111", createHash("sha256").update(body).digest("hex"), "KEY"].join("\n");
  assert.equal(headers["X-Signature"], createHmac("sha256", "SECRET").update(canonical).digest("base64"));
  assert.equal(headers["X-API-Key"], "KEY");
  assert.equal(headers["X-Timestamp"], "2026-12-10T12:00:00Z");
  // A different body gives a different signature.
  assert.notEqual(signedHeaders({ method: "POST", path, body: "{}", key: "KEY", secret: "SECRET", timestamp: "2026-12-10T12:00:00Z", nonce: "11111111-1111-4111-8111-111111111111" })["X-Signature"], headers["X-Signature"]);
});

test("Smoobu's answers map to sent, failed or unknown, and a refused key raises an alert", () => {
  assert.equal(smoobuOutcomeOf(201, { status: 201, title: "Resource created successfully" }).status, "sent");
  assert.equal(smoobuOutcomeOf(400, { validation_messages: { messageBody: { isEmpty: "required" } } }).reason, "bad_request");
  const key = smoobuOutcomeOf(401, { title: "Authentication required" });
  assert.deepEqual([key.status, key.reason, key.alert], ["failed", "bad_key", true]);
  assert.equal(smoobuOutcomeOf(404, {}).reason, "not_found");
  assert.equal(smoobuOutcomeOf(429, {}).message, SMOOBU_REASON_MESSAGES.too_many);
  // A timeout or server error may or may not have gone: never "failed", never retried.
  assert.equal(smoobuOutcomeOf(null, null).status, "unknown");
  assert.equal(smoobuOutcomeOf(502, null).status, "unknown");
  assert.match(smoobuOutcomeOf(null, null).message, /check the conversation in Smoobu/);
});

test("the conversation is read in id order with guest (type 1) and our (type 2) messages, across pages", () => {
  const pages = [
    { page_count: 2, messages: [{ id: 12, type: 2, message: "We look forward to it" }, { id: 3, type: 1, messageHtml: "<p>Hi, can we<br>check in early?</p>" }] },
    { messages: [{ id: 15, type: 1, message: "Thanks!", created_at: "2026-12-10 09:30:00" }, { id: 12, type: 2, message: "We look forward to it" }] },
  ];
  const messages = conversationOf(pages);
  assert.deepEqual(messages.map((m) => [m.id, m.direction]), [["3", "in"], ["12", "out"], ["15", "in"]]);
  assert.equal(messages[0].text, "Hi, can we\ncheck in early?");
  assert.equal(messages[2].at, "2026-12-10T09:30:00");
  assert.equal(newestId(messages), "15");
  assert.equal(newestId([]), null);
});

test("a reply is held back if anything arrived since the box was opened", () => {
  const messages = conversationOf([{ messages: [{ id: 1, type: 1, message: "a" }, { id: 2, type: 1, message: "b" }] }]);
  assert.equal(changedSince(messages, "2"), false);
  assert.equal(changedSince(messages, "1"), true);
  assert.equal(changedSince([], null), false);
  assert.equal(changedSince(messages, null), true);
});

test("the Reply box needs test or live mode, the sending key for live, and a listed sender", () => {
  assert.equal(smoobuReplyAvailability({ mode: "off", keyReady: true, senderName: "Neha" }).enabled, false);
  assert.equal(smoobuReplyAvailability({ mode: "test", keyReady: false, senderName: "Neha" }).enabled, true);
  assert.match(smoobuReplyAvailability({ mode: "live", keyReady: false, senderName: "Neha" }).reason, /aren't set up/);
  assert.equal(smoobuReplyAvailability({ mode: "live", keyReady: true, senderName: "Neha" }).enabled, true);
  assert.match(smoobuReplyAvailability({ mode: "live", keyReady: true, senderName: null }).reason, /aren't set up to send/);
});

test("the reply endpoint takes only the text and the last message seen", async () => {
  const { SendSmoobuReplyBody } = await import("../../../lib/api-zod/src/generated/api.ts");
  assert.deepEqual(SendSmoobuReplyBody.parse({ text: "Hi", lastSeenMessageId: "15", staff: "Ed", bookingId: "999" }), { text: "Hi", lastSeenMessageId: "15" });
  assert.equal(SendSmoobuReplyBody.safeParse({ text: "x".repeat(4001), lastSeenMessageId: null }).success, false);
});
