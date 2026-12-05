import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, buyTickets, createEvent, setupEvent } from "./fixtures.js";
import { register, startTestApp, uniqueEmail, type TestApp } from "./helpers.js";

// Edge cases for Addendum B §4 (ticket transfers) not covered by test/transfers.test.ts.

let t: TestApp;
let db: pg.Pool;
let receiver: Server;
let setup: Awaited<ReturnType<typeof setupEvent>>;
let staff: Awaited<ReturnType<typeof register>>;

beforeAll(async () => {
  t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: "127.0.0.1" });
  db = new pg.Pool({ connectionString: t.config.databaseUrl });
  receiver = createServer((req, res) => { req.resume(); req.on("end", () => res.writeHead(204).end()); });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const address = receiver.address();
  if (!address || typeof address === "string") throw new Error("no receiver address");
  setup = await setupEvent(t, [{ quantity: 1000, max_per_order: 10 }]);
  staff = await addMember(t, setup.owner.token, setup.orgId, "staff");
  const hook = await t.api("POST", `/api/orgs/${setup.orgId}/webhooks`, {
    token: setup.owner.token, body: { url: `http://127.0.0.1:${address.port}/hook`, events: ["ticket.transferred"] },
  });
  if (hook.status !== 201) throw new Error(`webhook ${hook.status} ${JSON.stringify(hook.body)}`);
});
afterAll(async () => {
  await db?.end();
  await new Promise<void>((resolve) => (receiver ? receiver.close(() => resolve()) : resolve()));
  await t?.close();
});

const ticketPath = (id: string) => `/api/tickets/${id}`;
const transfer = (id: string, token: string | undefined, body: unknown) =>
  t.api("POST", `${ticketPath(id)}/transfer`, { token, body });
const sendTo = (id: string, token: string, to_email: string) => transfer(id, token, { to_email });
const checkIn = (code: string, eventId = setup.eventId, token = staff.token) =>
  t.api("POST", `/api/orgs/${setup.orgId}/events/${eventId}/check-in`, { token, body: { code } });
const refund = (orderId: string, ticketIds: string[], token = setup.owner.token) =>
  t.api("POST", `/api/orgs/${setup.orgId}/orders/${orderId}/refunds`, {
    token, headers: { "idempotency-key": randomUUID() }, body: { ticket_ids: ticketIds },
  });
const row = async (id: string) =>
  (await db.query("SELECT holder_email, code, status, transfer_count, order_id FROM tickets WHERE id = $1", [id])).rows[0];
const transferEvents = async (ticketId: string) =>
  (await db.query("SELECT body FROM webhook_events WHERE type = 'ticket.transferred' AND body LIKE $1 ORDER BY created_at", [`%${ticketId}%`])).rows;
const buyOne = async (token: string, eventId = setup.eventId, typeId = setup.ticketTypes[0].id) => {
  const r = await buyTickets(t, token, eventId, typeId, 1);
  return { order: r.order, ticket: r.tickets[0] };
};

describe("who may transfer", () => {
  it("returns 401 without a token on the transfer route, before looking up the ticket", async () => {
    const buyer = await register(t);
    const { ticket } = await buyOne(buyer.token);
    expect(await transfer(ticket.id, undefined, { to_email: uniqueEmail() })).toMatchObject({ status: 401 });
    expect(await transfer("tkt_doesnotexist", undefined, { to_email: uniqueEmail() })).toMatchObject({ status: 401 });
    expect((await row(ticket.id)).transfer_count).toBe(0);
  });

  it("returns 404 for unknown and malformed ticket ids", async () => {
    const buyer = await register(t);
    for (const id of ["tkt_doesnotexist", "..%2F..%2Fme", "abc%00def", "%E2%80%AE"]) {
      const r = await transfer(id, buyer.token, { to_email: uniqueEmail() });
      expect(r.status, id).toBe(404);
      expect(r.body.error.code, id).toBe("not_found");
      expect((await t.api("GET", ticketPath(id), { token: buyer.token })).status, id).toBe(404);
    }
  });

  it("returns 404 to the org owner and staff on both holder routes when they are not the holder", async () => {
    const buyer = await register(t);
    const { ticket } = await buyOne(buyer.token);
    for (const token of [setup.owner.token, staff.token]) {
      expect(await t.api("GET", ticketPath(ticket.id), { token })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
      expect(await sendTo(ticket.id, token, uniqueEmail())).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    }
    expect(await row(ticket.id)).toMatchObject({ holder_email: buyer.email, transfer_count: 0, code: ticket.code });
  });

  it("lets the org owner transfer a ticket they hold themselves", async () => {
    const { ticket } = await buyOne(setup.owner.token);
    const to = uniqueEmail();
    expect(await sendTo(ticket.id, setup.owner.token, to)).toMatchObject({ status: 200, body: { ticket: { holder_email: to, transfer_count: 1 } } });
  });

  it("returns 404 to the original buyer trying to transfer again after passing the ticket on", async () => {
    const buyer = await register(t);
    const recipient = await register(t);
    const { ticket } = await buyOne(buyer.token);
    expect((await sendTo(ticket.id, buyer.token, recipient.email)).status).toBe(200);
    const after = await row(ticket.id);
    expect(await sendTo(ticket.id, buyer.token, uniqueEmail())).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    expect(await row(ticket.id)).toEqual(after);
  });

  it("matches the holder case-insensitively: a recipient stored in upper case can transfer onward", async () => {
    const buyer = await register(t);
    const recipient = await register(t);
    const { ticket } = await buyOne(buyer.token);
    expect((await sendTo(ticket.id, buyer.token, recipient.email.toUpperCase())).status).toBe(200);
    expect((await t.api("GET", ticketPath(ticket.id), { token: recipient.token })).status).toBe(200);
    const next = uniqueEmail();
    expect(await sendTo(ticket.id, recipient.token, next)).toMatchObject({ status: 200, body: { ticket: { holder_email: next, transfer_count: 2 } } });
  });

  it("does not let the new holder act on the buyer's order (view, cancel, list)", async () => {
    const buyer = await register(t);
    const recipient = await register(t);
    const { order, ticket } = await buyOne(buyer.token);
    expect((await sendTo(ticket.id, buyer.token, recipient.email)).status).toBe(200);
    expect((await t.api("GET", `/api/orders/${order.id}`, { token: recipient.token })).status).toBe(404);
    expect((await t.api("POST", `/api/orders/${order.id}/cancel`, { token: recipient.token })).status).toBe(404);
    const myOrders = await t.api("GET", "/api/me/orders", { token: recipient.token });
    expect(myOrders.body.items.map((o: { id: string }) => o.id)).not.toContain(order.id);
  });
});

describe("recipient validation", () => {
  it("rejects malformed bodies with 400 validation_error and changes nothing", async () => {
    const buyer = await register(t);
    const { ticket } = await buyOne(buyer.token);
    const bodies: unknown[] = [
      {}, { to_email: null }, { to_email: "" }, { to_email: "   " }, { to_email: "a@" }, { to_email: "@b.com" },
      { to_email: "a b@c.com" }, { to_email: ["x@example.com"] }, { to_email: `${"a".repeat(320)}@example.com` },
      { to_email: "x@example.com", extra: true }, { to_email: "x\u0000@example.com" }, [], "null",
    ];
    for (const body of bodies) {
      const r = await transfer(ticket.id, buyer.token, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.code, JSON.stringify(body)).toBe("validation_error");
    }
    expect(await row(ticket.id)).toMatchObject({ holder_email: buyer.email, code: ticket.code, transfer_count: 0 });
  });

  it("rejects the holder's own email in any case and with surrounding whitespace", async () => {
    const buyer = await register(t);
    const { ticket } = await buyOne(buyer.token);
    for (const to of [buyer.email, buyer.email.toUpperCase(), `  ${buyer.email}  `]) {
      expect(await sendTo(ticket.id, buyer.token, to)).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    }
    expect((await row(ticket.id)).transfer_count).toBe(0);
  });

  it("accepts a recipient without an account, who then sees the ticket and code after registering", async () => {
    const buyer = await register(t);
    const { ticket } = await buyOne(buyer.token);
    const to = uniqueEmail("noacct");
    expect(await sendTo(ticket.id, buyer.token, to)).toMatchObject({ status: 200, body: { ticket: { holder_email: to, transfer_count: 1 } } });
    const reg = await t.api("POST", "/api/auth/register", { body: { email: to.toUpperCase(), password: "correct horse battery", name: "Later" } });
    expect(reg.status).toBe(201);
    const mine = await t.api("GET", "/api/me/tickets", { token: reg.body.token });
    const code = (await row(ticket.id)).code;
    expect(mine.body.items).toContainEqual(expect.objectContaining({ id: ticket.id, code }));
    expect(await checkIn(code)).toMatchObject({ status: 200, body: { ticket: { id: ticket.id, status: "checked_in" } } });
  });
});

describe("state rules", () => {
  it("returns 409 transfer_closed on a draft event", async () => {
    const buyer = await register(t);
    const ev = await createEvent(t, setup.owner.token, setup.orgId);
    const { ticket } = await buyOne(buyer.token, ev.eventId, ev.ticketTypes[0].id);
    await db.query("UPDATE events SET status = 'draft' WHERE id = $1", [ev.eventId]);
    expect(await sendTo(ticket.id, buyer.token, uniqueEmail())).toMatchObject({ status: 409, body: { error: { code: "transfer_closed" } } });
    expect(await row(ticket.id)).toMatchObject({ holder_email: buyer.email, code: ticket.code, transfer_count: 0 });
  });

  it("returns 409 transfer_closed once the event has started, and allows it just before", async () => {
    const buyer = await register(t);
    const ev = await createEvent(t, setup.owner.token, setup.orgId);
    const { ticket } = await buyOne(buyer.token, ev.eventId, ev.ticketTypes[0].id);
    await db.query("UPDATE events SET starts_at = now() + interval '1 minute' WHERE id = $1", [ev.eventId]);
    const first = uniqueEmail();
    expect((await sendTo(ticket.id, buyer.token, first)).status).toBe(200);
    await db.query("UPDATE events SET starts_at = now() - interval '1 second' WHERE id = $1", [ev.eventId]);
    const holder = await t.api("POST", "/api/auth/register", { body: { email: first, password: "correct horse battery", name: "H" } });
    expect(await sendTo(ticket.id, holder.body.token, uniqueEmail())).toMatchObject({ status: 409, body: { error: { code: "transfer_closed" } } });
    expect((await row(ticket.id)).transfer_count).toBe(1);
  });

  it("keeps the 3-transfer cap even when the ticket returns to the buyer", async () => {
    const buyer = await register(t);
    const other = await register(t);
    const { ticket } = await buyOne(buyer.token);
    expect((await sendTo(ticket.id, buyer.token, other.email)).status).toBe(200);
    expect((await sendTo(ticket.id, other.token, buyer.email)).status).toBe(200);
    expect((await sendTo(ticket.id, buyer.token, other.email)).status).toBe(200);
    const before = await row(ticket.id);
    expect(before.transfer_count).toBe(3);
    expect(await sendTo(ticket.id, other.token, buyer.email)).toMatchObject({ status: 409, body: { error: { code: "transfer_limit_reached" } } });
    expect(await row(ticket.id)).toEqual(before);
  });

  it("a failed transfer (409) leaves holder, code and count unchanged", async () => {
    const buyer = await register(t);
    const { order, ticket } = await buyOne(buyer.token);
    expect((await refund(order.id, [ticket.id])).status).toBe(201);
    const before = await row(ticket.id);
    expect(await sendTo(ticket.id, buyer.token, uniqueEmail())).toMatchObject({ status: 409, body: { error: { code: "ticket_void" } } });
    expect(await row(ticket.id)).toEqual(before);
  });

  it("allows transferring a CSV-imported complimentary ticket (no order) and it stays free", async () => {
    const holder = await register(t);
    const form = new FormData();
    form.set("file", new Blob([`email,name,ticket_type\r\n${holder.email},Comp,GA 0\r\n`], { type: "text/csv" }), "a.csv");
    const imported = await fetch(`${t.url}/api/orgs/${setup.orgId}/events/${setup.eventId}/attendees/import`, {
      method: "POST", body: form, headers: { authorization: `Bearer ${setup.owner.token}` },
    });
    expect(imported.status).toBe(200);
    const comp = (await t.api("GET", "/api/me/tickets", { token: holder.token })).body.items[0];
    expect(comp).toMatchObject({ order_id: null, price_cents: 0 });
    const to = uniqueEmail();
    expect(await sendTo(comp.id, holder.token, to)).toMatchObject({
      status: 200, body: { ticket: { id: comp.id, order_id: null, holder_email: to, price_cents: 0, transfer_count: 1 } },
    });
    expect((await checkIn(comp.code)).status).toBe(404);
  });
});

describe("codes after a transfer", () => {
  it("the new code checks in; the old code stays 404; a checked-in ticket can't move", async () => {
    const buyer = await register(t);
    const recipient = await register(t);
    const { ticket } = await buyOne(buyer.token);
    expect((await sendTo(ticket.id, buyer.token, recipient.email)).status).toBe(200);
    const fresh = (await t.api("GET", ticketPath(ticket.id), { token: recipient.token })).body.ticket.code;
    expect(typeof fresh).toBe("string");
    expect(fresh).not.toBe(ticket.code);
    expect(await checkIn(fresh)).toMatchObject({ status: 200, body: { ticket: { id: ticket.id, holder_email: recipient.email, status: "checked_in" } } });
    expect(await checkIn(ticket.code)).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    expect(await checkIn(fresh)).toMatchObject({ status: 409, body: { error: { code: "already_checked_in" } } });
    expect(await sendTo(ticket.id, recipient.token, buyer.email)).toMatchObject({ status: 409, body: { error: { code: "ticket_checked_in" } } });
  });

  it("every transfer in a chain issues a distinct code and all earlier codes are dead", async () => {
    const users = await Promise.all([register(t), register(t), register(t), register(t)]);
    const { ticket } = await buyOne(users[0]!.token);
    const codes = [ticket.code];
    for (let i = 0; i < 3; i++) {
      expect((await sendTo(ticket.id, users[i]!.token, users[i + 1]!.email)).status).toBe(200);
      codes.push((await row(ticket.id)).code);
    }
    expect(new Set(codes).size).toBe(4);
    for (const old of codes.slice(0, 3)) expect((await checkIn(old)).status).toBe(404);
    expect((await checkIn(codes[3]!)).status).toBe(200);
  });

  it("owner and staff see the new code on GET /orders/{id}; attendee list shows the holder without a code (DECISIONS)", async () => {
    const buyer = await register(t);
    const recipient = await register(t);
    const { order, ticket } = await buyOne(buyer.token);
    expect((await sendTo(ticket.id, buyer.token, recipient.email)).status).toBe(200);
    const code = (await row(ticket.id)).code;
    for (const token of [setup.owner.token, staff.token]) {
      const r = await t.api("GET", `/api/orders/${order.id}`, { token });
      expect(r.body.tickets[0]).toMatchObject({ id: ticket.id, holder_email: recipient.email, code });
    }
    const list = await t.api("GET", `/api/orgs/${setup.orgId}/events/${setup.eventId}/attendees?q=${encodeURIComponent(recipient.email)}`, { token: staff.token });
    expect(list.body.items).toMatchObject([{ id: ticket.id, holder_email: recipient.email }]);
    expect(list.body.items[0]).not.toHaveProperty("code");
    expect(JSON.stringify(list.body)).not.toContain(code);
  });

  it("a ticket transferred back to the buyer shows the buyer its newest code again", async () => {
    const buyer = await register(t);
    const other = await register(t);
    const { order, ticket } = await buyOne(buyer.token);
    expect((await sendTo(ticket.id, buyer.token, other.email)).status).toBe(200);
    expect((await sendTo(ticket.id, other.token, buyer.email.toUpperCase())).status).toBe(200);
    const code = (await row(ticket.id)).code;
    expect(code).not.toBe(ticket.code);
    expect((await t.api("GET", `/api/orders/${order.id}`, { token: buyer.token })).body.tickets[0].code).toBe(code);
    expect((await t.api("GET", ticketPath(ticket.id), { token: buyer.token })).body.ticket.code).toBe(code);
    expect((await t.api("GET", ticketPath(ticket.id), { token: other.token })).status).toBe(404);
    const otherTickets = await t.api("GET", "/api/me/tickets", { token: other.token });
    expect(JSON.stringify(otherTickets.body)).not.toContain(code);
  });

  it("only the transferred ticket of a multi-ticket order loses its code for the buyer", async () => {
    const buyer = await register(t);
    const recipient = await register(t);
    const bought = await buyTickets(t, buyer.token, setup.eventId, setup.ticketTypes[0].id, 2);
    const [moved, kept] = bought.tickets;
    expect((await sendTo(moved.id, buyer.token, recipient.email)).status).toBe(200);
    const view = await t.api("GET", `/api/orders/${bought.order.id}`, { token: buyer.token });
    const byId = new Map(view.body.tickets.map((x: any) => [x.id, x]));
    expect(byId.get(moved.id)).not.toHaveProperty("code");
    expect(byId.get(kept.id)).toMatchObject({ code: kept.code, holder_email: buyer.email });
    const mine = await t.api("GET", "/api/me/tickets", { token: buyer.token });
    expect(mine.body.items.map((x: any) => x.id)).toContain(kept.id);
    expect(mine.body.items.map((x: any) => x.id)).not.toContain(moved.id);
  });
});

describe("webhook payload and refunds", () => {
  it("records one code-free ticket.transferred event per hop with the right from/to emails", async () => {
    const users = await Promise.all([register(t), register(t), register(t)]);
    const { ticket } = await buyOne(users[0]!.token);
    expect((await sendTo(ticket.id, users[0]!.token, users[1]!.email.toUpperCase())).status).toBe(200);
    expect((await sendTo(ticket.id, users[1]!.token, users[2]!.email)).status).toBe(200);
    const finalCode = (await row(ticket.id)).code;
    const rows = await transferEvents(ticket.id);
    expect(rows).toHaveLength(2);
    const bodies = rows.map((r) => JSON.parse(r.body));
    expect(bodies[0].data).toMatchObject({ from_email: users[0]!.email, to_email: users[1]!.email.toUpperCase(), ticket: { id: ticket.id, transfer_count: 1 } });
    expect(bodies[1].data).toMatchObject({ from_email: users[1]!.email.toUpperCase(), to_email: users[2]!.email, ticket: { id: ticket.id, transfer_count: 2 } });
    for (const r of rows) {
      expect(r.body).not.toContain(ticket.code);
      expect(r.body).not.toContain(finalCode);
      expect(JSON.parse(r.body).data.ticket).not.toHaveProperty("code");
    }
  });

  it("does not emit a webhook event for a rejected transfer", async () => {
    const buyer = await register(t);
    const { ticket } = await buyOne(buyer.token);
    expect((await sendTo(ticket.id, buyer.token, buyer.email)).status).toBe(400);
    expect((await sendTo(ticket.id, setup.owner.token, uniqueEmail())).status).toBe(404);
    expect(await transferEvents(ticket.id)).toHaveLength(0);
  });

  it("refunding a transferred ticket pays the buyer: order and ledger belong to the buyer, ticket is void for the holder", async () => {
    const buyer = await register(t);
    const recipient = await register(t);
    const { order, ticket } = await buyOne(buyer.token);
    expect((await sendTo(ticket.id, buyer.token, recipient.email)).status).toBe(200);
    const r = await refund(order.id, [ticket.id]);
    expect(r).toMatchObject({ status: 201, body: { refund: { order_id: order.id, ticket_ids: [ticket.id], amount_cents: order.total_cents } } });
    const buyerView = await t.api("GET", `/api/orders/${order.id}`, { token: buyer.token });
    expect(buyerView.body).toMatchObject({ order: { status: "refunded" }, tickets: [{ id: ticket.id, status: "void", holder_email: recipient.email }] });
    expect(buyerView.body.tickets[0]).not.toHaveProperty("code");
    const { rows } = await db.query("SELECT type, amount_cents FROM ledger_entries WHERE order_id = $1 ORDER BY seq", [order.id]);
    expect(rows.map((x) => x.type)).toEqual(["payment", "refund"]);
    expect(Math.abs(Number(rows[1].amount_cents))).toBe(order.total_cents);
    expect(await t.api("GET", ticketPath(ticket.id), { token: recipient.token })).toMatchObject({ status: 200, body: { ticket: { status: "void" } } });
    expect(await checkIn((await row(ticket.id)).code)).toMatchObject({ status: 409, body: { error: { code: "ticket_void" } } });
  });
});

describe("races (20 rounds each)", () => {
  const ROUNDS = 20;
  const buyMany = async (token: string, n: number) => {
    const out: { order: any; ticket: any }[] = [];
    while (out.length < n) {
      const r = await buyTickets(t, token, setup.eventId, setup.ticketTypes[0].id, Math.min(10, n - out.length));
      for (const ticket of r.tickets) out.push({ order: r.order, ticket });
    }
    return out;
  };
  // Even rounds start both at once; odd rounds give `b` a 0-9 ms head start so both winners get exercised.
  const race = <A, B>(i: number, a: () => Promise<A>, b: () => Promise<B>): Promise<[A, B]> => {
    if (i % 2 === 0) return Promise.all([a(), b()]);
    const pb = b();
    return Promise.all([new Promise<A>((resolve) => setTimeout(() => resolve(a()), i % 10)), pb]);
  };

  it("transfer vs check-in with the old code: exactly one wins, state matches the winner", async () => {
    const buyer = await register(t);
    const recipient = await register(t);
    for (const [i, { ticket }] of (await buyMany(buyer.token, ROUNDS)).entries()) {
      const [moved, scanned] = await race(i, () => sendTo(ticket.id, buyer.token, recipient.email), () => checkIn(ticket.code));
      expect(moved.status).toBeLessThan(500);
      expect(scanned.status).toBeLessThan(500);
      const state = await row(ticket.id);
      if (moved.status === 200) {
        expect(scanned).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
        expect(state).toMatchObject({ holder_email: recipient.email, status: "valid", transfer_count: 1 });
        expect(state.code).not.toBe(ticket.code);
      } else {
        expect(moved).toMatchObject({ status: 409, body: { error: { code: "ticket_checked_in" } } });
        expect(scanned.status).toBe(200);
        expect(state).toMatchObject({ holder_email: buyer.email, status: "checked_in", transfer_count: 0, code: ticket.code });
      }
    }
  });

  it("transfer vs refund: refund always 201, transfer is 200 (then refunded) or 409 ticket_void", async () => {
    const buyer = await register(t);
    const recipient = await register(t);
    const tickets = await buyMany(buyer.token, ROUNDS);
    for (const [i, { order, ticket }] of tickets.entries()) {
      const [moved, refunded] = await race(i, () => sendTo(ticket.id, buyer.token, recipient.email), () => refund(order.id, [ticket.id]));
      expect(refunded.status).toBe(201);
      const state = await row(ticket.id);
      expect(state.status).toBe("void");
      if (moved.status === 200) {
        expect(state).toMatchObject({ holder_email: recipient.email, transfer_count: 1 });
      } else {
        expect(moved).toMatchObject({ status: 409, body: { error: { code: "ticket_void" } } });
        expect(state).toMatchObject({ holder_email: buyer.email, transfer_count: 0, code: ticket.code });
      }
    }
    const orderIds = [...new Set(tickets.map((x) => x.order.id))];
    const refunds = await db.query("SELECT count(*)::int AS n FROM ledger_entries WHERE type = 'refund' AND order_id = ANY($1)", [orderIds]);
    expect(refunds.rows[0].n).toBe(ROUNDS);
  });

  it("two transfers of the same ticket: exactly one 200, the other 404, one webhook event", async () => {
    const buyer = await register(t);
    const a = await register(t);
    const b = await register(t);
    for (const { ticket } of await buyMany(buyer.token, ROUNDS)) {
      const results = await Promise.all([sendTo(ticket.id, buyer.token, a.email), sendTo(ticket.id, buyer.token, b.email)]);
      const ok = results.filter((r) => r.status === 200);
      expect(ok).toHaveLength(1);
      expect(results.find((r) => r.status !== 200)).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
      expect(await row(ticket.id)).toMatchObject({ holder_email: ok[0]!.body.ticket.holder_email, transfer_count: 1 });
      expect(await transferEvents(ticket.id)).toHaveLength(1);
    }
  });

  it("five users hammering one ticket never exceed the cap, never 500, and emit exactly 3 events", async () => {
    const users = await Promise.all(Array.from({ length: 5 }, () => register(t)));
    for (const { ticket } of await buyMany(users[0]!.token, 5)) {
      let successes = 0;
      for (let wave = 0; wave < 5; wave++) {
        const calls = users.flatMap((from) => users.filter((to) => to !== from).map((to) => sendTo(ticket.id, from.token, to.email)));
        const results = await Promise.all(calls);
        for (const r of results) expect([200, 404, 409]).toContain(r.status);
        successes += results.filter((r) => r.status === 200).length;
      }
      expect(successes).toBe(3);
      expect((await row(ticket.id)).transfer_count).toBe(3);
      expect(await transferEvents(ticket.id)).toHaveLength(3);
    }
  });
});
