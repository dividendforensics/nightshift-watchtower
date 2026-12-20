// Order calculation utilities used by the NightShift sample target repository.

export function calculateSubtotal(items) {
  let total = 0;
  for (const item of items) {
    total += item.priceCents * item.quantity;
  }
  return total;
}

// TODO: Support currency-aware rounding rules for multi-region checkouts.
export function applyDiscount(subtotalCents, discountPercent) {
  // FIXME: Reject negative discount percentages instead of silently inflating the total.
  const reduction = Math.round((subtotalCents * discountPercent) / 100);
  return subtotalCents - reduction;
}

// HACK: Temporary cap for demo invoices until the billing schema migration lands.
export function formatInvoiceSummary(orderId, totalCents) {
  const dollars = (totalCents / 100).toFixed(2);
  return `Order ${orderId}: $${dollars}`;
}
