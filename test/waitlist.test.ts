import { afterAll, beforeAll, expect, it } from "vitest";
import { buyTickets, createEvent, order, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp({ ORDER_HOLD_SECONDS: "2" }); });
afterAll(async () => { await t?.close(); });

const path = (eventId: string, ttId: string) => `/api/events/${eventId}/ticket-types/${ttId}/waitlist`;
const position = (status: number, n: number) => ({ status, body: { position: n } });

it("ranks by arrival, shifts after leave and promotes the next user on buyer cancel and expiry", async () => {
  const { owner, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 1 }]);
  const [a, b, c] = await Promise.all([register(t), register(t), register(t)]);
  const queue = path(eventId, tt.id);
  const held = await order(t, owner.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }]);
  expect(held.status).toBe(201);
  for (const [i, user] of [a, b, c].entries()) {
    expect(await t.api("POST", queue, { token: user.token })).toMatchObject(position(201, i + 1));
  }
  expect((await t.api("POST", queue, { token: b.token })).body.error.code).toBe("already_on_waitlist");
  expect((await t.api("DELETE", queue, { token: a.token })).status).toBe(204);
  expect((await t.api("DELETE", queue, { token: a.token })).status).toBe(404);
  expect(await t.api("GET", `${queue}/me`, { token: b.token })).toMatchObject(position(200, 1));
  expect((await t.api("POST", `/api/orders/${held.body.order.id}/cancel`, { token: owner.token })).status).toBe(200);
  expect((await t.api("GET", `${queue}/me`, { token: b.token })).status).toBe(404);
  expect(await t.api("GET", `${queue}/me`, { token: c.token })).toMatchObject(position(200, 1));
  const promoted = await t.api("GET", "/api/me/orders", { token: b.token });
  expect(promoted.body.items).toMatchObject([{ event_id: eventId, status: "pending", items: [{ ticket_type_id: tt.id, quantity: 1 }] }]);
  await expect.poll(async () => (await t.api("GET", "/api/me/orders", { token: c.token })).body.items[0]?.status,
    { timeout: 4500 }).toBe("pending");
  expect((await t.api("GET", `${queue}/me`, { token: c.token })).status).toBe(404);
});

it("promotes one waitlisted user per refunded unit and issues free promoted tickets", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 2, price_cents: 0 }]);
  const paid = await buyTickets(t, owner.token, eventId, tt.id, 2);
  const waiters = await Promise.all([register(t), register(t), register(t)]);
  const queue = path(eventId, tt.id);
  const joins = await Promise.all(Array.from({ length: 5 }, () => t.api("POST", queue, { token: waiters[0]!.token })));
  expect(joins.map((join) => join.status).sort()).toEqual([201, 409, 409, 409, 409]);
  expect(joins.find((join) => join.status === 201)).toMatchObject(position(201, 1));
  for (const [i, user] of waiters.slice(1).entries()) expect(await t.api("POST", queue, { token: user.token })).toMatchObject(position(201, i + 2));
  const refund = await t.api("POST", `/api/orgs/${orgId}/orders/${paid.order.id}/refunds`, {
    token: owner.token, body: { ticket_ids: paid.tickets.map((ticket: { id: string }) => ticket.id) }, headers: { "idempotency-key": "free-refund" },
  });
  expect(refund).toMatchObject({ status: 201, body: { refund: { amount_cents: 0 } } });
  for (const user of waiters.slice(0, 2)) {
    const orders = await t.api("GET", "/api/me/orders", { token: user.token });
    expect(orders.body.items).toMatchObject([{ event_id: eventId, status: "paid", total_cents: 0, expires_at: null }]);
    const tickets = await t.api("GET", "/api/me/tickets", { token: user.token });
    expect(tickets.body.items).toMatchObject([{ ticket_type_id: tt.id, status: "valid", price_cents: 0, code: expect.any(String) }]);
  }
  expect(await t.api("GET", `${queue}/me`, { token: waiters[2]!.token })).toMatchObject(position(200, 1));
});

it("rejects joining unsold, unpublished, mismatched and unauthenticated requests", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const user = await register(t);
  const draft = await createEvent(t, owner.token, orgId, [{}], false);
  const queue = path(eventId, tt.id);
  expect((await t.api("POST", queue)).status).toBe(401);
  expect((await t.api("POST", path(draft.eventId, draft.ticketTypes[0].id), { token: user.token })).status).toBe(404);
  expect((await t.api("POST", path(eventId, draft.ticketTypes[0].id), { token: user.token })).status).toBe(404);
  expect((await t.api("POST", queue, { token: user.token, body: { unexpected: true } })).status).toBe(400);
  expect(await t.api("POST", queue, { token: user.token })).toMatchObject({ status: 409, body: { error: { code: "not_sold_out" } } });
});
