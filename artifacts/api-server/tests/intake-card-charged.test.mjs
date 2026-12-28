import assert from "node:assert/strict";
import test from "node:test";
import { cardCharged, findCardBill } from "../src/lib/intake-rules.ts";

const email = (subject, body, from = "support@pricelabs.co") => [
  { subject, from },
  [{ source: { source_type: "email_body" }, base64: Buffer.from(body).toString("base64") }],
];

test("PriceLabs card receipt is seen as already paid", () => {
  const r = cardCharged(...email("PriceLabs - Your recurring payment for Dynamic Pricing was successful",
    "<p>Hello Ed,</p><p>Your payment of 394.5 USD (including applicable taxes) has been charged to your payment method successfully.</p><p>You can view the invoice by visiting the billing page.</p>"));
  assert.deepEqual(r, { amount: "394.5 USD", total: 394.5, currency: "USD" });
});

test("an ordinary invoice email is not a card receipt", () => {
  assert.equal(cardCharged(...email("Invoice INV-0042 from Acme Plumbing", "Please find attached your invoice. Payment is due in 14 days.", "accounts@acme.co.uk")), null);
  assert.equal(cardCharged(...email("Your subscription renews soon", "Your card will be charged £20 on 1 January.")), null);
});

test("a card receipt matches the supplier's Xero bill around the same date", () => {
  const card = { keys: ["pricelabssupport", "pricelabs"], receivedAt: new Date("2026-12-25T18:08:00Z"), total: 394.5 };
  const bill = (key, billDate, total) => ({ key, billDate, total });
  // Dext recorded it in pounds: the only PriceLabs bill in the window still counts.
  assert.deepEqual(findCardBill(card, [bill("pricelabs", "2026-12-25", 311.2), bill("acmeplumbing", "2026-12-25", 394.5)]), bill("pricelabs", "2026-12-25", 311.2));
  // Two PriceLabs bills: only the one with the same total counts.
  assert.deepEqual(findCardBill(card, [bill("pricelabs", "2026-12-20", 311.2), bill("pricelabs", "2026-12-26", 394.5)]), bill("pricelabs", "2026-12-26", 394.5));
  assert.equal(findCardBill(card, [bill("pricelabs", "2026-12-20", 300), bill("pricelabs", "2026-12-26", 310)]), null);
  // Last month's bill is too early.
  assert.equal(findCardBill(card, [bill("pricelabs", "2026-11-25", 394.5)]), null);
});
