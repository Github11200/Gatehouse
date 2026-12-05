import { afterAll, beforeAll, expect, it } from "vitest";
import { buyTickets, setupEvent } from "../fixtures.js";
import { register, startTestApp, type TestApp } from "../helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

it("promotes waitlisted users when a ticket type's quantity is increased", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 1 }]);
  await buyTickets(t, owner.token, eventId, tt.id);

  const waiters = await Promise.all([register(t), register(t)]);
  const queue = `/api/events/${eventId}/ticket-types/${tt.id}/waitlist`;
  for (const waiter of waiters) {
    expect((await t.api("POST", queue, { token: waiter.token })).status).toBe(201);
  }

  expect(await t.api("PATCH", `/api/orgs/${orgId}/events/${eventId}/ticket-types/${tt.id}`, {
    token: owner.token,
    body: { quantity: 3 },
  })).toMatchObject({ status: 200, body: { ticket_type: { quantity: 3 } } });

  for (const waiter of waiters) {
    const orders = await t.api("GET", "/api/me/orders", { token: waiter.token });
    expect(orders.body.items).toMatchObject([
      { event_id: eventId, status: "pending", items: [{ ticket_type_id: tt.id, quantity: 1 }] },
    ]);
    expect((await t.api("GET", `${queue}/me`, { token: waiter.token })).status).toBe(404);
  }
});
