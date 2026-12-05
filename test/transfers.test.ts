import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { addMember, buyTickets, createEvent, pay, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
let setup: Awaited<ReturnType<typeof setupEvent>>;

beforeAll(async () => {
  t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: "127.0.0.1" });
  setup = await setupEvent(t);
});
afterAll(async () => { await t?.close(); });

const ticketPath = (id: string) => `/api/tickets/${id}`;
const transfer = (id: string, token: string, to_email: unknown) =>
  t.api("POST", `${ticketPath(id)}/transfer`, { token, body: { to_email } });

it("preserves a discounted, taxed seat through transfer, export, and refund", async () => {
  const { owner, orgId, eventId } = setup;
  const buyer = await register(t);
  const recipient = await register(t);
  const eventPath = `/api/orgs/${orgId}/events/${eventId}`;
  expect((await t.api("PATCH", eventPath, { token: owner.token, body: { tax_rate_bps: 1000 } })).status).toBe(200);
  const type = await t.api("POST", `${eventPath}/ticket-types`, {
    token: owner.token, body: { name: "Balcony", seats: ["BAL-1"], price_cents: 501, fee_cents: 50 },
  });
  expect(type.status).toBe(201);
  const ticketTypeId = type.body.ticket_type.id;
  expect((await t.api("POST", `${eventPath}/promo-codes`, {
    token: owner.token, body: { code: "BALCONY", discount_type: "percent", discount_value: 50, ticket_type_ids: [ticketTypeId] },
  })).status).toBe(201);
  const held = await t.api("POST", `/api/events/${eventId}/orders`, {
    token: buyer.token, headers: { "idempotency-key": randomUUID() },
    body: { promo_code: "balcony", items: [{ ticket_type_id: ticketTypeId, seats: ["bal-1"] }] },
  });
  expect(held).toMatchObject({ status: 201, body: { order: {
    status: "pending", promo_code: "BALCONY", subtotal_cents: 501, discount_cents: 250,
    fees_cents: 50, tax_cents: 30, total_cents: 331,
  } } });
  const orderId = held.body.order.id;
  const paid = await pay(t, buyer.token, orderId);
  expect(paid).toMatchObject({ status: 200, body: { tickets: [{ seat: "BAL-1", price_paid_cents: 251 }] } });
  const ticketId = paid.body.tickets[0].id;
  expect(await transfer(ticketId, buyer.token, recipient.email)).toMatchObject({
    status: 200, body: { ticket: { seat: "BAL-1", price_paid_cents: 251, fee_cents: 50, tax_cents: 30 } },
  });
  const attendees = await t.api("GET", `${eventPath}/attendees?q=${recipient.email}`, { token: owner.token });
  expect(attendees.body.items).toMatchObject([{ id: ticketId, holder_email: recipient.email, seat: "BAL-1" }]);
  const csv = await t.api("GET", `${eventPath}/attendees.csv`, { token: owner.token });
  expect(csv.body).toContain(`${ticketId},${recipient.email},Test User,Balcony,BAL-1,valid,`);
  expect(await t.api("POST", `/api/orgs/${orgId}/orders/${orderId}/refunds`, {
    token: owner.token, headers: { "idempotency-key": randomUUID() }, body: { ticket_ids: [ticketId] },
  })).toMatchObject({ status: 201, body: { refund: { amount_cents: 281 } } });
  expect(await t.api("GET", ticketPath(ticketId), { token: recipient.token })).toMatchObject({
    status: 200, body: { ticket: { status: "void", seat: "BAL-1", refunded_cents: 281 } },
  });
});

it("moves holder and code, preserves the ticket, hides the buyer's code, and emits a code-free webhook", async () => {
  const received: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing webhook receiver");
  expect((await t.api("POST", `/api/orgs/${setup.orgId}/webhooks`, {
    token: setup.owner.token,
    body: { url: `http://127.0.0.1:${address.port}/transfers`, events: ["ticket.transferred"] },
  })).status).toBe(201);

  const buyer = await register(t);
  const recipient = await register(t);
  const staff = await addMember(t, setup.owner.token, setup.orgId, "staff");
  const { order, tickets: [original] } = await buyTickets(t, buyer.token, setup.eventId, setup.ticketTypes[0].id);
  expect((await t.api("GET", ticketPath(original.id), { token: buyer.token })).body.ticket.code).toBe(original.code);
  const moved = await transfer(original.id, buyer.token, recipient.email.toUpperCase());
  expect(moved.status).toBe(200);
  expect(moved.body.ticket).toMatchObject({
    id: original.id, order_id: order.id, holder_email: recipient.email.toUpperCase(),
    status: "valid", price_cents: original.price_cents, fee_cents: original.fee_cents,
    tax_cents: original.tax_cents, seat: original.seat, transfer_count: 1,
  });
  expect(moved.body.ticket).not.toHaveProperty("code");
  expect(await t.api("GET", ticketPath(original.id), { token: buyer.token })).toMatchObject({ status: 404 });
  const recipientTicket = (await t.api("GET", ticketPath(original.id), { token: recipient.token })).body.ticket;
  expect(recipientTicket.code).not.toBe(original.code);
  expect((await t.api("GET", "/api/me/tickets", { token: buyer.token })).body.items).not.toContainEqual(expect.objectContaining({ id: original.id }));
  expect((await t.api("GET", "/api/me/tickets", { token: recipient.token })).body.items).toContainEqual(expect.objectContaining({ id: original.id }));
  const buyerOrder = await t.api("GET", `/api/orders/${order.id}`, { token: buyer.token });
  expect(buyerOrder.body.tickets[0]).toMatchObject({ id: original.id, holder_email: recipient.email.toUpperCase() });
  expect(buyerOrder.body.tickets[0]).not.toHaveProperty("code");
  const buyerOrders = await t.api("GET", "/api/me/orders", { token: buyer.token });
  const listedTicket = buyerOrders.body.items.find((item: { id: string }) => item.id === order.id)?.tickets[0];
  expect(listedTicket).toMatchObject({ id: original.id, holder_email: recipient.email.toUpperCase() });
  expect(listedTicket).not.toHaveProperty("code");
  expect((await t.api("GET", `/api/orders/${order.id}`, { token: staff.token })).body.tickets[0].code).toBe(recipientTicket.code);
  expect(await t.api("POST", `/api/orgs/${setup.orgId}/events/${setup.eventId}/check-in`, {
    token: staff.token, body: { code: original.code },
  })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
  await expect.poll(() => received).toHaveLength(1);
  expect(received[0]).toMatchObject({
    type: "ticket.transferred",
    data: { ticket: { id: original.id, holder_email: recipient.email.toUpperCase() }, from_email: buyer.email, to_email: recipient.email.toUpperCase() },
  });
  // Unconditional: never gate the no-code assertion on a conditional receiver or delivery.
  expect(received[0].data.ticket).not.toHaveProperty("code");
  expect(JSON.stringify(received[0])).not.toContain(recipientTicket.code);
});

it("rejects non-holders before body validation, validates recipients, and caps transfers at three", async () => {
  const users = await Promise.all(Array.from({ length: 5 }, () => register(t)));
  const [buyer, next, third, fourth, outsider] = users;
  const { tickets: [ticket] } = await buyTickets(t, buyer!.token, setup.eventId, setup.ticketTypes[0].id);
  expect(await t.api("GET", ticketPath(ticket.id))).toMatchObject({ status: 401 });
  expect(await t.api("POST", `${ticketPath(ticket.id)}/transfer`, { token: outsider!.token, body: "{bad json" })).toMatchObject({ status: 404 });
  expect(await t.api("GET", ticketPath(ticket.id), { token: outsider!.token })).toMatchObject({ status: 404 });
  for (const to of [buyer!.email.toUpperCase(), "bad", 123]) {
    expect(await transfer(ticket.id, buyer!.token, to)).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  }
  for (const [from, to, count] of [[buyer, next, 1], [next, third, 2], [third, fourth, 3]] as const) {
    const r = await transfer(ticket.id, from!.token, to!.email);
    expect(r).toMatchObject({ status: 200, body: { ticket: { transfer_count: count } } });
  }
  expect(await transfer(ticket.id, fourth!.token, outsider!.email)).toMatchObject({ status: 409, body: { error: { code: "transfer_limit_reached" } } });
});

it("returns state conflicts for checked-in, void and closed tickets", async () => {
  const buyer = await register(t);
  const recipient = await register(t);
  const staff = await addMember(t, setup.owner.token, setup.orgId, "staff");
  const { tickets: [checked] } = await buyTickets(t, buyer.token, setup.eventId, setup.ticketTypes[0].id);
  expect((await t.api("POST", `/api/orgs/${setup.orgId}/events/${setup.eventId}/check-in`, {
    token: staff.token, body: { code: checked.code },
  })).status).toBe(200);
  expect(await transfer(checked.id, buyer.token, recipient.email)).toMatchObject({ status: 409, body: { error: { code: "ticket_checked_in" } } });
  const { order, tickets: [voided] } = await buyTickets(t, buyer.token, setup.eventId, setup.ticketTypes[0].id);
  expect((await t.api("POST", `/api/orgs/${setup.orgId}/orders/${order.id}/refunds`, {
    token: setup.owner.token, headers: { "idempotency-key": `refund-${voided.id}` }, body: { ticket_ids: [voided.id] },
  })).status).toBe(201);
  expect(await transfer(voided.id, buyer.token, recipient.email)).toMatchObject({ status: 409, body: { error: { code: "ticket_void" } } });
  const other = await createEvent(t, setup.owner.token, setup.orgId);
  const { tickets: [closed] } = await buyTickets(t, buyer.token, other.eventId, other.ticketTypes[0].id);
  expect((await t.api("POST", `/api/orgs/${setup.orgId}/events/${other.eventId}/cancel`, { token: setup.owner.token })).status).toBe(200);
  expect(await transfer(closed.id, buyer.token, recipient.email)).toMatchObject({ status: 409, body: { error: { code: "transfer_closed" } } });
});

it("serializes simultaneous transfers and check-ins without 500s or stale codes", async () => {
  const buyer = await register(t);
  const a = await register(t);
  const b = await register(t);
  const staff = await addMember(t, setup.owner.token, setup.orgId, "staff");
  const checkinPath = `/api/orgs/${setup.orgId}/events/${setup.eventId}/check-in`;
  const { tickets: [first] } = await buyTickets(t, buyer.token, setup.eventId, setup.ticketTypes[0].id);
  const pair = await Promise.all([transfer(first.id, buyer.token, a.email), transfer(first.id, buyer.token, b.email)]);
  expect(pair.filter((r) => r.status === 200)).toHaveLength(1);
  expect(pair.filter((r) => r.status !== 200)).toMatchObject([{ status: 404, body: { error: { code: "not_found" } } }]);
  const { tickets: [second] } = await buyTickets(t, buyer.token, setup.eventId, setup.ticketTypes[0].id);
  const [moved, scanned] = await Promise.all([
    transfer(second.id, buyer.token, a.email),
    t.api("POST", checkinPath, { token: staff.token, body: { code: second.code } }),
  ]);
  expect([[200, 404], [409, 200]]).toContainEqual([moved.status, scanned.status]);
  if (moved.status === 409) expect(moved.body.error.code).toBe("ticket_checked_in");
  if (scanned.status === 404) expect(scanned.body.error.code).toBe("not_found");
});

it("serializes transfer and refund, retaining the new holder on a refunded ticket", async () => {
  const buyer = await register(t);
  const recipient = await register(t);
  const { order, tickets: [ticket] } = await buyTickets(t, buyer.token, setup.eventId, setup.ticketTypes[0].id);
  const [moved, refunded] = await Promise.all([
    transfer(ticket.id, buyer.token, recipient.email),
    t.api("POST", `/api/orgs/${setup.orgId}/orders/${order.id}/refunds`, {
      token: setup.owner.token, headers: { "idempotency-key": `race-${ticket.id}` },
      body: { ticket_ids: [ticket.id] },
    }),
  ]);
  expect(refunded.status).toBe(201);
  expect([200, 409]).toContain(moved.status);
  if (moved.status === 409) expect(moved.body.error.code).toBe("ticket_void");
  if (moved.status === 200) {
    const current = await t.api("GET", ticketPath(ticket.id), { token: recipient.token });
    expect(current.body.ticket).toMatchObject({ holder_email: recipient.email, status: "void", transfer_count: 1 });
  }
});
