import assert from "node:assert/strict";
import test from "node:test";
import { cardCharged } from "../src/lib/intake-rules.ts";

const email = (subject, body, from = "support@pricelabs.co") => [
  { subject, from },
  [{ source: { source_type: "email_body" }, base64: Buffer.from(body).toString("base64") }],
];

test("PriceLabs card receipt is seen as already paid", () => {
  const r = cardCharged(...email("PriceLabs - Your recurring payment for Dynamic Pricing was successful",
    "<p>Hello Ed,</p><p>Your payment of 394.5 USD (including applicable taxes) has been charged to your payment method successfully.</p><p>You can view the invoice by visiting the billing page.</p>"));
  assert.deepEqual(r, { amount: "394.5 USD" });
});

test("an ordinary invoice email is not a card receipt", () => {
  assert.equal(cardCharged(...email("Invoice INV-0042 from Acme Plumbing", "Please find attached your invoice. Payment is due in 14 days.", "accounts@acme.co.uk")), null);
  assert.equal(cardCharged(...email("Your subscription renews soon", "Your card will be charged £20 on 1 January.")), null);
});
