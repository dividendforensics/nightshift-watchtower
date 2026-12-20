import assert from "node:assert/strict";
import test from "node:test";
import { applyDiscount, calculateSubtotal, formatInvoiceSummary } from "../src/orders.mjs";

test("calculateSubtotal sums priceCents multiplied by quantity", () => {
  const total = calculateSubtotal([
    { priceCents: 1200, quantity: 2 },
    { priceCents: 500, quantity: 1 }
  ]);
  assert.equal(total, 2900);
});

test("formatInvoiceSummary formats total cents as USD string", () => {
  assert.equal(formatInvoiceSummary("ORD-42", 2900), "Order ORD-42: $29.00");
});

test("applyDiscount rejects negative discount percentages", () => {
  assert.throws(() => applyDiscount(1000, -10), /negative/i);
});
