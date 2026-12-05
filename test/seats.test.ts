import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg, pay } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp({ ORDER_HOLD_SECONDS: "2" }); });
afterAll(async () => { await t?.close(); });

async function seated(price = 1200, fee = 0, tax = 0) {
  const owner = await register(t);
  const orgId = await createOrg(t, owner.token);
  const event = await t.api("POST", `/api/orgs/${orgId}/events`, { token: owner.token, body: {
    title: "Seats", timezone: "UTC", starts_at_local: "2030-01-01T10:00", ends_at_local: "2030-01-01T12:00", tax_rate_bps: tax,
  } });
  const eventId = event.body.event.id;
  const path = `/api/orgs/${orgId}/events/${eventId}/ticket-types`;
  const type = await t.api("POST", path, { token: owner.token, body: {
    name: "Reserved", price_cents: price, fee_cents: fee, seats: ["A1", "Bal-3"], max_per_order: 2,
  } });
  expect(type).toMatchObject({ status: 201, body: { ticket_type: { seated: true, quantity: 2, remaining: 2 } } });
  await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/publish`, { token: owner.token });
  return { owner, orgId, eventId, ttId: type.body.ticket_type.id, path };
}

function request(eventId: string, ttId: string, token: string, seats: string[], key: string) {
  return t.api("POST", `/api/events/${eventId}/orders`, { token, headers: { "idempotency-key": key },
    body: { items: [{ ticket_type_id: ttId, seats }] } });
}
const seatMap = (eventId: string, ttId: string) => t.api("GET", `/api/events/${eventId}/ticket-types/${ttId}/seats`);

it("validates seat creation and immutable labels", async () => {
  const { owner, eventId, path, ttId } = await seated();
  const bad = [
    { name: "Bad", price_cents: 1 },
    { name: "Bad", price_cents: 1, seats: ["A1"], quantity: 1 },
    { name: "Bad", price_cents: 1, seats: ["a1", "A1"] },
    { name: "Bad", price_cents: 1, seats: ["A_1"] },
  ];
  for (const body of bad) expect((await t.api("POST", path, { token: owner.token, body })).status).toBe(400);
  expect((await t.api("PATCH", `${path}/${ttId}`, { token: owner.token, body: { quantity: 3 } })).status).toBe(400);
  expect((await t.api("PATCH", `${path}/${ttId}`, { token: owner.token, body: { seats: ["A2"] } })).status).toBe(400);
  expect((await seatMap(eventId, ttId)).body.items).toEqual([
    { label: "A1", status: "available" }, { label: "Bal-3", status: "available" },
  ]);
  const pathToMap = `/api/events/${eventId}/ticket-types/${ttId}/seats`;
  const first = await t.api("GET", `${pathToMap}?limit=1`);
  expect(first.body).toMatchObject({ items: [{ label: "A1" }], next_cursor: expect.any(String) });
  const second = await t.api("GET", `${pathToMap}?cursor=${first.body.next_cursor}`);
  expect(second.body).toMatchObject({ items: [{ label: "Bal-3" }], next_cursor: null });
});

it("holds once under contention, normalizes idempotency, then sells and frees a refunded seat", async () => {
  const { owner, orgId, eventId, ttId } = await seated(1200, 100, 1300);
  const [a, b] = await Promise.all([register(t), register(t)]);
  const results = await Promise.all([
    request(eventId, ttId, a.token, ["a1"], "a"),
    request(eventId, ttId, b.token, ["A1"], "b"),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(results.find((r) => r.status === 409)?.body.error.code).toBe("seat_unavailable");
  const winner = results[0]!.status === 201 ? a : b;
  const held = results.find((r) => r.status === 201)!;
  expect(held.body.order).toMatchObject({ subtotal_cents: 1200, fees_cents: 100, tax_cents: 169, total_cents: 1469 });
  expect(await request(eventId, ttId, owner.token, ["Bal-3", "A1"], "overlap")).toMatchObject({
    status: 409, body: { error: { code: "seat_unavailable" } },
  });
  expect((await seatMap(eventId, ttId)).body.items[1].status).toBe("available");
  expect((await seatMap(eventId, ttId)).body.items[0].status).toBe("held");
  const replay = await request(eventId, ttId, winner.token, ["A1"], winner === a ? "a" : "b");
  expect(replay.body).toEqual(held.body);
  const paid = await pay(t, winner.token, held.body.order.id);
  expect(paid.body.tickets[0]).toMatchObject({ seat: "A1", price_cents: 1200, fee_cents: 100, tax_cents: 169 });
  expect((await seatMap(eventId, ttId)).body.items[0].status).toBe("sold");
  const refunded = await t.api("POST", `/api/orgs/${orgId}/orders/${held.body.order.id}/refunds`, {
    token: owner.token, headers: { "idempotency-key": "seat-refund" }, body: { ticket_ids: [paid.body.tickets[0].id] },
  });
  expect(refunded).toMatchObject({ status: 201, body: { refund: { amount_cents: 1369 } } });
  expect((await seatMap(eventId, ttId)).body.items[0].status).toBe("available");
});

it("rejects wrong shapes and unknown or duplicate labels, and promotes the first waiter into the freed seat", async () => {
  const { owner, orgId, eventId, ttId, path } = await seated();
  const buyer = await register(t);
  const general = await t.api("POST", path, {
    token: owner.token, body: { name: "General", quantity: 1, price_cents: 100 },
  });
  expect(general).toMatchObject({ status: 201, body: { ticket_type: { seated: false } } });
  for (const item of [
    { ticket_type_id: ttId, quantity: 1 }, { ticket_type_id: ttId, seats: ["A9"] },
    { ticket_type_id: ttId, seats: ["A1", "a1"] }, { ticket_type_id: ttId, seats: ["A1"], quantity: 1 },
    { ticket_type_id: general.body.ticket_type.id, seats: ["A1"] },
  ]) {
    expect((await t.api("POST", `/api/events/${eventId}/orders`, { token: buyer.token,
      headers: { "idempotency-key": crypto.randomUUID() }, body: { items: [item] } })).status).toBe(400);
  }
  expect((await t.api("PATCH", `${path}/${ttId}`, { token: owner.token, body: { max_per_order: 1 } })).status).toBe(200);
  expect(await request(eventId, ttId, buyer.token, ["Bal-3", "A1"], "limit")).toMatchObject({
    status: 400, body: { error: { code: "max_per_order_exceeded" } },
  });
  expect((await t.api("PATCH", `${path}/${ttId}`, { token: owner.token, body: { max_per_order: 2 } })).status).toBe(200);
  const held = await request(eventId, ttId, owner.token, ["A1", "Bal-3"], "held");
  expect(held.status).toBe(201);
  expect(await request(eventId, ttId, owner.token, ["bal-3", "a1"], "held")).toMatchObject({
    status: 201, body: { order: { id: held.body.order.id } },
  });
  const waiter = await register(t);
  expect((await t.api("POST", `/api/events/${eventId}/ticket-types/${ttId}/waitlist`, { token: waiter.token })).status).toBe(201);
  expect((await t.api("POST", `/api/orders/${held.body.order.id}/cancel`, { token: owner.token })).status).toBe(200);
  const promoted = (await t.api("GET", "/api/me/orders", { token: waiter.token })).body.items[0];
  expect(promoted).toMatchObject({ status: "pending", total_cents: 1200 });
  const ticket = (await pay(t, waiter.token, promoted.id)).body.tickets[0];
  expect(ticket.seat).toBe("A1");
  expect(await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/check-in`, {
    token: owner.token, body: { code: ticket.code },
  })).toMatchObject({ status: 200, body: { ticket: { seat: "A1" } } });
  expect((await seatMap(eventId, ttId)).body.items.map((s: { status: string }) => s.status)).toEqual(["sold", "available"]);
});

it("prices waitlist promotion with frozen fee and tax, and exposes an expired hold as available", async () => {
  const { owner, orgId, eventId, ttId } = await seated(100, 20, 1300);
  const first = await request(eventId, ttId, owner.token, ["A1", "Bal-3"], "expiring");
  const waiter = await register(t);
  await t.api("POST", `/api/events/${eventId}/ticket-types/${ttId}/waitlist`, { token: waiter.token });
  await t.api("PATCH", `/api/orgs/${orgId}/events/${eventId}`, { token: owner.token, body: { tax_rate_bps: 1000 } });
  await t.api("PATCH", `/api/orgs/${orgId}/events/${eventId}/ticket-types/${ttId}`, { token: owner.token, body: { fee_cents: 30 } });
  expect(first.body.order).toMatchObject({ total_cents: 272, fees_cents: 40, tax_cents: 32 });
  await expect.poll(async () => (await t.api("GET", "/api/me/orders", { token: waiter.token })).body.items[0]?.status,
    { timeout: 5000 }).toBe("pending");
  const promotion = (await t.api("GET", "/api/me/orders", { token: waiter.token })).body.items[0];
  expect(promotion).toMatchObject({ subtotal_cents: 100, fees_cents: 30, tax_cents: 13, total_cents: 143, promo_code: null });
  expect((await seatMap(eventId, ttId)).body.items).toEqual([
    { label: "A1", status: "held" }, { label: "Bal-3", status: "available" },
  ]);
});

it("reports seated CSV rows as errors without issuing tickets", async () => {
  const { owner, orgId, eventId } = await seated();
  const form = new FormData();
  form.set("file", new Blob(["email,name,ticket_type\r\nbuyer@example.com,Buyer,Reserved"], { type: "text/csv" }), "people.csv");
  const response = await fetch(`${t.url}/api/orgs/${orgId}/events/${eventId}/attendees/import`, {
    method: "POST", body: form, headers: { authorization: `Bearer ${owner.token}` },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ imported: 0, errors: [{ row: 1, reason: expect.stringContaining("Seated") }] });
});
