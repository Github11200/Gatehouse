import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { applySchema, createPool } from "../src/db/pool.js";
import { buyTickets, order, pay, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

it("defaults fees and tax to zero and validates their ranges on create and edit", async () => {
  const { owner, orgId, eventId, ticketTypes: [type] } = await setupEvent(t);
  const eventPath = `/api/orgs/${orgId}/events/${eventId}`;
  const typePath = `${eventPath}/ticket-types`;
  const auth = { token: owner.token };
  expect(type.fee_cents).toBe(0);
  expect((await t.api("GET", `/api/events/${eventId}`)).body.event.tax_rate_bps).toBe(0);
  for (const tax_rate_bps of [-1, 2500.5, 2501]) {
    expect(await t.api("POST", `/api/orgs/${orgId}/events`, { ...auth, body: {
      title: "Invalid tax", timezone: "UTC", starts_at_local: "2030-01-01T10:00", ends_at_local: "2030-01-01T12:00", tax_rate_bps,
    } })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    expect((await t.api("PATCH", eventPath, { ...auth, body: { tax_rate_bps } })).status).toBe(400);
  }
  for (const fee_cents of [-1, 0.5, 100_000_001]) {
    expect(await t.api("POST", typePath, { ...auth, body: {
      name: "Invalid fee", quantity: 1, price_cents: 0, fee_cents,
    } })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    expect((await t.api("PATCH", `${typePath}/${type.id}`, { ...auth, body: { fee_cents } })).status).toBe(400);
  }
});

it("snapshots fees and rounded tax, retains fees on refund, and refunds remaining fees on cancellation", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 99 }]);
  const base = `/api/orgs/${orgId}/events/${eventId}`;
  expect((await t.api("PATCH", base, { token: owner.token, body: { tax_rate_bps: 500 } })).status).toBe(200);
  expect((await t.api("PATCH", `${base}/ticket-types/${tt.id}`, { token: owner.token, body: { fee_cents: 11 } })).status).toBe(200);
  const publicEvent = await t.api("GET", `/api/events/${eventId}`);
  expect(publicEvent.body.event.tax_rate_bps).toBe(500);
  expect(publicEvent.body.ticket_types[0].fee_cents).toBe(11);
  const pending = await order(t, owner.token, eventId, [{ ticket_type_id: tt.id, quantity: 2 }]);
  expect(pending).toMatchObject({ status: 201, body: { order: {
    subtotal_cents: 198, discount_cents: 0, fees_cents: 22, tax_cents: 12, total_cents: 232,
  } } });
  expect((await t.api("PATCH", base, { token: owner.token, body: { tax_rate_bps: 0 } })).status).toBe(200);
  expect((await t.api("PATCH", `${base}/ticket-types/${tt.id}`, { token: owner.token, body: { price_cents: 1, fee_cents: 0 } })).status).toBe(200);
  const { body: paid } = await pay(t, owner.token, pending.body.order.id);
  expect(paid.tickets).toMatchObject([{ price_cents: 99, fee_cents: 11, tax_cents: 6 }, { price_cents: 99, fee_cents: 11, tax_cents: 6 }]);
  const snapshot = await t.api("GET", `/api/orders/${paid.order.id}`, { token: owner.token });
  expect(snapshot.body.order).toMatchObject({ total_cents: 232, fees_cents: 22, tax_cents: 12 });
  const refund = await t.api("POST", `/api/orgs/${orgId}/orders/${paid.order.id}/refunds`, {
    token: owner.token, body: { ticket_ids: [paid.tickets[0].id] }, headers: { "idempotency-key": randomUUID() },
  });
  expect(refund).toMatchObject({ status: 201, body: { refund: { amount_cents: 105 } } });
  const ledgerPath = `/api/orgs/${orgId}/ledger`;
  const ledger = await t.api("GET", `${ledgerPath}?limit=1`, { token: owner.token });
  expect(ledger.body.items[0]).toMatchObject({ type: "payment", amount_cents: 232 });
  expect(ledger.body.summary).toEqual({ gross_cents: 232, refunded_cents: 105, net_cents: 127, fees_cents: 22, tax_cents: 6 });
  expect((await t.api("POST", `${base}/cancel`, { token: owner.token })).status).toBe(200);
  const view = await t.api("GET", `/api/orders/${paid.order.id}`, { token: owner.token });
  expect(view.body.tickets).toMatchObject([{ status: "void", refunded_cents: 116 }, { status: "void", refunded_cents: 116 }]);
  expect((await t.api("GET", ledgerPath, { token: owner.token })).body.summary)
    .toEqual({ gross_cents: 232, refunded_cents: 232, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

it("returns retained fees when an already fully refunded order's event is cancelled", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 100 }]);
  const base = `/api/orgs/${orgId}/events/${eventId}`;
  expect((await t.api("PATCH", `${base}/ticket-types/${tt.id}`, { token: owner.token, body: { fee_cents: 25 } })).status).toBe(200);
  const paid = await buyTickets(t, owner.token, eventId, tt.id);
  const refunded = await t.api("POST", `/api/orgs/${orgId}/orders/${paid.order.id}/refunds`, {
    token: owner.token, body: { ticket_ids: [paid.tickets[0].id] }, headers: { "idempotency-key": randomUUID() },
  });
  expect(refunded).toMatchObject({ status: 201, body: { refund: { amount_cents: 100 } } });
  expect((await t.api("POST", `${base}/cancel`, { token: owner.token })).status).toBe(200);
  const view = await t.api("GET", `/api/orders/${paid.order.id}`, { token: owner.token });
  expect(view.body.tickets).toMatchObject([{ status: "void", refunded_cents: 125 }]);
  const ledger = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: owner.token });
  expect(ledger.body.summary).toEqual({ gross_cents: 125, refunded_cents: 125, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  expect(ledger.body.items.filter((entry: { type: string }) => entry.type === "refund")
    .reduce((sum: number, entry: { amount_cents: number }) => sum + entry.amount_cents, 0)).toBe(125);
});

it("requires payment for a zero-price ticket with a fee and imports tickets with no charge", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 0 }]);
  const base = `/api/orgs/${orgId}/events/${eventId}`;
  expect((await t.api("PATCH", base, { token: owner.token, body: { tax_rate_bps: 1300 } })).status).toBe(200);
  expect((await t.api("PATCH", `${base}/ticket-types/${tt.id}`, { token: owner.token, body: { fee_cents: 100 } })).status).toBe(200);
  const pending = await order(t, owner.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }]);
  expect(pending).toMatchObject({ status: 201, body: { order: { status: "pending", total_cents: 113, fees_cents: 100, tax_cents: 13 } } });
  expect((await pay(t, owner.token, pending.body.order.id)).status).toBe(200);
  const guest = await register(t);
  const form = new FormData();
  form.set("file", new Blob([`email,name,ticket_type\n${guest.email},Guest,${tt.name}\n`]), "attendees.csv");
  const imported = await fetch(`${t.url}${base}/attendees/import`, { method: "POST", headers: { authorization: `Bearer ${owner.token}` }, body: form });
  expect(imported.status).toBe(200);
  expect(await imported.json()).toMatchObject({ imported: 1 });
  const tickets = await t.api("GET", "/api/me/tickets", { token: guest.token });
  expect(tickets.body.items).toMatchObject([{ price_cents: 0, fee_cents: 0, tax_cents: 0 }]);
});

it("backfills pre-addendum order and refund totals without changing existing records on restart", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const paid = await buyTickets(t, owner.token, eventId, tt.id);
  const orderId = paid.order.id;
  const ticketId = paid.tickets[0].id;
  expect(await t.api("POST", `/api/orgs/${orgId}/orders/${orderId}/refunds`, {
    token: owner.token, body: { ticket_ids: [ticketId] }, headers: { "idempotency-key": randomUUID() },
  })).toMatchObject({ status: 201 });

  const db = createPool(t.config.databaseUrl);
  try {
    // Defaults applied when the columns are first added to a legacy database.
    await db.query("UPDATE orders SET subtotal_cents = 0 WHERE id = $1", [orderId]);
    await db.query("UPDATE tickets SET refunded_cents = 0 WHERE id = $1", [ticketId]);
    await applySchema(db);
    await applySchema(db);
  } finally {
    await db.end();
  }
  expect(await t.api("GET", `/api/orders/${orderId}`, { token: owner.token })).toMatchObject({
    status: 200, body: { order: { subtotal_cents: 2500, total_cents: 2500 }, tickets: [{ refunded_cents: 2500 }] },
  });
  const ledger = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: owner.token });
  expect(ledger.body.summary).toMatchObject({ gross_cents: 2500, refunded_cents: 2500, net_cents: 0 });
  expect(ledger.body.items).toHaveLength(2);
});

it("still writes a refund ledger entry when refunding a price-0 ticket whose fee is kept", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 0 }]);
  const base = `/api/orgs/${orgId}/events/${eventId}`;
  expect((await t.api("PATCH", `${base}/ticket-types/${tt.id}`, { token: owner.token, body: { fee_cents: 50 } })).status).toBe(200);
  const paid = await buyTickets(t, owner.token, eventId, tt.id);
  expect(paid.order).toMatchObject({ status: "paid", total_cents: 50 });
  const refund = await t.api("POST", `/api/orgs/${orgId}/orders/${paid.order.id}/refunds`, {
    token: owner.token, body: { ticket_ids: [paid.tickets[0].id] }, headers: { "idempotency-key": randomUUID() },
  });
  expect(refund).toMatchObject({ status: 201, body: { refund: { amount_cents: 0 }, order: { status: "refunded" } } });
  const ledger = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: owner.token });
  expect(ledger.body.items.map((e: { type: string; amount_cents: number }) => [e.type, e.amount_cents]))
    .toEqual([["payment", 50], ["refund", 0]]);
});
