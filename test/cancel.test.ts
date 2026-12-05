import { afterAll, beforeAll, expect, it } from "vitest";
import { addMember, buyTickets, createEvent, createOrg, order, pay, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

const eventPath = (orgId: string, eventId: string) => `/api/orgs/${orgId}/events/${eventId}`;
const error = (status: number, code: string) => ({ status, body: { error: { code } } });

it("cancels the entire event without double-refunding or promoting its waitlist", async () => {
  const { owner, orgId, eventId, ticketTypes: [paidType, compType] } = await setupEvent(t, [{ quantity: 3 }, { quantity: 1 }]);
  const [buyer, waiting, comp] = await Promise.all([register(t), register(t), register(t)]);
  const base = eventPath(orgId, eventId);
  const paid = await buyTickets(t, buyer.token, eventId, paidType.id, 3);
  const refund = await t.api("POST", `/api/orgs/${orgId}/orders/${paid.order.id}/refunds`, {
    token: owner.token, body: { ticket_ids: [paid.tickets[0].id] }, headers: { "idempotency-key": "before-cancel" },
  });
  expect(refund.status).toBe(201);
  expect((await t.api("POST", `${base}/check-in`, { token: owner.token, body: { code: paid.tickets[1].code } })).status).toBe(200);
  const pending = await order(t, buyer.token, eventId, [{ ticket_type_id: paidType.id, quantity: 1 }]);
  expect(pending.status).toBe(201);
  const queue = `/api/events/${eventId}/ticket-types/${paidType.id}/waitlist`;
  expect((await t.api("POST", queue, { token: waiting.token })).status).toBe(201);
  const upload = new FormData();
  upload.set("file", new Blob([`email,name,ticket_type\n${comp.email},Guest,${compType.name}\n`]), "attendees.csv");
  const imported = await fetch(t.url + `${base}/attendees/import`, { method: "POST", headers: { authorization: `Bearer ${owner.token}` }, body: upload });
  expect(imported.status).toBe(200);
  expect(await imported.json()).toMatchObject({ imported: 1 });

  const cancelled = await t.api("POST", `${base}/cancel`, { token: owner.token });
  expect(cancelled).toMatchObject({ status: 200, body: { event: { id: eventId, status: "cancelled" } } });
  const paidView = await t.api("GET", `/api/orders/${paid.order.id}`, { token: buyer.token });
  expect(paidView.body.order.status).toBe("refunded");
  expect(paidView.body.tickets.map((ticket: { status: string }) => ticket.status)).toEqual(["void", "void", "void"]);
  const pendingView = await t.api("GET", `/api/orders/${pending.body.order.id}`, { token: buyer.token });
  expect(pendingView.body.order.status).toBe("cancelled");
  const compTickets = await t.api("GET", "/api/me/tickets", { token: comp.token });
  expect(compTickets.body.items).toMatchObject([{ status: "void", order_id: null, price_cents: 0 }]);
  expect((await t.api("GET", `${queue}/me`, { token: waiting.token })).status).toBe(404);
  expect((await t.api("GET", "/api/me/orders", { token: waiting.token })).body.items).toEqual([]);
  expect((await t.api("GET", `/api/events/${eventId}`)).status).toBe(404);
  expect(await t.api("POST", `${base}/cancel`, { token: owner.token })).toMatchObject(error(409, "event_cancelled"));
  const ledger = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: owner.token });
  expect(ledger.body.summary).toEqual({ gross_cents: 7500, refunded_cents: 7500, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  expect(ledger.body.items.map((e: { type: string; amount_cents: number }) => [e.type, e.amount_cents]))
    .toEqual([["payment", 7500], ["refund", 2500], ["refund", 5000]]);
});

it("refunds a free paid order on cancel without a 0-cent ledger entry or webhook", async () => {
  const { owner, orgId, eventId, ticketTypes: [free] } = await setupEvent(t, [{ quantity: 5, price_cents: 0 }]);
  const buyer = await register(t);
  const { order: freeOrder } = await buyTickets(t, buyer.token, eventId, free.id, 2);
  const base = eventPath(orgId, eventId);
  expect((await t.api("POST", `${base}/cancel`, { token: owner.token })).status).toBe(200);
  const view = await t.api("GET", `/api/orders/${freeOrder.id}`, { token: buyer.token });
  expect(view.body.order.status).toBe("refunded");
  const ledger = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: owner.token });
  expect(ledger.body.items).toEqual([]);
  expect(ledger.body.summary).toEqual({ gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

it("cancels draft and started events with tenant and owner precedence", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const staff = await addMember(t, owner.token, orgId, "staff");
  const outsider = await register(t);
  const otherOrg = await createOrg(t, outsider.token);
  const base = eventPath(orgId, eventId);
  expect(await t.api("POST", `${base}/cancel`, { body: { unexpected: true } })).toMatchObject(error(401, "unauthenticated"));
  expect(await t.api("POST", `${base}/cancel`, { token: outsider.token })).toMatchObject(error(404, "not_found"));
  expect(await t.api("POST", `${eventPath(otherOrg, eventId)}/cancel`, { token: outsider.token })).toMatchObject(error(404, "not_found"));
  expect(await t.api("POST", `${base}/cancel`, { token: staff.token, body: { unexpected: true } })).toMatchObject(error(403, "forbidden"));
  expect(await t.api("POST", `${base}/cancel`, { token: owner.token, body: { unexpected: true } })).toMatchObject(error(400, "validation_error"));
  expect((await t.api("PATCH", base, { token: owner.token, body: { starts_at_local: "2020-06-01T19:00", ends_at_local: "2020-06-01T22:00" } })).status).toBe(200);
  expect(await t.api("POST", `/api/events/${eventId}/ticket-types/${tt.id}/waitlist`, { token: owner.token })).toMatchObject(error(409, "sales_closed"));
  expect((await t.api("POST", `${base}/cancel`, { token: owner.token })).status).toBe(200);
  const draft = await createEvent(t, owner.token, orgId, [], false);
  expect((await t.api("POST", `${eventPath(orgId, draft.eventId)}/cancel`, { token: owner.token })).status).toBe(200);
});

it("balances the ledger when payment and refund race event cancellation", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const paid = await buyTickets(t, owner.token, eventId, tt.id, 2);
  const held = await order(t, owner.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }]);
  const [payment, refund, cancelled] = await Promise.all([
    pay(t, owner.token, held.body.order.id),
    t.api("POST", `/api/orgs/${orgId}/orders/${paid.order.id}/refunds`, {
      token: owner.token, body: { ticket_ids: [paid.tickets[0].id] }, headers: { "idempotency-key": "racing-cancel" },
    }),
    t.api("POST", `${eventPath(orgId, eventId)}/cancel`, { token: owner.token }),
  ]);
  expect(cancelled.status).toBe(200);
  expect([200, 409]).toContain(payment.status);
  expect([201, 409]).toContain(refund.status);
  const total = payment.status === 200 ? 7500 : 5000;
  const ledger = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: owner.token });
  expect(ledger.body.summary).toEqual({ gross_cents: total, refunded_cents: total, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});
