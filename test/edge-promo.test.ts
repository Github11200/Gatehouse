import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createPool } from "../src/db/pool.js";
import { createEvent, pay, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

const path = (orgId: string, eventId: string) => `/api/orgs/${orgId}/events/${eventId}/promo-codes`;
const create = (orgId: string, eventId: string, token: string, body: Record<string, unknown>) =>
  t.api("POST", path(orgId, eventId), { token, body });
const patch = (orgId: string, eventId: string, id: string, token: string, body: unknown) =>
  t.api("PATCH", `${path(orgId, eventId)}/${id}`, { token, body });
const buy = (eventId: string, token: string, items: unknown[], promo?: unknown, key = randomBytes(8).toString("hex")) =>
  t.api("POST", `/api/events/${eventId}/orders`, {
    token, headers: { "idempotency-key": key },
    body: { items, ...(promo === undefined ? {} : { promo_code: promo }) },
  });
const one = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const redemptions = async (orgId: string, eventId: string, token: string, code: string) => {
  const r = await t.api("GET", `${path(orgId, eventId)}?limit=100`, { token });
  return r.body.items.find((p: any) => p.code === code)?.redemptions;
};
const remaining = async (eventId: string, ttId: string) => {
  const r = await t.api("GET", `/api/events/${eventId}`);
  return r.body.ticket_types.find((x: any) => x.id === ttId).remaining;
};
const amountBody = (code: string, extra: Record<string, unknown> = {}) =>
  ({ code, discount_type: "amount", discount_value: 100, ...extra });
const INVALID = { status: 400, body: { error: { code: "invalid_promo_code", message: "Invalid promo code" } } };

describe("promo code creation validation", () => {
  it("rejects a 3-character code", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const r = await create(orgId, eventId, owner.token, amountBody("ABC"));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("validation_error");
  });

  it("accepts 4- and 32-character codes, rejects 33", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    expect((await create(orgId, eventId, owner.token, amountBody("ab-1"))).body.promo_code.code).toBe("AB-1");
    expect((await create(orgId, eventId, owner.token, amountBody("x".repeat(32)))).status).toBe(201);
    const r = await create(orgId, eventId, owner.token, amountBody("y".repeat(33)));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("validation_error");
  });

  it("rejects codes with characters other than letters, digits and hyphens", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    for (const code of ["SAVE_10", "SAVE 10", "SAVE.10", "CAFÉ-1", "SAVE\u000010", "ＳＡＶＥ"]) {
      const r = await create(orgId, eventId, owner.token, amountBody(code));
      expect(r.status, code).toBe(400);
      expect(r.body.error.code, code).toBe("validation_error");
    }
    expect((await t.api("GET", path(orgId, eventId), { token: owner.token })).body.items).toHaveLength(0);
  });

  it("returns 409 promo_code_taken for the same code in a different case", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    expect((await create(orgId, eventId, owner.token, amountBody("Spring-Sale"))).status).toBe(201);
    const r = await create(orgId, eventId, owner.token, amountBody("sPRING-sALE"));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("promo_code_taken");
  });

  it("allows the same code on two different events", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const other = await createEvent(t, owner.token, orgId);
    expect((await create(orgId, eventId, owner.token, amountBody("SHARED"))).status).toBe(201);
    expect((await create(orgId, other.eventId, owner.token, amountBody("shared"))).status).toBe(201);
  });

  it("validates percent bounds 0/1/100/101", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const pct = (code: string, v: number) => create(orgId, eventId, owner.token, { code, discount_type: "percent", discount_value: v });
    expect((await pct("PCT-0", 0)).status).toBe(400);
    expect((await pct("PCT-1", 1)).status).toBe(201);
    expect((await pct("PCT-100", 100)).status).toBe(201);
    const over = await pct("PCT-101", 101);
    expect(over.status).toBe(400);
    expect(over.body.error.code).toBe("validation_error");
  });

  it("rejects amount 0, negative, fractional and string discount values", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    for (const v of [0, -1, 1.5, "100"]) {
      const r = await create(orgId, eventId, owner.token, amountBody(`AMT-${randomBytes(2).toString("hex")}`, { discount_value: v }));
      expect(r.status, String(v)).toBe(400);
      expect(r.body.error.code).toBe("validation_error");
    }
    expect((await create(orgId, eventId, owner.token, amountBody("AMT-ONE", { discount_value: 1 }))).status).toBe(201);
  });

  it("rejects an unknown discount_type and missing required fields", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    expect((await create(orgId, eventId, owner.token, { code: "FIXED", discount_type: "fixed", discount_value: 1 })).status).toBe(400);
    expect((await create(orgId, eventId, owner.token, { discount_type: "amount", discount_value: 1 })).status).toBe(400);
    expect((await create(orgId, eventId, owner.token, { code: "NOVAL", discount_type: "amount" })).status).toBe(400);
  });

  it("rejects ends_at equal to starts_at", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const r = await create(orgId, eventId, owner.token, amountBody("SAME-TIME", {
      starts_at: "2030-01-01T00:00:00Z", ends_at: "2030-01-01T00:00:00Z",
    }));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("validation_error");
  });

  it("rejects a mix of own and foreign ticket type ids, and an unknown id", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const other = await createEvent(t, owner.token, orgId);
    const mixed = await create(orgId, eventId, owner.token, amountBody("MIXED", { ticket_type_ids: [tt.id, other.ticketTypes[0].id] }));
    expect(mixed.status).toBe(400);
    expect((await create(orgId, eventId, owner.token, amountBody("UNKNOWN-TT", { ticket_type_ids: ["tt_nope"] }))).status).toBe(400);
    expect((await t.api("GET", path(orgId, eventId), { token: owner.token })).body.items).toHaveLength(0);
  });

  it("defaults active to true, max_redemptions to null, and returns id/redemptions/created_at", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const r = await create(orgId, eventId, owner.token, amountBody("DEFAULTS"));
    expect(r.status).toBe(201);
    expect(r.body.promo_code).toMatchObject({ active: true, max_redemptions: null, redemptions: 0, ticket_type_ids: [] });
    expect(typeof r.body.promo_code.id).toBe("string");
    expect(Number.isNaN(Date.parse(r.body.promo_code.created_at))).toBe(false);
  });
});

describe("promo code PATCH", () => {
  it("rejects every field other than max_redemptions, ends_at and active", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const id = (await create(orgId, eventId, owner.token, amountBody("LOCKED"))).body.promo_code.id;
    for (const body of [
      { code: "NEWCODE" }, { discount_type: "percent" }, { starts_at: "2030-01-01T00:00:00Z" },
      { ticket_type_ids: [tt.id] }, { redemptions: 5 }, { id: "x" }, { active: false, code: "OTHER" },
    ]) {
      const r = await patch(orgId, eventId, id, owner.token, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    const after = (await t.api("GET", path(orgId, eventId), { token: owner.token })).body.items[0];
    expect(after).toMatchObject({ code: "LOCKED", discount_type: "amount", active: true, ticket_type_ids: [] });
  });

  it("rejects a PATCHed ends_at not after the existing starts_at", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const id = (await create(orgId, eventId, owner.token, amountBody("WINDOW", { starts_at: "2030-01-01T00:00:00Z" }))).body.promo_code.id;
    const r = await patch(orgId, eventId, id, owner.token, { ends_at: "2029-12-31T00:00:00Z" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("validation_error");
  });

  it("allows lowering max_redemptions to exactly the current usage", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const id = (await create(orgId, eventId, owner.token, amountBody("EXACT", { max_redemptions: 5 }))).body.promo_code.id;
    for (let i = 0; i < 2; i++) expect((await buy(eventId, (await register(t)).token, one(tt.id), "EXACT")).status).toBe(201);
    expect((await patch(orgId, eventId, id, owner.token, { max_redemptions: 1 })).body.error.code).toBe("max_redemptions_below_used");
    const ok = await patch(orgId, eventId, id, owner.token, { max_redemptions: 2 });
    expect(ok.status).toBe(200);
    expect(ok.body.promo_code).toMatchObject({ max_redemptions: 2, redemptions: 2 });
    expect((await buy(eventId, (await register(t)).token, one(tt.id), "EXACT")).body.error.code).toBe("promo_code_exhausted");
  });

  it("deactivating makes the code invalid and reactivating restores it", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const buyer = await register(t);
    const id = (await create(orgId, eventId, owner.token, amountBody("TOGGLE"))).body.promo_code.id;
    expect((await patch(orgId, eventId, id, owner.token, { active: false })).status).toBe(200);
    expect(await buy(eventId, buyer.token, one(tt.id), "TOGGLE")).toMatchObject(INVALID);
    expect((await patch(orgId, eventId, id, owner.token, { active: true })).status).toBe(200);
    expect((await buy(eventId, buyer.token, one(tt.id), "TOGGLE")).status).toBe(201);
  });

  it("an ends_at PATCHed into the past closes the window with the generic message", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const buyer = await register(t);
    const id = (await create(orgId, eventId, owner.token, amountBody("CLOSING"))).body.promo_code.id;
    expect((await patch(orgId, eventId, id, owner.token, { ends_at: "2020-01-01T00:00:00Z" })).status).toBe(200);
    expect(await buy(eventId, buyer.token, one(tt.id), "CLOSING")).toMatchObject(INVALID);
  });
});

describe("using a promo code", () => {
  it("rejects an ended window with the same message as an unknown code", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const buyer = await register(t);
    expect((await create(orgId, eventId, owner.token, amountBody("ENDED", {
      starts_at: "2020-01-01T00:00:00Z", ends_at: "2021-01-01T00:00:00Z",
    }))).status).toBe(201);
    expect(await buy(eventId, buyer.token, one(tt.id), "ENDED")).toMatchObject(INVALID);
    expect(await buy(eventId, buyer.token, one(tt.id), "NOPE-NOPE")).toMatchObject(INVALID);
  });

  it("rejects another event's code and malformed codes as invalid_promo_code", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const other = await createEvent(t, owner.token, orgId);
    const buyer = await register(t);
    expect((await create(orgId, other.eventId, owner.token, amountBody("ELSEWHERE"))).status).toBe(201);
    expect(await buy(eventId, buyer.token, one(tt.id), "ELSEWHERE")).toMatchObject(INVALID);
    expect(await buy(eventId, buyer.token, one(tt.id), "x_y")).toMatchObject(INVALID);
  });

  it("rejects a non-string promo_code with 400, never 500", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t);
    const buyer = await register(t);
    for (const promo of [123, true, ["A"], { code: "A" }]) {
      const r = await buy(eventId, buyer.token, one(tt.id), promo);
      expect(r.status, JSON.stringify(promo)).toBe(400);
    }
  });

  it("holds no inventory when the code is invalid or exhausted", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 5 }]);
    await create(orgId, eventId, owner.token, amountBody("ONCE", { max_redemptions: 1 }));
    expect((await buy(eventId, (await register(t)).token, one(tt.id), "ONCE")).status).toBe(201);
    const buyer = await register(t);
    expect((await buy(eventId, buyer.token, one(tt.id, 2), "ONCE")).body.error.code).toBe("promo_code_exhausted");
    expect((await buy(eventId, buyer.token, one(tt.id, 2), "MISSING")).body.error.code).toBe("invalid_promo_code");
    expect(await remaining(eventId, tt.id)).toBe(4);
    expect((await t.api("GET", "/api/me/orders", { token: buyer.token })).body.items).toHaveLength(0);
  });

  it("matches the code case-insensitively and reports it in upper case", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 1000 }]);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, amountBody("MiXeD-1"));
    const r = await buy(eventId, buyer.token, one(tt.id), "mixed-1");
    expect(r.status).toBe(201);
    expect(r.body.order).toMatchObject({ promo_code: "MIXED-1", discount_cents: 100, total_cents: 900 });
  });

  it("returns promo_code_already_used while the user's first order is paid", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, amountBody("PAIDONCE"));
    const first = await buy(eventId, buyer.token, one(tt.id), "PAIDONCE");
    expect((await pay(t, buyer.token, first.body.order.id)).status).toBe(200);
    const again = await buy(eventId, buyer.token, one(tt.id), "paidonce");
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("promo_code_already_used");
    expect(await redemptions(orgId, eventId, owner.token, "PAIDONCE")).toBe(1);
  });

  it("keeps the redemption after a declined payment while the order stays pending", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, amountBody("DECLINE"));
    const first = await buy(eventId, buyer.token, one(tt.id), "DECLINE");
    expect((await pay(t, buyer.token, first.body.order.id, "4000000000000002")).status).toBe(402);
    expect(await redemptions(orgId, eventId, owner.token, "DECLINE")).toBe(1);
    expect((await buy(eventId, buyer.token, one(tt.id), "DECLINE")).body.error.code).toBe("promo_code_already_used");
  });

  it("does not count other users against the per-user limit", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    await create(orgId, eventId, owner.token, amountBody("MANY"));
    for (let i = 0; i < 3; i++) expect((await buy(eventId, (await register(t)).token, one(tt.id), "MANY")).status).toBe(201);
    expect(await redemptions(orgId, eventId, owner.token, "MANY")).toBe(3);
  });

  it("counts one redemption per order however many tickets it has", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 1000 }]);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, amountBody("BULK", { max_redemptions: 1 }));
    const r = await buy(eventId, buyer.token, one(tt.id, 5), "BULK");
    expect(r.status).toBe(201);
    expect(r.body.order).toMatchObject({ subtotal_cents: 5000, discount_cents: 500, total_cents: 4500 });
    expect(await redemptions(orgId, eventId, owner.token, "BULK")).toBe(1);
  });

  it("discounts only eligible ticket types in a mixed order", async () => {
    const { owner, orgId, eventId, ticketTypes: [a, b] } = await setupEvent(t, [{ price_cents: 1000 }, { price_cents: 2000 }]);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, { code: "ONLY-A", discount_type: "percent", discount_value: 50, ticket_type_ids: [a.id] });
    const r = await buy(eventId, buyer.token, [{ ticket_type_id: a.id, quantity: 2 }, { ticket_type_id: b.id, quantity: 1 }], "ONLY-A");
    expect(r.status).toBe(201);
    expect(r.body.order).toMatchObject({ subtotal_cents: 4000, discount_cents: 1000, total_cents: 3000 });
  });

  it("floors percent discounts per ticket", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 999 }]);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, { code: "FLOOR", discount_type: "percent", discount_value: 15 });
    const r = await buy(eventId, buyer.token, one(tt.id, 3), "FLOOR");
    // floor(999 * 15 / 100) = 149 per ticket, not round(449.55 total)
    expect(r.body.order).toMatchObject({ subtotal_cents: 2997, discount_cents: 447, total_cents: 2550 });
  });

  it("100 percent with no fee makes the order free and paid immediately", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 1500 }]);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, { code: "FREEBIE", discount_type: "percent", discount_value: 100 });
    const r = await buy(eventId, buyer.token, one(tt.id), "FREEBIE");
    expect(r.status).toBe(201);
    expect(r.body.order).toMatchObject({ status: "paid", discount_cents: 1500, total_cents: 0 });
    expect(await redemptions(orgId, eventId, owner.token, "FREEBIE")).toBe(1);
  });

  it("caps amount discounts at the price and never discounts the fee", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 500 }]);
    expect((await t.api("PATCH", `/api/orgs/${orgId}/events/${eventId}/ticket-types/${tt.id}`, {
      token: owner.token, body: { fee_cents: 100 },
    })).status).toBe(200);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, amountBody("BIGOFF", { discount_value: 100000 }));
    const r = await buy(eventId, buyer.token, one(tt.id, 2), "BIGOFF");
    expect(r.status).toBe(201);
    expect(r.body.order).toMatchObject({ status: "pending", subtotal_cents: 1000, discount_cents: 1000, fees_cents: 200, total_cents: 200 });
  });

  it("returns 400 when the code applies to no ticket type in the order, holding nothing", async () => {
    const { owner, orgId, eventId, ticketTypes: [a, b] } = await setupEvent(t, [{}, { quantity: 3 }]);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, amountBody("A-ONLY", { ticket_type_ids: [a.id] }));
    expect(await buy(eventId, buyer.token, one(b.id), "A-ONLY")).toMatchObject(INVALID);
    expect(await remaining(eventId, b.id)).toBe(3);
    expect(await redemptions(orgId, eventId, owner.token, "A-ONLY")).toBe(0);
  });
});

describe("promo idempotency and waitlist", () => {
  it("returns idempotency_conflict for the same key without the code, holding nothing extra", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 5 }]);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, amountBody("LATER"));
    const key = randomBytes(8).toString("hex");
    expect((await buy(eventId, buyer.token, one(tt.id), "LATER", key)).status).toBe(201);
    const r = await buy(eventId, buyer.token, one(tt.id), undefined, key);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("idempotency_conflict");
    expect(await remaining(eventId, tt.id)).toBe(4);
  });

  it("does not count concurrent replays as redemptions", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, amountBody("REPLAY", { max_redemptions: 1 }));
    const key = randomBytes(8).toString("hex");
    const all = await Promise.all(Array.from({ length: 5 }, () => buy(eventId, buyer.token, one(tt.id), "REPLAY", key)));
    expect(all.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(new Set(all.map((r) => r.body.order.id)).size).toBe(1);
    expect(await redemptions(orgId, eventId, owner.token, "REPLAY")).toBe(1);
  });

  it("never applies a promo code to a waitlist promotion", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 1, price_cents: 1000 }]);
    const holder = await register(t), waiter = await register(t);
    await create(orgId, eventId, owner.token, amountBody("WAIT"));
    const held = await buy(eventId, holder.token, one(tt.id), "WAIT");
    expect(held.status).toBe(201);
    expect((await t.api("POST", `/api/events/${eventId}/ticket-types/${tt.id}/waitlist`, { token: waiter.token })).status).toBe(201);
    expect((await t.api("POST", `/api/orders/${held.body.order.id}/cancel`, { token: holder.token })).status).toBe(200);
    const promoted = (await t.api("GET", "/api/me/orders", { token: waiter.token })).body.items[0];
    expect(promoted).toMatchObject({ status: "pending", promo_code: null, discount_cents: 0, total_cents: 1000 });
    expect(await redemptions(orgId, eventId, owner.token, "WAIT")).toBe(0);
  });
});

describe("promo concurrency", () => {
  it("20 parallel orders by different users with max_redemptions=5: exactly 5 succeed", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 100 }]);
    await create(orgId, eventId, owner.token, amountBody("RUSH", { max_redemptions: 5 }));
    const users = await Promise.all(Array.from({ length: 20 }, () => register(t)));
    const all = await Promise.all(users.map((u) => buy(eventId, u.token, one(tt.id), "rush")));
    const statuses = all.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(5);
    expect(statuses.filter((s) => s === 409)).toHaveLength(15);
    expect(all.filter((r) => r.status === 409).every((r) => r.body.error.code === "promo_code_exhausted")).toBe(true);
    expect(await redemptions(orgId, eventId, owner.token, "RUSH")).toBe(5);
    expect(await remaining(eventId, tt.id)).toBe(95);
  });

  it("10 parallel orders by one user with different keys: exactly 1 succeeds", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 100 }]);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, amountBody("SOLO"));
    const all = await Promise.all(Array.from({ length: 10 }, () => buy(eventId, buyer.token, one(tt.id), "SOLO")));
    expect(all.filter((r) => r.status === 201)).toHaveLength(1);
    expect(all.filter((r) => r.status === 409 && r.body.error.code === "promo_code_already_used")).toHaveLength(9);
    expect(await redemptions(orgId, eventId, owner.token, "SOLO")).toBe(1);
    expect(await remaining(eventId, tt.id)).toBe(99);
  });

  it("an expired redemption frees a slot on an exhausted code for another user", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    await create(orgId, eventId, owner.token, amountBody("SLOT", { max_redemptions: 1 }));
    const first = await buy(eventId, (await register(t)).token, one(tt.id), "SLOT");
    const other = await register(t);
    expect((await buy(eventId, other.token, one(tt.id), "SLOT")).body.error.code).toBe("promo_code_exhausted");
    const db = createPool(t.config.databaseUrl);
    try {
      await db.query("UPDATE orders SET expires_at = clock_timestamp() WHERE id = $1", [first.body.order.id]);
    } finally {
      await db.end();
    }
    expect((await buy(eventId, other.token, one(tt.id), "SLOT")).status).toBe(201);
    expect(await redemptions(orgId, eventId, owner.token, "SLOT")).toBe(1);
  });
});
