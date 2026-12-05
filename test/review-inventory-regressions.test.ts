import { afterAll, beforeAll, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { createEvent, order, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp({ SWEEP_INTERVAL_MS: "600000" }); });
afterAll(async () => { await t?.close(); });

it("promotes a waiter after sales close", async () => {
  const { owner, orgId, eventId, ticketTypes: [type] } = await setupEvent(t, [{ quantity: 1 }]);
  const waiter = await register(t);
  const held = await order(t, owner.token, eventId, [{ ticket_type_id: type.id, quantity: 1 }]);
  expect((await t.api("POST", `/api/events/${eventId}/ticket-types/${type.id}/waitlist`, { token: waiter.token })).status).toBe(201);
  const db = createPool(t.config.databaseUrl);
  try {
    await db.query("UPDATE ticket_types SET sales_end = now() - interval '1 minute' WHERE id = $1", [type.id]);
    expect((await t.api("POST", `/api/orders/${held.body.order.id}/cancel`, { token: owner.token })).status).toBe(200);
    expect((await t.api("GET", "/api/me/orders", { token: waiter.token })).body.items).toMatchObject([{ event_id: eventId, status: "pending" }]);
  } finally { await db.end(); }
});

it("preserves waitlist priority for expired inventory in imports and seat maps", async () => {
  const { owner, orgId, eventId, ticketTypes: [type] } = await setupEvent(t, [{ name: "GA", quantity: 1 }]);
  const waiter = await register(t);
  const held = await order(t, owner.token, eventId, [{ ticket_type_id: type.id, quantity: 1 }]);
  expect((await t.api("POST", `/api/events/${eventId}/ticket-types/${type.id}/waitlist`, { token: waiter.token })).status).toBe(201);
  const db = createPool(t.config.databaseUrl);
  try {
    await db.query("UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1", [held.body.order.id]);
    const form = new FormData();
    form.set("file", new Blob(["email,name,ticket_type\nperson@example.com,Person,GA"]), "people.csv");
    const imported = await fetch(`${t.url}/api/orgs/${orgId}/events/${eventId}/attendees/import`, {
      method: "POST", headers: { authorization: `Bearer ${owner.token}` }, body: form,
    });
    expect(imported.status).toBe(409);
    expect(await imported.json()).toMatchObject({ error: { code: "sold_out" } });

    const seatType = await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/ticket-types`, {
      token: owner.token, body: { name: "Seat", price_cents: 100, seats: ["A1"] },
    });
    const seatId = seatType.body.ticket_type.id;
    const seatOrder = await t.api("POST", `/api/events/${eventId}/orders`, {
      token: owner.token, headers: { "idempotency-key": "seat-priority" }, body: { items: [{ ticket_type_id: seatId, seats: ["A1"] }] },
    });
    expect(seatOrder.status).toBe(201);
    expect((await t.api("POST", `/api/events/${eventId}/ticket-types/${seatId}/waitlist`, { token: waiter.token })).status).toBe(201);
    await db.query("UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1", [seatOrder.body.order.id]);
    const map = await t.api("GET", `/api/events/${eventId}/ticket-types/${seatId}/seats`);
    expect(map.body.items).toEqual([{ label: "A1", status: "held" }]);
  } finally { await db.end(); }
});

it("keeps expired orders expired when their event is cancelled", async () => {
  const { owner, orgId, eventId, ticketTypes: [type] } = await setupEvent(t, [{ quantity: 2 }]);
  const expired = await order(t, owner.token, eventId, [{ ticket_type_id: type.id, quantity: 1 }]);
  const live = await order(t, owner.token, eventId, [{ ticket_type_id: type.id, quantity: 1 }]);
  const db = createPool(t.config.databaseUrl);
  try {
    await db.query("UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired.body.order.id]);
    expect((await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/cancel`, { token: owner.token })).status).toBe(200);
    expect((await t.api("GET", `/api/orders/${expired.body.order.id}`, { token: owner.token })).body.order.status).toBe("expired");
    expect((await t.api("GET", `/api/orders/${live.body.order.id}`, { token: owner.token })).body.order.status).toBe("cancelled");
  } finally { await db.end(); }
});

it("resolves event visibility before rejecting a missing idempotency key", async () => {
  const { owner, orgId, eventId } = await setupEvent(t);
  const draft = await createEvent(t, owner.token, orgId, [{}], false);
  for (const id of ["missing", draft.eventId]) {
    expect(await t.api("POST", `/api/events/${id}/orders`, { token: owner.token, body: { items: [] } }))
      .toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
  }
  expect(await t.api("POST", `/api/events/${eventId}/orders`, { token: owner.token, body: { items: [] } }))
    .toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
});
