import { afterAll, beforeAll, expect, it } from "vitest";
import { order, setupEvent } from "../fixtures.js";
import { register, startTestApp, type TestApp } from "../helpers.js";

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp({ ORDER_HOLD_SECONDS: "1" });
});
afterAll(async () => {
  await t?.close();
});

it("replays the original order after event cancellation and conflicts on a different body", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 10 }]);
  const buyer = await register(t);
  const items = [{ ticket_type_id: tt.id, quantity: 2 }];
  const first = await order(t, buyer.token, eventId, items, "cancelled-replay");
  expect(first.status).toBe(201);

  const cancelled = await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/cancel`, { token: owner.token });
  expect(cancelled.status).toBe(200);

  const replay = await order(t, buyer.token, eventId, items, "cancelled-replay");
  expect(replay.status).toBe(first.status);
  expect(replay.body).toEqual(first.body);

  const differentBody = await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }], "cancelled-replay");
  expect(differentBody).toMatchObject({ status: 409, body: { error: { code: "idempotency_conflict" } } });
});

it("checks max_per_order against aggregated split lines", async () => {
  const { eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 300, max_per_order: 120 }]);
  const buyer = await register(t);

  expect((await order(t, buyer.token, eventId, [
    { ticket_type_id: tt.id, quantity: 100 },
    { ticket_type_id: tt.id, quantity: 20 },
  ])).status).toBe(201);
  expect(await order(t, buyer.token, eventId, [
    { ticket_type_id: tt.id, quantity: 100 },
    { ticket_type_id: tt.id, quantity: 21 },
  ])).toMatchObject({ status: 400, body: { error: { code: "max_per_order_exceeded" } } });
});

it("sets the order hold expiry after acquiring inventory locks", async () => {
  const { eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 30, max_per_order: 30 }]);
  const buyer = await register(t);

  const results = await Promise.all(Array.from({ length: 30 }, async () => {
    const response = await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }]);
    return { response, respondedAt: Date.now() };
  }));

  for (const { response, respondedAt } of results) {
    expect(response.status).toBe(201);
    expect(Date.parse(response.body.order.expires_at)).toBeGreaterThan(respondedAt);
  }
});
