import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSendRequest, deliveryByMessageId, modeOf, outcomeOf, parseSenders, REASON_MESSAGES, replyAvailability,
  replyWindow, SendRequestError, sendWithRetry, windowLeftText, withDelivery,
} from "../src/lib/whatsapp-reply-core.ts";

const MAIN = "447418605601";
const ED = "447732727119";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const hoursAgo = (h) => new Date(NOW - h * 3_600_000).toISOString();

// --- Request building: from / to / staff / ref come from the DB and session ---

test("builds the request from the chat's number, the contact's number and the session's staff name", () => {
  const request = buildSendRequest({ ref: "abc-123", businessNumber: "+44 7418 605601", contactNumber: "447700900123", text: "  Hello there  ", staffName: "Neha" });
  assert.deepEqual(request, { ref: "abc-123", from: MAIN, to: "447700900123", text: "Hello there", staff: "Neha" });
});

test("replies from Ed's number when the guest messaged Ed's number (never defaults to main)", () => {
  assert.equal(buildSendRequest({ ref: "r1", businessNumber: ED, contactNumber: "447700900123", text: "Hi", staffName: "Ed" }).from, ED);
  assert.throws(() => buildSendRequest({ ref: "r1", businessNumber: null, contactNumber: "447700900123", text: "Hi", staffName: "Neha" }), SendRequestError);
  assert.throws(() => buildSendRequest({ ref: "r1", businessNumber: "", contactNumber: "447700900123", text: "Hi", staffName: "Neha" }), SendRequestError);
});

test("rejects bad numbers, refs, empty or long text and a missing staff name", () => {
  const ok = { ref: "r1", businessNumber: MAIN, contactNumber: "447700900123", text: "Hi", staffName: "Neha" };
  assert.throws(() => buildSendRequest({ ...ok, contactNumber: "123" }), SendRequestError);
  assert.throws(() => buildSendRequest({ ...ok, contactNumber: "1234567890123456" }), SendRequestError);
  assert.throws(() => buildSendRequest({ ...ok, ref: "has space" }), SendRequestError);
  assert.throws(() => buildSendRequest({ ...ok, ref: "x".repeat(101) }), SendRequestError);
  assert.throws(() => buildSendRequest({ ...ok, text: "   " }), SendRequestError);
  assert.throws(() => buildSendRequest({ ...ok, text: "x".repeat(4097) }), SendRequestError);
  assert.equal(buildSendRequest({ ...ok, text: "x".repeat(4096) }).text.length, 4096);
  assert.throws(() => buildSendRequest({ ...ok, staffName: " " }), SendRequestError);
});

test("strips control characters but keeps new lines", () => {
  assert.equal(buildSendRequest({ ref: "r1", businessNumber: MAIN, contactNumber: "447700900123", text: "Line 1\r\nLine\u0007 2", staffName: "Neha" }).text, "Line 1\nLine 2");
});

test("sender names come from the WHATSAPP_REPLY_SENDERS list, keyed by email (case-insensitive)", () => {
  const senders = parseSenders(" Neha@Example.org = Neha , ed@example.org=Ed,broken, =NoEmail");
  assert.equal(senders.get("neha@example.org"), "Neha");
  assert.equal(senders.get("ed@example.org"), "Ed");
  assert.equal(senders.size, 2);
  assert.equal(parseSenders(undefined).size, 0);
});

// --- Answer -> status and message ---

test("maps each ops server answer to a status and the right message", () => {
  assert.deepEqual(outcomeOf(200, { ok: true, status: "sent", mode: "live", message_id: "wamid.ABC" }), { status: "sent", reason: null, messageId: "wamid.ABC", message: REASON_MESSAGES.sent, alert: false });
  const testMode = outcomeOf(200, { ok: true, status: "test", mode: "test" });
  assert.equal(testMode.status, "test");
  assert.match(testMode.message, /Test – not sent/);
  const cases = [
    [400, "bad_request", "failed"], [401, "bad_key", "failed"], [403, "number_not_enabled", "failed"], [403, "staff_not_allowed", "failed"],
    [422, "outside_window", "failed"], [422, "undeliverable", "failed"], [429, "too_many", "failed"], [502, "provider_error", "failed"],
    [503, "switched_off", "failed"], [503, "not_configured", "failed"],
  ];
  for (const [http, reason, status] of cases) {
    const outcome = outcomeOf(http, { ok: false, status: "refused", mode: "live", reason });
    assert.equal(outcome.status, status, reason);
    assert.equal(outcome.reason, reason);
    assert.equal(outcome.message, REASON_MESSAGES[reason], reason);
  }
  assert.match(outcomeOf(422, { ok: false, reason: "outside_window" }).message, /reply on the phone/);
  assert.match(outcomeOf(429, { ok: false, reason: "too_many" }).message, /Try again shortly/);
});

test("a bad key raises an admin alert; other refusals don't", () => {
  assert.equal(outcomeOf(401, { ok: false, reason: "bad_key" }).alert, true);
  assert.equal(outcomeOf(403, { ok: false, reason: "staff_not_allowed" }).alert, false);
});

test("504 no_answer is unknown (may or may not have gone); 404 counts as switched off", () => {
  const unknown = outcomeOf(504, { ok: false, status: "unknown", mode: "live", reason: "no_answer" });
  assert.equal(unknown.status, "unknown");
  assert.match(unknown.message, /check WhatsApp on the phone/i);
  assert.equal(outcomeOf(404, null).reason, "switched_off");
  assert.equal(outcomeOf(418, { ok: false, reason: "teapot" }).message, REASON_MESSAGES.unexpected);
});

test("healthz mode: test and live show the box; off, 404 and nonsense hide it", () => {
  assert.equal(modeOf(200, { ok: true, mode: "live" }), "live");
  assert.equal(modeOf(200, { ok: true, mode: "test" }), "test");
  assert.equal(modeOf(200, { ok: true, mode: "off" }), "off");
  assert.equal(modeOf(404, null), "off");
  assert.equal(modeOf(500, { mode: "live" }), "off");
});

// --- Retries: same ref, network errors only ---

const ok = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const request = { ref: "11111111-2222-3333-4444-555555555555", from: MAIN, to: "447700900123", text: "Hi", staff: "Neha" };

test("a timeout followed by a retry sends with the same ref, once", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, ref: JSON.parse(init.body).ref, key: init.headers["X-Hinkley-Send-Key"] });
    if (calls.length === 1) throw new DOMException("The operation timed out.", "TimeoutError");
    return ok({ ok: true, status: "sent", mode: "live", message_id: "wamid.ONE", duplicate: calls.length > 1 });
  };
  const outcome = await sendWithRetry(request, { url: "https://ops.example/send", key: "k", fetchImpl });
  assert.equal(outcome.status, "sent");
  assert.equal(outcome.messageId, "wamid.ONE");
  assert.equal(outcome.attempts, 2);
  assert.deepEqual(calls.map((call) => call.ref), [request.ref, request.ref]);
  assert.equal(calls[0].key, "k");
});

test("gives up after two retries on network errors and reports unknown", async () => {
  let count = 0;
  const outcome = await sendWithRetry(request, { url: "https://ops.example/send", key: "k", fetchImpl: async () => { count++; throw new TypeError("fetch failed"); } });
  assert.equal(count, 3);
  assert.equal(outcome.status, "unknown");
  assert.equal(outcome.reason, "network");
});

test("never retries an HTTP answer, not even 502 or 504", async () => {
  for (const [status, body] of [[502, { ok: false, status: "failed", reason: "provider_error" }], [504, { ok: false, status: "unknown", reason: "no_answer" }], [429, { ok: false, reason: "too_many" }]]) {
    let count = 0;
    await sendWithRetry(request, { url: "https://ops.example/send", key: "k", fetchImpl: async () => { count++; return ok(body, status); } });
    assert.equal(count, 1, `HTTP ${status}`);
  }
});

// --- 24-hour window ---

test("the window runs 24 hours from the guest's last message", () => {
  const open = replyWindow(hoursAgo(21), NOW);
  assert.equal(open.open, true);
  assert.equal(open.closesAt, new Date(NOW + 3 * 3_600_000).toISOString());
  assert.equal(windowLeftText(open.msLeft), "Window closes in 3 h");
  assert.equal(windowLeftText(25 * 60_000), "Window closes in 25 min");
  assert.equal(replyWindow(hoursAgo(24), NOW).open, false);
  assert.equal(replyWindow(hoursAgo(30), NOW).open, false);
  assert.equal(replyWindow(null, NOW).open, false);
});

test("the Reply box is only enabled in test/live, on an enabled number, for a sender, inside the window", () => {
  const base = { mode: "live", senderName: "Neha", businessNumber: MAIN, enabledNumbers: [MAIN], lastInboundAt: hoursAgo(2), now: NOW };
  assert.equal(replyAvailability(base).enabled, true);
  assert.equal(replyAvailability({ ...base, mode: "test" }).enabled, true);
  assert.match(replyAvailability({ ...base, mode: "off" }).reason, /switched off/);
  assert.equal(replyAvailability({ ...base, businessNumber: ED }).reason, "Replies not enabled for this number.");
  assert.match(replyAvailability({ ...base, senderName: null }).reason, /aren't set up/);
  assert.equal(replyAvailability({ ...base, lastInboundAt: hoursAgo(25) }).reason, "Over 24 hours: reply on the phone.");
  assert.equal(replyAvailability({ ...base, lastInboundAt: null }).enabled, false);
});

// --- Delivery ticks matched by wamid ---

test("ticks are matched to replies by WhatsApp message id; the best status wins and failed beats all", () => {
  const statuses = [
    { waMessageId: "wamid.A", status: "sent" }, { waMessageId: "wamid.A", status: "read" }, { waMessageId: "wamid.A", status: "delivered" },
    { waMessageId: "wamid.B", status: "delivered" }, { waMessageId: "wamid.B", status: "failed", errorTitle: "Message undeliverable" },
    { waMessageId: "wamid.C", status: "queued" },
  ];
  const best = deliveryByMessageId(statuses);
  assert.deepEqual(best.get("wamid.A"), { delivery: "read", error: null });
  assert.deepEqual(best.get("wamid.B"), { delivery: "failed", error: "Message undeliverable" });
  assert.equal(best.has("wamid.C"), false);

  const messages = withDelivery([{ messageId: "wamid.A" }, { messageId: "wamid.B" }, { messageId: "wamid.Z" }, { messageId: null }], statuses);
  assert.deepEqual(messages.map((m) => [m.delivery, m.deliveryError]), [["read", null], ["failed", "Message undeliverable"], [null, null], [null, null]]);
});

// --- The browser can't choose who it goes to, from, or as ---

test("the reply endpoint's input drops any to / from / staff the browser sends", async () => {
  const { SendWhatsappReplyBody } = await import("../../../lib/api-zod/src/generated/api.ts");
  const parsed = SendWhatsappReplyBody.parse({ conversationId: "0123456789abcdef", text: "Hi", to: "447000000000", from: "447732727119", staff: "Ed", ref: "mine" });
  assert.deepEqual(parsed, { conversationId: "0123456789abcdef", text: "Hi" });
  assert.equal(SendWhatsappReplyBody.safeParse({ conversationId: "not-a-key", text: "Hi" }).success, false);
  assert.equal(SendWhatsappReplyBody.safeParse({ conversationId: "0123456789abcdef", text: "x".repeat(4097) }).success, false);
});
