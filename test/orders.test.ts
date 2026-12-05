import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type Db } from "../src/db/pool.js";
import { addMember, CARD_DECLINED, createOrgWithPublishedEvent, order, pay, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
let db: Db;
beforeAll(async () => {
  t = await startTestApp();
  db = createPool(t.config.databaseUrl);
});
afterAll(async () => {
  await db?.end();
  await t?.close();
});

type Res = Awaited<ReturnType<TestApp["api"]>>;
const expectError = (r: Res, status: number, code: string) => expect(r).toMatchObject({ status, body: { error: { code } } });
const line = (ticket_type_id: string, quantity = 1) => ({ ticket_type_id, quantity });
const remaining = async (app: TestApp, eventId: string, i = 0) => (await app.api("GET", `/api/events/${eventId}`)).body.ticket_types[i].remaining;

describe("creating and paying orders", () => {
  it("creates a pending order, pays it, issues tickets and one ledger entry", async () => {
    const { eventId, orgId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 1500, quantity: 5 }]);
    const buyer = await register(t, "Buyer");
    const created = await order(t, buyer.token, eventId, [line(tt.id, 2)]);
    expect(created).toMatchObject({ status: 201, body: { order: { status: "pending", total_cents: 3000, event_id: eventId }, tickets: [] } });
    expect(created.body.order.expires_at).toMatch(/Z$/);
    expect(await remaining(t, eventId)).toBe(3);

    const paid = await pay(t, buyer.token, created.body.order.id);
    expect(paid).toMatchObject({ status: 200, body: { order: { status: "paid", card_last4: "4242" } } });
    expect(paid.body.tickets).toHaveLength(2);
    expect(paid.body.tickets[0]).toMatchObject({ holder_email: buyer.email, holder_name: "Buyer", price_cents: 1500, status: "valid" });
    expect(paid.body.tickets[0].code).not.toBe(paid.body.tickets[1].code);
    const ledger = await db.query("SELECT type, amount_cents FROM ledger_entries WHERE org_id = $1", [orgId]);
    expect(ledger.rows).toEqual([{ type: "payment", amount_cents: 3000 }]);
    expect(await remaining(t, eventId)).toBe(3);

    expectError(await pay(t, buyer.token, created.body.order.id), 409, "invalid_order_state");
    const mine = await t.api("GET", "/api/me/tickets", { token: buyer.token });
    expect(mine.body.items).toHaveLength(2);
    expect(JSON.stringify((await db.query("SELECT * FROM orders")).rows)).not.toContain("4242424242424242");
  });

  it("marks a free order paid immediately without a ledger entry", async () => {
    const { eventId, orgId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 0 }]);
    const buyer = await register(t);
    const r = await order(t, buyer.token, eventId, [line(tt.id, 3)]);
    expect(r).toMatchObject({ status: 201, body: { order: { status: "paid", total_cents: 0, expires_at: null } } });
    expect(r.body.tickets).toHaveLength(3);
    expect((await db.query("SELECT 1 FROM ledger_entries WHERE org_id = $1", [orgId])).rowCount).toBe(0);
  });

  it("is all-or-nothing across lines when one is sold out", async () => {
    const { eventId, ticketTypes: [a, b] } = await setupEvent(t, [{ quantity: 5 }, { quantity: 1 }]);
    const buyer = await register(t);
    expectError(await order(t, buyer.token, eventId, [line(a.id, 2), line(b.id, 2)]), 409, "sold_out");
    expect(await remaining(t, eventId, 0)).toBe(5);
    expect(await remaining(t, eventId, 1)).toBe(1);
  });

  it("sums lines per type against max_per_order and rejects bad input with 400", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t, [{ max_per_order: 3 }]);
    const other = await setupEvent(t);
    const buyer = await register(t);
    expectError(await order(t, buyer.token, eventId, [line(tt.id, 2), line(tt.id, 2)]), 400, "max_per_order_exceeded");
    expectError(await order(t, buyer.token, eventId, [line(other.ticketTypes[0].id)]), 400, "validation_error");
    expectError(await order(t, buyer.token, eventId, []), 400, "validation_error");
    expectError(await order(t, buyer.token, eventId, [line(tt.id, 0)]), 400, "validation_error");
    expectError(await order(t, buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: "1" } as never]), 400, "validation_error");
    expectError(await order(t, buyer.token, eventId, [line("tt\u0000x")]), 400, "validation_error");
    const noKey = await t.api("POST", `/api/events/${eventId}/orders`, { token: buyer.token, body: { items: [line(tt.id)] } });
    expectError(noKey, 400, "validation_error");
    expectError(await order(t, buyer.token, eventId, [line(tt.id)], "x".repeat(256)), 400, "validation_error");
    expectError(await order(t, buyer.token, eventId, [line(tt.id)], "tab\tkey"), 400, "validation_error");
    const bad = await t.api("POST", `/api/events/${eventId}/orders`, { token: buyer.token, body: "{oops", headers: { "idempotency-key": "k" } });
    expectError(bad, 400, "validation_error");
  });

  it("orders 401 before 404 before 400, and 404s unpublished events", async () => {
    const owner = await register(t);
    const { orgId } = await createOrgWithPublishedEvent(t, owner.token);
    const draft = await t.api("POST", `/api/orgs/${orgId}/events`, { token: owner.token, body: {
      title: "Draft", timezone: "UTC", starts_at_local: "2030-01-01T10:00", ends_at_local: "2030-01-01T11:00",
    } });
    expectError(await t.api("POST", "/api/events/nope/orders", { body: { items: [] } }), 401, "unauthenticated");
    expectError(await order(t, owner.token, "evt_missing", []), 404, "not_found");
    expectError(await order(t, owner.token, draft.body.event.id, []), 404, "not_found");
  });

  it("returns 409 sales_closed outside the sales window", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t, [{ sales_start: "2029-01-01T00:00:00Z" }]);
    const buyer = await register(t);
    expectError(await order(t, buyer.token, eventId, [line(tt.id)]), 409, "sales_closed");
  });
});

describe("idempotency", () => {
  it("replays the same response, treats split and reordered lines as the same body, 409s a different body", async () => {
    const { eventId, ticketTypes: [a, b] } = await setupEvent(t, [{}, {}]);
    const buyer = await register(t);
    const first = await order(t, buyer.token, eventId, [line(a.id, 2), line(b.id, 1)], "key-1");
    expect(first.status).toBe(201);
    const replay = await order(t, buyer.token, eventId, [line(b.id, 1), line(a.id, 1), line(a.id, 1)], "key-1");
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect((await db.query("SELECT 1 FROM orders WHERE user_id = $1", [buyer.user.id])).rowCount).toBe(1);
    expectError(await order(t, buyer.token, eventId, [line(a.id, 3)], "key-1"), 409, "idempotency_conflict");
    const otherUser = await register(t);
    expect((await order(t, otherUser.token, eventId, [line(a.id, 3)], "key-1")).status).toBe(201);
  });

  it("does not burn the key when the request fails", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 1 }]);
    const buyer = await register(t);
    const holder = await register(t);
    const held = await order(t, holder.token, eventId, [line(tt.id)]);
    expectError(await order(t, buyer.token, eventId, [line(tt.id)], "retry-me"), 409, "sold_out");
    await t.api("POST", `/api/orders/${held.body.order.id}/cancel`, { token: holder.token });
    expect((await order(t, buyer.token, eventId, [line(tt.id)], "retry-me")).status).toBe(201);
  });
});

describe("payments, cancellation and visibility", () => {
  it("keeps a declined order pending and rejects invalid cards with 400", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t);
    const buyer = await register(t);
    const id = (await order(t, buyer.token, eventId, [line(tt.id)])).body.order.id;
    expectError(await pay(t, buyer.token, id, CARD_DECLINED), 402, "payment_declined");
    for (const card of ["4111111111111111", 4242424242424242, null, "", "4242424242424242 "]) {
      expectError(await pay(t, buyer.token, id, card), 400, "invalid_card");
    }
    expect((await t.api("GET", `/api/orders/${id}`, { token: buyer.token })).body.order.status).toBe("pending");
    expect((await pay(t, buyer.token, id)).status).toBe(200);
    expectError(await pay(t, buyer.token, id, "bad"), 400, "invalid_card");
    expectError(await pay(t, buyer.token, id, CARD_DECLINED), 409, "invalid_order_state");
  });

  it("404s strangers, 403s org staff paying a buyer's order, and lets staff view it without codes", async () => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const staff = await addMember(t, owner.token, orgId, "staff");
    const buyer = await register(t);
    const stranger = await register(t);
    const id = (await order(t, buyer.token, eventId, [line(tt.id)])).body.order.id;
    expectError(await t.api("GET", `/api/orders/${id}`, { token: stranger.token }), 404, "not_found");
    expectError(await pay(t, stranger.token, id), 404, "not_found");
    expectError(await t.api("POST", `/api/orders/${id}/cancel`, { token: stranger.token }), 404, "not_found");
    expectError(await pay(t, staff.token, id), 403, "forbidden");
    expectError(await t.api("POST", `/api/orders/${id}/cancel`, { token: owner.token }), 403, "forbidden");
    await pay(t, buyer.token, id);
    const seen = await t.api("GET", `/api/orders/${id}`, { token: staff.token });
    expect(seen.status).toBe(200);
    expect(seen.body.tickets[0]).not.toHaveProperty("code");
    const list = await t.api("GET", `/api/orgs/${orgId}/orders`, { token: staff.token });
    expect(list.body.items.map((o: { id: string }) => o.id)).toEqual([id]);
    expect(list.body.items[0].items).toHaveLength(1);
    expectError(await t.api("GET", `/api/orgs/${orgId}/orders`, { token: stranger.token }), 404, "not_found");
    expect((await t.api("GET", "/api/me/orders", { token: stranger.token })).body).toEqual({ items: [], next_cursor: null });
  });

  it("cancels a pending order, releasing inventory, and refuses to cancel twice", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 2 }]);
    const buyer = await register(t);
    const id = (await order(t, buyer.token, eventId, [line(tt.id, 2)])).body.order.id;
    expect(await remaining(t, eventId)).toBe(0);
    const r = await t.api("POST", `/api/orders/${id}/cancel`, { token: buyer.token });
    expect(r).toMatchObject({ status: 200, body: { order: { status: "cancelled" } } });
    expect(await remaining(t, eventId)).toBe(2);
    expectError(await t.api("POST", `/api/orders/${id}/cancel`, { token: buyer.token }), 409, "invalid_order_state");
    expectError(await pay(t, buyer.token, id), 409, "invalid_order_state");
  });

  it("paginates /me/orders oldest first", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t);
    const buyer = await register(t);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await order(t, buyer.token, eventId, [line(tt.id)])).body.order.id);
    const p1 = await t.api("GET", "/api/me/orders?limit=2", { token: buyer.token });
    expect(p1.body.items.map((o: { id: string }) => o.id)).toEqual(ids.slice(0, 2));
    const p2 = await t.api("GET", `/api/me/orders?limit=2&cursor=${p1.body.next_cursor}`, { token: buyer.token });
    expect(p2.body).toMatchObject({ items: [{ id: ids[2] }], next_cursor: null });
    expectError(await t.api("GET", "/api/me/orders?cursor=forged", { token: buyer.token }), 400, "validation_error");
  });
});

describe("expiry", () => {
  let short: TestApp;
  beforeAll(async () => { short = await startTestApp({ ORDER_HOLD_SECONDS: "1" }); });
  afterAll(async () => { await short?.close(); });

  it("releases inventory after the hold and refuses to pay or cancel the expired order", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(short, [{ quantity: 1 }]);
    const buyer = await register(short);
    const id = (await order(short, buyer.token, eventId, [line(tt.id)])).body.order.id;
    const other = await register(short);
    expectError(await order(short, other.token, eventId, [line(tt.id)]), 409, "sold_out");
    await new Promise((r) => setTimeout(r, 1500));
    expect((await short.api("GET", `/api/orders/${id}`, { token: buyer.token })).body.order.status).toBe("expired");
    expectError(await pay(short, buyer.token, id), 409, "invalid_order_state");
    expectError(await short.api("POST", `/api/orders/${id}/cancel`, { token: buyer.token }), 409, "invalid_order_state");
    expect(await remaining(short, eventId)).toBe(1);
    const sweepDb = createPool(short.config.databaseUrl);
    try {
      const r = await sweepDb.query("SELECT status FROM orders WHERE id = $1", [id]);
      expect(r.rows[0].status).toBe("expired");
    } finally {
      await sweepDb.end();
    }
    expect((await order(short, other.token, eventId, [line(tt.id)])).status).toBe(201);
  });
});
