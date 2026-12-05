// Addendum B — the one place that prices a ticket. A ticket is priced when its order is
// created and never changes afterward. Promo codes supply a per-unit discount (slice 2);
// slice 1 always passes discount 0. All math is integer cents, no floating point.

export interface UnitInput {
  price_cents: number; // the ticket type's list price
  fee_cents: number; // the ticket type's service fee, never discounted
  tax_rate_bps: number; // the event's tax rate in basis points
  discount_cents?: number; // per-unit promo discount, 0 when no code applies
}

export interface UnitPrice {
  price_paid_cents: number; // price_cents - discount (never below 0)
  discount_cents: number;
  fee_cents: number;
  tax_cents: number;
}

// Tax = (price_paid + fee) * bps / 10000, rounded to the nearest cent, halves up.
// Integer-only: floor((base*bps + 5000) / 10000) == round-half-up(base*bps/10000).
export function taxCents(baseCents: number, taxRateBps: number): number {
  return Math.floor((baseCents * taxRateBps + 5000) / 10000);
}

export function priceUnit(input: UnitInput): UnitPrice {
  const discount = Math.min(input.discount_cents ?? 0, input.price_cents);
  const price_paid_cents = input.price_cents - discount;
  const fee_cents = input.fee_cents;
  return {
    price_paid_cents,
    discount_cents: discount,
    fee_cents,
    tax_cents: taxCents(price_paid_cents + fee_cents, input.tax_rate_bps),
  };
}

// Per-unit promo discount for a ticket type. percent floors; amount caps at the price.
// Eligibility (which ticket types a code applies to) is decided by the caller.
export function discountFor(
  priceCents: number,
  discountType: "percent" | "amount",
  discountValue: number,
): number {
  if (discountType === "percent") return Math.floor((priceCents * discountValue) / 100);
  return Math.min(discountValue, priceCents);
}

export interface OrderTotals {
  subtotal_cents: number;
  discount_cents: number;
  fees_cents: number;
  tax_cents: number;
  total_cents: number;
}

// Aggregate order money: each line contributes quantity copies of one priced unit.
// total = subtotal - discount + fees + tax.
export function orderTotals(lines: { quantity: number; unit: UnitPrice; list_price_cents: number }[]): OrderTotals {
  let subtotal = 0, discount = 0, fees = 0, tax = 0;
  for (const { quantity, unit, list_price_cents } of lines) {
    subtotal += quantity * list_price_cents;
    discount += quantity * unit.discount_cents;
    fees += quantity * unit.fee_cents;
    tax += quantity * unit.tax_cents;
  }
  return {
    subtotal_cents: subtotal,
    discount_cents: discount,
    fees_cents: fees,
    tax_cents: tax,
    total_cents: subtotal - discount + fees + tax,
  };
}
