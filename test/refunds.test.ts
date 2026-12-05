import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { addMember, buyTickets, createOrg, order, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

const refund = (token: string | undefined, orgId: string, orderId: string, ticketIds: unknown, key = randomUUID()) =>
  t.api("POST", `/api/orgs/${orgId}/orders/${orderId}/refunds`, { token, body: { ticket_ids: ticketIds }, headers: { "idempotency-key": key } });
const expectError = (r: unknown, status: number, code: string) => expect(r).toMatchObject({ status, body: { error: { code } } });

it("balances the whole ledger during concurrent purchases and refunds, independently of pagination", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 40, price_cents: 725 }]);
  const buyer = await register(t);
  const first = await Promise.all(Array.from({ length: 8 }, () => buyTickets(t, buyer.token, eventId, tt.id, 2)));
  const next = Array.from({ length: 8 }, () => buyTickets(t, buyer.token, eventId, tt.id, 1));
  const partials = first.map((o) => refund(owner.token, orgId, o.order.id, [o.tickets[0].id]));
  const [more, refunded] = await Promise.all([Promise.all(next), Promise.all(partials)]);
  for (const r of refunded) expect(r).toMatchObject({ status: 201, body: { order: { status: "partially_refunded" }, refund: { amount_cents: 725 } } });
  const finals = await Promise.all([...first.map((o) => [o, 1] as const), ...more.map((o) => [o, 0] as const)]
    .map(([o, index]) => refund(owner.token, orgId, o.order.id, [o.tickets[index].id])));
  for (const r of finals) expect(r).toMatchObject({ status: 201, body: { order: { status: "refunded" } } });
  const ledger = `/api/orgs/${orgId}/ledger`;
  const page = await t.api("GET", `${ledger}?limit=1`, { token: owner.token });
  expect(page.status).toBe(200);
  expect(page.body.items).toHaveLength(1);
  expect(page.body.items[0]).toEqual({ id: expect.any(String), order_id: expect.any(String), type: "payment", amount_cents: 1450, created_at: expect.any(String) });
  expect(page.body.summary).toEqual({ gross_cents: 17400, refunded_cents: 17400, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  expect(page.body.next_cursor).toEqual(expect.any(String));
  const rest = await t.api("GET", `${ledger}?cursor=${page.body.next_cursor}`, { token: owner.token });
  expect(rest.body.summary).toEqual(page.body.summary);
  expect(rest.body.items[0].id).not.toBe(page.body.items[0].id);
});

it("replays ten concurrent requests as one refund and rejects changed payloads", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const { order: paid, tickets } = await buyTickets(t, owner.token, eventId, tt.id, 2);
  const ids = tickets.map((ticket: { id: string }) => ticket.id);
  const key = randomUUID();
  const responses = await Promise.all(Array.from({ length: 10 }, () => refund(owner.token, orgId, paid.id, ids, key)));
  for (const r of responses) {
    expect(r.status).toBe(201);
    expect(r.body).toEqual(responses[0]!.body);
  }
  expect((await refund(owner.token, orgId, paid.id, [...ids].reverse(), key)).body).toEqual(responses[0]!.body);
  expectError(await refund(owner.token, orgId, paid.id, ids.slice(0, 1), key), 409, "idempotency_conflict");
  expectError(await refund(owner.token, orgId, paid.id, ids), 409, "already_refunded");
  const ledger = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: owner.token });
  expect(ledger.body.items.map((x: { type: string }) => x.type)).toEqual(["payment", "refund"]);
  expect(ledger.body.summary).toEqual({ gross_cents: 5000, refunded_cents: 5000, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

it("refunds nothing if any ticket fails and does not consume the failed key", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const { order: paid, tickets } = await buyTickets(t, owner.token, eventId, tt.id, 3);
  const other = await buyTickets(t, owner.token, eventId, tt.id);
  const key = randomUUID();
  expectError(await refund(owner.token, orgId, paid.id, [tickets[0].id, other.tickets[0].id], key), 400, "validation_error");
  expect((await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/check-in`, { token: owner.token, body: { code: tickets[1].code } })).status).toBe(200);
  expectError(await refund(owner.token, orgId, paid.id, [tickets[0].id, tickets[1].id], key), 409, "ticket_checked_in");
  expect((await refund(owner.token, orgId, paid.id, [tickets[0].id], key)).status).toBe(201);
  expectError(await refund(owner.token, orgId, paid.id, [tickets[0].id, tickets[2].id]), 409, "already_refunded");
  const view = await t.api("GET", `/api/orders/${paid.id}`, { token: owner.token });
  expect(view.body.tickets.map((ticket: { status: string }) => ticket.status)).toEqual(["void", "checked_in", "valid"]);
});

it("enforces auth, tenant and owner precedence before validating refunds and ledger queries", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const staff = await addMember(t, owner.token, orgId, "staff");
  const outsider = await register(t);
  const anotherOrg = await createOrg(t, outsider.token);
  const pending = await order(t, owner.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }]);
  const id = pending.body.order.id;
  expectError(await refund(undefined, orgId, id, 42), 401, "unauthenticated");
  expectError(await refund(outsider.token, orgId, id, 42), 404, "not_found");
  expectError(await refund(outsider.token, anotherOrg, id, 42), 404, "not_found");
  expectError(await refund(staff.token, orgId, "missing", 42), 404, "not_found");
  expectError(await refund(staff.token, orgId, id, 42), 403, "forbidden");
  expectError(await refund(owner.token, orgId, id, []), 400, "validation_error");
  expectError(await refund(owner.token, orgId, id, ["a", "a"]), 400, "validation_error");
  expectError(await refund(owner.token, orgId, id, ["a"]), 409, "invalid_order_state");
  const ledger = `/api/orgs/${orgId}/ledger?limit=bad`;
  expectError(await t.api("GET", ledger, { token: outsider.token }), 404, "not_found");
  expectError(await t.api("GET", ledger, { token: staff.token }), 403, "forbidden");
  expectError(await t.api("GET", ledger, { token: owner.token }), 400, "validation_error");
});

it("checks tickets, not order state, when the order is already refunded", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const { order: paid, tickets: [ticket] } = await buyTickets(t, owner.token, eventId, tt.id, 1);
  const other = await buyTickets(t, owner.token, eventId, tt.id);
  expect((await refund(owner.token, orgId, paid.id, [ticket.id], "K1")).status).toBe(201);
  expectError(await refund(owner.token, orgId, paid.id, [ticket.id], "K2"), 409, "already_refunded");
  expectError(await refund(owner.token, orgId, paid.id, [other.tickets[0].id], "K3"), 400, "validation_error");
  expect((await refund(owner.token, orgId, paid.id, [ticket.id], "K1")).status).toBe(201);
});

it("returns already_refunded for a voided ticket after the event is cancelled", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const { order: paid, tickets: [ticket] } = await buyTickets(t, owner.token, eventId, tt.id, 1);
  expect((await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/cancel`, { token: owner.token })).status).toBe(200);
  expectError(await refund(owner.token, orgId, paid.id, [ticket.id]), 409, "already_refunded");
});
