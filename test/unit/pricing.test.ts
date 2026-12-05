import { describe, expect, it } from "vitest";
import { discountFor, orderTotals, priceUnit, taxCents } from "../../src/domain/pricing.js";

describe("taxCents — nearest cent, halves up", () => {
  it("rounds a plain percentage", () => {
    expect(taxCents(100, 1300)).toBe(13); // 13% of 100 = 13.00
    expect(taxCents(104, 1300)).toBe(14); // 13.52 -> 14
  });
  it("rounds an exact half up", () => {
    expect(taxCents(50, 100)).toBe(1); // 0.50 -> 1
    expect(taxCents(150, 100)).toBe(2); // 1.50 -> 2
  });
  it("is zero when the rate is zero", () => {
    expect(taxCents(99999, 0)).toBe(0);
  });
});

describe("priceUnit", () => {
  it("prices with fee and tax, no discount", () => {
    // price 1000, fee 200, tax 13% of (1000+200)=156
    expect(priceUnit({ price_cents: 1000, fee_cents: 200, tax_rate_bps: 1300 })).toEqual({
      price_paid_cents: 1000,
      discount_cents: 0,
      fee_cents: 200,
      tax_cents: 156,
    });
  });
  it("taxes the discounted price but never discounts the fee", () => {
    // discount 300 -> price_paid 700; tax 13% of (700+200)=117
    expect(priceUnit({ price_cents: 1000, fee_cents: 200, tax_rate_bps: 1300, discount_cents: 300 })).toEqual({
      price_paid_cents: 700,
      discount_cents: 300,
      fee_cents: 200,
      tax_cents: 117,
    });
  });
  it("caps a discount at the price so price_paid never goes negative", () => {
    const u = priceUnit({ price_cents: 1000, fee_cents: 0, tax_rate_bps: 0, discount_cents: 5000 });
    expect(u.price_paid_cents).toBe(0);
    expect(u.discount_cents).toBe(1000);
  });
});

describe("discountFor", () => {
  it("floors a percent discount", () => {
    expect(discountFor(999, "percent", 10)).toBe(99); // floor(99.9)
  });
  it("caps an amount discount at the price", () => {
    expect(discountFor(500, "amount", 800)).toBe(500);
    expect(discountFor(500, "amount", 300)).toBe(300);
  });
});

describe("orderTotals", () => {
  it("sums lines: total = subtotal - discount + fees + tax", () => {
    const unit = priceUnit({ price_cents: 1000, fee_cents: 200, tax_rate_bps: 1300, discount_cents: 300 });
    const totals = orderTotals([{ quantity: 2, unit, list_price_cents: 1000 }]);
    expect(totals).toEqual({
      subtotal_cents: 2000,
      discount_cents: 600,
      fees_cents: 400,
      tax_cents: 234, // 117 * 2
      total_cents: 2000 - 600 + 400 + 234,
    });
  });
  it("a priced unit with a fee is not free even at price 0", () => {
    const unit = priceUnit({ price_cents: 0, fee_cents: 150, tax_rate_bps: 0 });
    const totals = orderTotals([{ quantity: 1, unit, list_price_cents: 0 }]);
    expect(totals.total_cents).toBe(150);
  });
});
