import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buyTickets, createOrg, order, pay } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

// Edge cases for time zones, ticket type bounds, fees, tax, refunds and the ledger.

let t: TestApp;
let owner: { token: string };
let orgId: string;
beforeAll(async () => {
  t = await startTestApp();
  owner = await register(t, "Owner");
  orgId = await createOrg(t, owner.token);
});
afterAll(async () => { await t?.close(); });

type Res = Awaited<ReturnType<TestApp["api"]>>;
const expectError = (r: Res, status: number, code: string) =>
  expect(r).toMatchObject({ status, body: { error: { code } } });

const eventsPath = () => `/api/orgs/${orgId}/events`;
const toronto = { title: "Edge", description: "", timezone: "America/Toronto", starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T22:00" };
const createEv = (body: Record<string, unknown>) => t.api("POST", eventsPath(), { token: owner.token, body: { ...toronto, ...body } });

async function draftEvent(body: Record<string, unknown> = {}) {
  const r = await createEv(body);
  expect(r.status).toBe(201);
  return r.body.event.id as string;
}

// Published event in the shared org with one ticket type.
async function pricedEvent(tt: Record<string, unknown>, tax_rate_bps = 0) {
  const eventId = await draftEvent({ tax_rate_bps });
  const base = `${eventsPath()}/${eventId}`;
  const type = await t.api("POST", `${base}/ticket-types`, { token: owner.token, body: { name: "GA", quantity: 100, price_cents: 0, ...tt } });
  expect(type.status).toBe(201);
  expect((await t.api("POST", `${base}/publish`, { token: owner.token })).status).toBe(200);
  return { eventId, base, tt: type.body.ticket_type, typePath: `${base}/ticket-types/${type.body.ticket_type.id}` };
}

const refund = (org: string, orderId: string, ticket_ids: string[]) =>
  t.api("POST", `/api/orgs/${org}/orders/${orderId}/refunds`, {
    token: owner.token, body: { ticket_ids }, headers: { "idempotency-key": randomUUID() },
  });

describe("time zones and DST", () => {
  it("rejects a spring-forward start time on create with invalid_local_time", async () => {
    expectError(await createEv({ starts_at_local: "2027-03-14T02:30", ends_at_local: "2027-03-14T05:00" }), 400, "invalid_local_time");
  });

  it("rejects a spring-forward end time on create with invalid_local_time", async () => {
    expectError(await createEv({ starts_at_local: "2027-03-14T01:00", ends_at_local: "2027-03-14T02:00" }), 400, "invalid_local_time");
  });

  it("rejects a PATCH of only ends_at_local into the DST gap", async () => {
    const id = await draftEvent({ starts_at_local: "2027-03-14T00:30", ends_at_local: "2027-03-14T01:30" });
    expectError(await t.api("PATCH", `${eventsPath()}/${id}`, { token: owner.token, body: { ends_at_local: "2027-03-14T02:59" } }), 400, "invalid_local_time");
  });

  it("rejects a timezone-only PATCH that moves the stored local time into a DST gap, leaving the event unchanged", async () => {
    const id = await draftEvent({ timezone: "UTC", starts_at_local: "2027-03-14T02:30", ends_at_local: "2027-03-14T05:00" });
    expectError(await t.api("PATCH", `${eventsPath()}/${id}`, { token: owner.token, body: { timezone: "America/Toronto" } }), 400, "invalid_local_time");
    const view = await t.api("GET", `${eventsPath()}/${id}`, { token: owner.token });
    expect(view.body.event).toMatchObject({ timezone: "UTC", starts_at: "2027-03-14T02:30:00.000Z" });
  });

  it("resolves a fall-back start time on create to the earlier occurrence", async () => {
    const r = await createEv({ starts_at_local: "2027-11-07T01:30", ends_at_local: "2027-11-07T03:00" });
    expect(r).toMatchObject({ status: 201, body: { event: {
      starts_at_local: "2027-11-07T01:30", starts_at: "2027-11-07T05:30:00.000Z", ends_at: "2027-11-07T08:00:00.000Z",
    } } });
  });

  it("rejects ends_at equal to starts_at with 400", async () => {
    expectError(await createEv({ starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T19:00" }), 400, "validation_error");
  });

  it("rejects ends_at one minute before starts_at on create with 400", async () => {
    expectError(await createEv({ starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T18:59" }), 400, "validation_error");
  });

  it("rejects 01:45 -> 01:15 on the fall-back day: both resolve to the earlier occurrence, so end is before start", async () => {
    expectError(await createEv({ starts_at_local: "2027-11-07T01:45", ends_at_local: "2027-11-07T01:15" }), 400, "validation_error");
  });

  it.each(["Mars/Base", "+05:00", "", "America/Toronto_X"])("rejects unknown timezone %j on create", async (timezone) => {
    expectError(await createEv({ timezone }), 400, "validation_error");
  });
});

describe("ticket type boundaries", () => {
  const typesPath = async () => `${eventsPath()}/${await draftEvent()}/ticket-types`;
  const make = (path: string, body: Record<string, unknown>) =>
    t.api("POST", path, { token: owner.token, body: { name: "GA", price_cents: 100, quantity: 10, ...body } });

  it("accepts price_cents 0 and 100,000,000 and rejects 100,000,001, -1 and a numeric string", async () => {
    const path = await typesPath();
    expect((await make(path, { price_cents: 0 })).body.ticket_type).toMatchObject({ price_cents: 0 });
    expect((await make(path, { price_cents: 100_000_000 })).body.ticket_type).toMatchObject({ price_cents: 100_000_000 });
    expectError(await make(path, { price_cents: 100_000_001 }), 400, "validation_error");
    expectError(await make(path, { price_cents: -1 }), 400, "validation_error");
    expectError(await make(path, { price_cents: "100" }), 400, "validation_error");
  });

  it("accepts quantity 1 and 1,000,000 and rejects 0 and 1,000,001", async () => {
    const path = await typesPath();
    expect((await make(path, { quantity: 1 })).body.ticket_type).toMatchObject({ quantity: 1, remaining: 1 });
    expect((await make(path, { quantity: 1_000_000 })).body.ticket_type).toMatchObject({ quantity: 1_000_000, remaining: 1_000_000 });
    expectError(await make(path, { quantity: 0 }), 400, "validation_error");
    expectError(await make(path, { quantity: 1_000_001 }), 400, "validation_error");
  });

  it("accepts max_per_order 1 and 1000, rejects 0 and 1001, and defaults to 10", async () => {
    const path = await typesPath();
    expect((await make(path, { max_per_order: 1 })).body.ticket_type.max_per_order).toBe(1);
    expect((await make(path, { max_per_order: 1000 })).body.ticket_type.max_per_order).toBe(1000);
    expect((await make(path, {})).body.ticket_type.max_per_order).toBe(10);
    expectError(await make(path, { max_per_order: 0 }), 400, "validation_error");
    expectError(await make(path, { max_per_order: 1001 }), 400, "validation_error");
  });

  it("applies the same bounds on PATCH and accepts the maximum values", async () => {
    const path = await typesPath();
    const tt = (await make(path, {})).body.ticket_type;
    const item = `${path}/${tt.id}`;
    for (const body of [{ price_cents: 100_000_001 }, { quantity: 0 }, { quantity: 1_000_001 }, { max_per_order: 0 }, { max_per_order: 1001 }]) {
      expectError(await t.api("PATCH", item, { token: owner.token, body }), 400, "validation_error");
    }
    const ok = await t.api("PATCH", item, { token: owner.token, body: { price_cents: 100_000_000, quantity: 1_000_000, max_per_order: 1000, fee_cents: 100_000_000 } });
    expect(ok).toMatchObject({ status: 200, body: { ticket_type: { price_cents: 100_000_000, quantity: 1_000_000, max_per_order: 1000, fee_cents: 100_000_000 } } });
  });

  it("accepts lines that sum exactly to max_per_order and rejects one more", async () => {
    const { eventId, tt } = await pricedEvent({ price_cents: 0, max_per_order: 3 });
    const buyer = await register(t);
    expectError(await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 2 }, { ticket_type_id: tt.id, quantity: 2 }]), 400, "max_per_order_exceeded");
    expect((await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }, { ticket_type_id: tt.id, quantity: 2 }])).status).toBe(201);
  });

  it("rejects order line quantity 0 or negative with 400", async () => {
    const { eventId, tt } = await pricedEvent({ price_cents: 0 });
    const buyer = await register(t);
    expectError(await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 0 }]), 400, "validation_error");
    expectError(await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: -1 }]), 400, "validation_error");
  });

  it("sells exactly the remaining quantity and 409s remaining+1 without holding anything", async () => {
    const { eventId, tt } = await pricedEvent({ price_cents: 100, quantity: 5 });
    const [a, b] = [await register(t), await register(t)];
    expect((await order(t, a.token, eventId, [{ ticket_type_id: tt.id, quantity: 3 }])).status).toBe(201);
    expectError(await order(t, b.token, eventId, [{ ticket_type_id: tt.id, quantity: 3 }]), 409, "sold_out");
    expect((await t.api("GET", `/api/events/${eventId}`)).body.ticket_types[0].remaining).toBe(2);
    expect((await order(t, b.token, eventId, [{ ticket_type_id: tt.id, quantity: 2 }])).status).toBe(201);
    expect((await t.api("GET", `/api/events/${eventId}`)).body.ticket_types[0].remaining).toBe(0);
  });

  it("allows lowering quantity to exactly sold+held and 409s one below", async () => {
    const { eventId, tt, typePath } = await pricedEvent({ price_cents: 100, quantity: 10 });
    const buyer = await register(t);
    await buyTickets(t, buyer.token, eventId, tt.id, 2);
    expect((await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 3 }])).status).toBe(201);
    expectError(await t.api("PATCH", typePath, { token: owner.token, body: { quantity: 4 } }), 409, "quantity_below_sold");
    expect(await t.api("PATCH", typePath, { token: owner.token, body: { quantity: 5 } }))
      .toMatchObject({ status: 200, body: { ticket_type: { quantity: 5, remaining: 0 } } });
  });
});

describe("fees and tax", () => {
  // price, fee, bps -> per-ticket tax; each order buys 3 tickets.
  it.each([
    [50, 0, 1000, 5],
    [5, 0, 1000, 1],    // 0.5 rounds up
    [15, 0, 1000, 2],   // 1.5 rounds up
    [14, 0, 1000, 1],   // 1.4 rounds down
    [40, 5, 1000, 5],   // (40+5) * 10% = 4.5 rounds up; the fee is taxed
    [1, 0, 2500, 0],    // 0.25 rounds down
    [2, 0, 2500, 1],    // 0.5 rounds up at the max rate
    [100, 0, 2500, 25],
  ])("price %i fee %i at %i bps taxes each ticket %i cents", async (price_cents, fee_cents, bps, tax) => {
    const { eventId, tt } = await pricedEvent({ price_cents, fee_cents }, bps);
    const buyer = await register(t);
    const r = await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 3 }]);
    expect(r).toMatchObject({ status: 201, body: { order: {
      subtotal_cents: 3 * price_cents, discount_cents: 0, fees_cents: 3 * fee_cents, tax_cents: 3 * tax,
      total_cents: 3 * (price_cents + fee_cents + tax),
    } } });
  });

  it("accepts tax_rate_bps 0 and 2500 on create and rejects 2501 and a numeric string", async () => {
    expect((await createEv({ tax_rate_bps: 0 })).body.event.tax_rate_bps).toBe(0);
    expect((await createEv({ tax_rate_bps: 2500 })).body.event.tax_rate_bps).toBe(2500);
    expectError(await createEv({ tax_rate_bps: 2501 }), 400, "validation_error");
    expectError(await createEv({ tax_rate_bps: "1300" }), 400, "validation_error");
  });

  it("accepts fee_cents 0 and 100,000,000 on create and shows fee_cents publicly", async () => {
    const max = await pricedEvent({ fee_cents: 100_000_000 });
    expect((await t.api("GET", `/api/events/${max.eventId}`)).body.ticket_types[0].fee_cents).toBe(100_000_000);
    const zero = await pricedEvent({ fee_cents: 0 });
    expect((await t.api("GET", `/api/events/${zero.eventId}`)).body.ticket_types[0].fee_cents).toBe(0);
  });

  it("prices and pays a max-value order above 2^31 cents exactly", async () => {
    const { eventId, tt } = await pricedEvent({ price_cents: 100_000_000, fee_cents: 100_000_000, max_per_order: 10 }, 2500);
    const buyer = await register(t);
    const r = await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 10 }]);
    expect(r).toMatchObject({ status: 201, body: { order: {
      subtotal_cents: 1_000_000_000, fees_cents: 1_000_000_000, tax_cents: 500_000_000, total_cents: 2_500_000_000,
    } } });
    expect(await pay(t, buyer.token, r.body.order.id))
      .toMatchObject({ status: 200, body: { order: { status: "paid", total_cents: 2_500_000_000 } } });
  });

  it("treats price 0 with a fee as not free: pending, then one ledger payment equal to the total", async () => {
    const org = await createOrg(t, owner.token);
    const ev = await t.api("POST", `/api/orgs/${org}/events`, { token: owner.token, body: toronto });
    const base = `/api/orgs/${org}/events/${ev.body.event.id}`;
    const tt = (await t.api("POST", `${base}/ticket-types`, { token: owner.token, body: { name: "GA", quantity: 10, price_cents: 0, fee_cents: 100 } })).body.ticket_type;
    expect((await t.api("POST", `${base}/publish`, { token: owner.token })).status).toBe(200);
    const buyer = await register(t);
    const r = await order(t, buyer.token, ev.body.event.id, [{ ticket_type_id: tt.id, quantity: 2 }]);
    expect(r).toMatchObject({ status: 201, body: { order: { status: "pending", total_cents: 200 } } });
    expect((await pay(t, buyer.token, r.body.order.id)).status).toBe(200);
    const ledger = await t.api("GET", `/api/orgs/${org}/ledger`, { token: owner.token });
    expect(ledger.body.items).toMatchObject([{ type: "payment", amount_cents: 200 }]);
    expect(ledger.body.summary).toEqual({ gross_cents: 200, refunded_cents: 0, net_cents: 200, fees_cents: 200, tax_cents: 0 });
  });

  it("creates a price 0, fee 0 order as paid at the max tax rate with no tax", async () => {
    const { eventId, tt } = await pricedEvent({ price_cents: 0, fee_cents: 0 }, 2500);
    const buyer = await register(t);
    expect(await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }])).toMatchObject({
      status: 201, body: { order: { status: "paid", tax_cents: 0, total_cents: 0 } },
    });
  });

  it("sums per-ticket rounded tax rather than rounding the order total", async () => {
    // Two tickets at 5 cents, 10%: 0.5 -> 1 each = 2; rounding the order would give 1.
    const { eventId, tt } = await pricedEvent({ price_cents: 5 }, 1000);
    const buyer = await register(t);
    const r = await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 2 }]);
    expect(r.body.order).toMatchObject({ subtotal_cents: 10, tax_cents: 2, total_cents: 12 });
    const paid = await pay(t, buyer.token, r.body.order.id);
    expect(paid.body.tickets).toMatchObject([{ price_paid_cents: 5, tax_cents: 1 }, { price_paid_cents: 5, tax_cents: 1 }]);
  });

  it("keeps total = subtotal - discount + fees + tax with a percent promo across two ticket types", async () => {
    const eventId = await draftEvent({ tax_rate_bps: 1300 });
    const base = `${eventsPath()}/${eventId}`;
    const mk = async (body: Record<string, unknown>) =>
      (await t.api("POST", `${base}/ticket-types`, { token: owner.token, body: { quantity: 10, ...body } })).body.ticket_type;
    const a = await mk({ name: "A", price_cents: 999, fee_cents: 77 });
    const b = await mk({ name: "B", price_cents: 333, fee_cents: 0 });
    expect((await t.api("POST", `${base}/publish`, { token: owner.token })).status).toBe(200);
    expect((await t.api("POST", `${base}/promo-codes`, { token: owner.token, body: {
      code: "THIRD", discount_type: "percent", discount_value: 33, ticket_type_ids: [a.id],
    } })).status).toBe(201);
    const buyer = await register(t);
    const r = await t.api("POST", `/api/events/${eventId}/orders`, {
      token: buyer.token, headers: { "idempotency-key": randomUUID() },
      body: { promo_code: "third", items: [{ ticket_type_id: a.id, quantity: 2 }, { ticket_type_id: b.id, quantity: 1 }] },
    });
    // A: discount floor(999 * 0.33) = 329, paid 670, tax round(747 * 0.13 = 97.11) = 97, twice.
    // B: no discount, tax round(333 * 0.13 = 43.29) = 43.
    expect(r).toMatchObject({ status: 201, body: { order: {
      subtotal_cents: 2331, discount_cents: 658, fees_cents: 154, tax_cents: 237, total_cents: 2331 - 658 + 154 + 237,
    } } });
  });

  it("never changes a paid order or its later refund after price, fee and tax edits", async () => {
    const { eventId, tt, base, typePath } = await pricedEvent({ price_cents: 1000, fee_cents: 150 }, 1300);
    const buyer = await register(t);
    const paid = await buyTickets(t, buyer.token, eventId, tt.id, 2);
    // per ticket tax round(1150 * 0.13 = 149.5) = 150
    expect(paid.order).toMatchObject({ total_cents: 2600, tax_cents: 300 });
    expect((await t.api("PATCH", base, { token: owner.token, body: { tax_rate_bps: 2500 } })).status).toBe(200);
    expect((await t.api("PATCH", typePath, { token: owner.token, body: { price_cents: 1, fee_cents: 99_999 } })).status).toBe(200);
    expect((await t.api("GET", `/api/orders/${paid.order.id}`, { token: buyer.token })).body).toMatchObject({
      order: { subtotal_cents: 2000, fees_cents: 300, tax_cents: 300, total_cents: 2600 },
      tickets: [{ price_paid_cents: 1000, fee_cents: 150, tax_cents: 150 }, { price_paid_cents: 1000, fee_cents: 150, tax_cents: 150 }],
    });
    expect(await refund(orgId, paid.order.id, [paid.tickets[0].id])).toMatchObject({ status: 201, body: { refund: { amount_cents: 1150 } } });
  });

  it("refunds a whole order as price_paid + tax per ticket, keeping fees", async () => {
    const { eventId, tt } = await pricedEvent({ price_cents: 15, fee_cents: 10 }, 1000);
    const buyer = await register(t);
    const paid = await buyTickets(t, buyer.token, eventId, tt.id, 3);
    // tax per ticket round(25 * 0.1 = 2.5) = 3
    expect(paid.tickets.map((x: { tax_cents: number }) => x.tax_cents)).toEqual([3, 3, 3]);
    expect(await refund(orgId, paid.order.id, paid.tickets.map((x: { id: string }) => x.id)))
      .toMatchObject({ status: 201, body: { refund: { amount_cents: 54 } } });
    const view = await t.api("GET", `/api/orders/${paid.order.id}`, { token: buyer.token });
    expect(view.body.order.status).toBe("refunded");
    expect(view.body.tickets.map((x: { refunded_cents: number }) => x.refunded_cents)).toEqual([18, 18, 18]);
  });

  it("balances the ledger summary across a partial refund, an untouched order and an event cancel", async () => {
    const org = await createOrg(t, owner.token);
    const ev = await t.api("POST", `/api/orgs/${org}/events`, { token: owner.token, body: { ...toronto, tax_rate_bps: 1000 } });
    const base = `/api/orgs/${org}/events/${ev.body.event.id}`;
    const tt = (await t.api("POST", `${base}/ticket-types`, { token: owner.token, body: { name: "GA", quantity: 10, price_cents: 15, fee_cents: 10 } })).body.ticket_type;
    expect((await t.api("POST", `${base}/publish`, { token: owner.token })).status).toBe(200);
    const [a, b] = [await register(t), await register(t)];
    const first = await buyTickets(t, a.token, ev.body.event.id, tt.id, 2);   // 2 * (15 + 10 + 3) = 56
    const second = await buyTickets(t, b.token, ev.body.event.id, tt.id, 1);  // 28
    expect(await refund(org, first.order.id, [first.tickets[0].id])).toMatchObject({ status: 201, body: { refund: { amount_cents: 18 } } });
    const ledger = `/api/orgs/${org}/ledger`;
    expect((await t.api("GET", ledger, { token: owner.token })).body.summary)
      .toEqual({ gross_cents: 84, refunded_cents: 18, net_cents: 66, fees_cents: 30, tax_cents: 6 });
    expect((await t.api("POST", `${base}/cancel`, { token: owner.token })).status).toBe(200);
    expect((await t.api("GET", ledger, { token: owner.token })).body.summary)
      .toEqual({ gross_cents: 84, refunded_cents: 84, net_cents: 0, fees_cents: 0, tax_cents: 0 });
    expect((await t.api("GET", `/api/orders/${first.order.id}`, { token: a.token })).body.tickets
      .map((x: { refunded_cents: number }) => x.refunded_cents)).toEqual([28, 28]);
    expect((await t.api("GET", `/api/orders/${second.order.id}`, { token: b.token })).body.tickets[0].refunded_cents).toBe(28);
  });

  it("issues CSV-imported tickets at 0 and refunds 0 for them when the event is cancelled", async () => {
    const org = await createOrg(t, owner.token);
    const ev = await t.api("POST", `/api/orgs/${org}/events`, { token: owner.token, body: { ...toronto, tax_rate_bps: 2500 } });
    const base = `/api/orgs/${org}/events/${ev.body.event.id}`;
    expect((await t.api("POST", `${base}/ticket-types`, { token: owner.token, body: { name: "GA", quantity: 10, price_cents: 500, fee_cents: 50 } })).status).toBe(201);
    expect((await t.api("POST", `${base}/publish`, { token: owner.token })).status).toBe(200);
    const guest = await register(t);
    const form = new FormData();
    form.set("file", new Blob([`email,name,ticket_type\n${guest.email},Guest,GA\n`]), "a.csv");
    const imported = await fetch(`${t.url}${base}/attendees/import`, { method: "POST", headers: { authorization: `Bearer ${owner.token}` }, body: form });
    expect(imported.status).toBe(200);
    expect((await t.api("GET", "/api/me/tickets", { token: guest.token })).body.items)
      .toMatchObject([{ price_paid_cents: 0, fee_cents: 0, tax_cents: 0 }]);
    expect((await t.api("POST", `${base}/cancel`, { token: owner.token })).status).toBe(200);
    expect((await t.api("GET", "/api/me/tickets", { token: guest.token })).body.items)
      .toMatchObject([{ status: "void", refunded_cents: 0 }]);
    expect((await t.api("GET", `/api/orgs/${org}/ledger`, { token: owner.token })).body)
      .toMatchObject({ items: [], summary: { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 } });
  });
});
