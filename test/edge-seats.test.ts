import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { createOrg, pay } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

// Addendum B §3 reserved seats: edge cases not covered by test/seats.test.ts.
// The sweeper is slowed down so expiry tests prove holds are freed by expires_at alone.
let t: TestApp;
let db: ReturnType<typeof createPool>;
beforeAll(async () => {
  t = await startTestApp({ SWEEP_INTERVAL_MS: "600000" });
  db = createPool(t.config.databaseUrl);
});
afterAll(async () => { await db?.end(); await t?.close(); });

type Body = Record<string, unknown>;

async function draftEvent(tax = 0) {
  const owner = await register(t);
  const orgId = await createOrg(t, owner.token);
  const ev = await t.api("POST", `/api/orgs/${orgId}/events`, { token: owner.token, body: {
    title: "Seats", timezone: "UTC", starts_at_local: "2030-01-01T10:00", ends_at_local: "2030-01-01T12:00", tax_rate_bps: tax,
  } });
  const eventId: string = ev.body.event.id;
  const path = `/api/orgs/${orgId}/events/${eventId}/ticket-types`;
  const createType = (body: Body) => t.api("POST", path, { token: owner.token, body: { name: "Reserved", price_cents: 1000, ...body } });
  const publish = () => t.api("POST", `/api/orgs/${orgId}/events/${eventId}/publish`, { token: owner.token });
  return { owner, orgId, eventId, path, createType, publish };
}

async function seatedEvent(seats: string[], extra: Body = {}, tax = 0) {
  const e = await draftEvent(tax);
  const type = await e.createType({ seats, ...extra });
  expect(type.status).toBe(201);
  expect((await e.publish()).status).toBe(200);
  return { ...e, ttId: type.body.ticket_type.id as string };
}

const buy = (eventId: string, token: string, items: Body[], key: string = randomUUID()) =>
  t.api("POST", `/api/events/${eventId}/orders`, { token, headers: { "idempotency-key": key }, body: { items } });
const seatLine = (ttId: string, seats: string[]) => ({ ticket_type_id: ttId, seats });
const seatMap = (eventId: string, ttId: string, query = "") => t.api("GET", `/api/events/${eventId}/ticket-types/${ttId}/seats${query}`);
const statuses = async (eventId: string, ttId: string) =>
  Object.fromEntries((await seatMap(eventId, ttId)).body.items.map((s: { label: string; status: string }) => [s.label, s.status]));
const publicType = async (eventId: string, ttId: string) =>
  (await t.api("GET", `/api/events/${eventId}`)).body.ticket_types.find((tt: { id: string }) => tt.id === ttId);
const labels = (n: number, prefix = "S") => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

describe("seated ticket type creation", () => {
  it("rejects an empty seats list with 400 validation_error", async () => {
    const e = await draftEvent();
    expect(await e.createType({ seats: [] })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  });

  it("accepts a single seat: seated true, quantity 1, remaining 1", async () => {
    const e = await draftEvent();
    expect(await e.createType({ seats: ["A1"] })).toMatchObject({
      status: 201, body: { ticket_type: { seated: true, quantity: 1, remaining: 1 } },
    });
  });

  it("accepts exactly 5000 seats and rejects 5001", async () => {
    const e = await draftEvent();
    expect(await e.createType({ seats: labels(5000) })).toMatchObject({
      status: 201, body: { ticket_type: { seated: true, quantity: 5000, remaining: 5000 } },
    });
    expect(await e.createType({ name: "Too many", seats: labels(5001) })).toMatchObject({
      status: 400, body: { error: { code: "validation_error" } },
    });
  });

  it("accepts labels of length 1 and 10 and rejects length 0 and 11", async () => {
    const e = await draftEvent();
    expect((await e.createType({ seats: ["A", "ABCDEFGH-1"] })).status).toBe(201);
    for (const seats of [[""], ["ABCDEFGHI-1"]]) {
      expect(await e.createType({ name: "Bad", seats })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    }
  });

  it("rejects labels with characters other than letters, digits and hyphens", async () => {
    const e = await draftEvent();
    for (const label of ["A 1", " A1", "A1 ", "A.1", "A/1", "Ä1", "A1\u0000", "<b>", "A\n1", "١٢"]) {
      expect(await e.createType({ name: "Bad", seats: [label] }), label).toMatchObject({
        status: 400, body: { error: { code: "validation_error" } },
      });
    }
  });

  it("rejects exact and case-insensitive duplicate labels", async () => {
    const e = await draftEvent();
    for (const seats of [["A1", "A1"], ["bal-3", "B1", "BAL-3"]]) {
      expect(await e.createType({ name: "Dup", seats })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    }
  });

  it("rejects non-array and non-string seats", async () => {
    const e = await draftEvent();
    for (const seats of ["A1", [1], [null], { 0: "A1" }, null]) {
      expect(await e.createType({ name: "Bad", seats }), JSON.stringify(seats)).toMatchObject({
        status: 400, body: { error: { code: "validation_error" } },
      });
    }
  });

  it("rejects both seats and quantity even when they agree, and neither", async () => {
    const e = await draftEvent();
    expect((await e.createType({ seats: ["A1"], quantity: 1 })).status).toBe(400);
    expect((await e.createType({ seats: ["A1"], quantity: 0 })).status).toBe(400);
    expect((await e.createType({})).status).toBe(400);
  });

  it("reports seated: false for unseated types", async () => {
    const e = await draftEvent();
    expect(await e.createType({ name: "GA", quantity: 5 })).toMatchObject({
      status: 201, body: { ticket_type: { seated: false, quantity: 5, remaining: 5 } },
    });
  });

  it("rejects PATCH with seats or quantity on a seated type but allows other fields", async () => {
    const { owner, path, ttId, eventId } = await seatedEvent(["A1", "A2"]);
    const patch = (body: Body) => t.api("PATCH", `${path}/${ttId}`, { token: owner.token, body });
    expect(await patch({ seats: ["A1", "A2"] })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    expect(await patch({ quantity: 2 })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    expect(await patch({ seats: null })).toMatchObject({ status: 400 });
    expect(await patch({ name: "Renamed", max_per_order: 1 })).toMatchObject({
      status: 200, body: { ticket_type: { name: "Renamed", seated: true, quantity: 2, max_per_order: 1 } },
    });
    expect(Object.keys(await statuses(eventId, ttId))).toEqual(["A1", "A2"]);
  });

  it("keeps remaining equal to the number of available seats through hold, payment and cancel", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2", "A3"]);
    const buyer = await register(t);
    expect(await publicType(eventId, ttId)).toMatchObject({ seated: true, quantity: 3, remaining: 3 });
    const held = await buy(eventId, buyer.token, [seatLine(ttId, ["A1", "A2"])]);
    expect(held.status).toBe(201);
    expect(await publicType(eventId, ttId)).toMatchObject({ quantity: 3, remaining: 1 });
    const other = await buy(eventId, buyer.token, [seatLine(ttId, ["A3"])]);
    expect((await pay(t, buyer.token, other.body.order.id)).status).toBe(200);
    expect(await publicType(eventId, ttId)).toMatchObject({ remaining: 0 });
    expect((await t.api("POST", `/api/orders/${held.body.order.id}/cancel`, { token: buyer.token })).status).toBe(200);
    expect(await publicType(eventId, ttId)).toMatchObject({ remaining: 2 });
  });
});

describe("seated order lines", () => {
  it("returns validation_error for quantity on a seated type and seats on an unseated one", async () => {
    const { eventId, ttId, createType } = await seatedEvent(["A1"]);
    const ga = (await createType({ name: "GA", quantity: 5 })).body.ticket_type.id;
    const buyer = await register(t);
    for (const item of [{ ticket_type_id: ttId, quantity: 1 }, { ticket_type_id: ga, seats: ["A1"] }]) {
      expect(await buy(eventId, buyer.token, [item])).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    }
  });

  it("returns validation_error for an unknown label and holds nothing", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2"]);
    const buyer = await register(t);
    expect(await buy(eventId, buyer.token, [seatLine(ttId, ["A1", "Z9"])])).toMatchObject({
      status: 400, body: { error: { code: "validation_error" } },
    });
    expect(await statuses(eventId, ttId)).toEqual({ A1: "available", A2: "available" });
  });

  it("returns validation_error for a seat label of another ticket type", async () => {
    const { eventId, ttId, createType } = await seatedEvent(["A1"]);
    const other = (await createType({ name: "Balcony", seats: ["B1"] })).body.ticket_type.id;
    const buyer = await register(t);
    expect(await buy(eventId, buyer.token, [seatLine(ttId, ["B1"])])).toMatchObject({
      status: 400, body: { error: { code: "validation_error" } },
    });
    expect(await statuses(eventId, other)).toEqual({ B1: "available" });
  });

  it("returns validation_error for the same seat twice in one line (any case)", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2"]);
    const buyer = await register(t);
    for (const seats of [["A1", "A1"], ["A1", "a1"]]) {
      expect(await buy(eventId, buyer.token, [seatLine(ttId, seats)])).toMatchObject({
        status: 400, body: { error: { code: "validation_error" } },
      });
    }
  });

  it("returns validation_error for the same seat split across two lines", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2"]);
    const buyer = await register(t);
    expect(await buy(eventId, buyer.token, [seatLine(ttId, ["A1"]), seatLine(ttId, ["a1"])])).toMatchObject({
      status: 400, body: { error: { code: "validation_error" } },
    });
    expect(await statuses(eventId, ttId)).toEqual({ A1: "available", A2: "available" });
  });

  it("returns validation_error for an empty seats list and for non-string seats", async () => {
    const { eventId, ttId } = await seatedEvent(["A1"]);
    const buyer = await register(t);
    for (const seats of [[], [1], "A1", [null]]) {
      expect(await buy(eventId, buyer.token, [{ ticket_type_id: ttId, seats }]), JSON.stringify(seats)).toMatchObject({
        status: 400, body: { error: { code: "validation_error" } },
      });
    }
  });

  it("matches labels ignoring case and issues tickets with the label as created", async () => {
    const { eventId, ttId } = await seatedEvent(["Bal-3", "a1"]);
    const buyer = await register(t);
    const held = await buy(eventId, buyer.token, [seatLine(ttId, ["BAL-3", "A1"])]);
    expect(held).toMatchObject({ status: 201, body: { order: { status: "pending", total_cents: 2000 } } });
    const paid = await pay(t, buyer.token, held.body.order.id);
    expect(paid.status).toBe(200);
    expect(paid.body.tickets.map((x: { seat: string }) => x.seat).sort()).toEqual(["Bal-3", "a1"]);
    const mine = (await t.api("GET", "/api/me/tickets", { token: buyer.token })).body.items;
    expect(mine.map((x: { seat: string }) => x.seat).sort()).toEqual(["Bal-3", "a1"]);
  });

  it("on 409 seat_unavailable holds none of the other requested seats", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2", "A3"]);
    const [a, b] = [await register(t), await register(t)];
    expect((await buy(eventId, a.token, [seatLine(ttId, ["A2"])])).status).toBe(201);
    expect(await buy(eventId, b.token, [seatLine(ttId, ["A1", "A2", "A3"])])).toMatchObject({
      status: 409, body: { error: { code: "seat_unavailable" } },
    });
    expect(await statuses(eventId, ttId)).toEqual({ A1: "available", A2: "held", A3: "available" });
    expect(await publicType(eventId, ttId)).toMatchObject({ remaining: 2 });
    expect((await t.api("GET", "/api/me/orders", { token: b.token })).body.items).toEqual([]);
    expect((await buy(eventId, b.token, [seatLine(ttId, ["A1", "A3"])])).status).toBe(201);
  });

  it("returns 409 seat_unavailable for a sold seat", async () => {
    const { eventId, ttId } = await seatedEvent(["A1"]);
    const [a, b] = [await register(t), await register(t)];
    const held = await buy(eventId, a.token, [seatLine(ttId, ["A1"])]);
    expect((await pay(t, a.token, held.body.order.id)).status).toBe(200);
    expect(await buy(eventId, b.token, [seatLine(ttId, ["a1"])])).toMatchObject({
      status: 409, body: { error: { code: "seat_unavailable" } },
    });
  });

  it("counts seats against max_per_order, including seats split across lines", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2", "A3"], { max_per_order: 2 });
    const buyer = await register(t);
    expect(await buy(eventId, buyer.token, [seatLine(ttId, ["A1", "A2", "A3"])])).toMatchObject({
      status: 400, body: { error: { code: "max_per_order_exceeded" } },
    });
    expect(await buy(eventId, buyer.token, [seatLine(ttId, ["A1"]), seatLine(ttId, ["A2"]), seatLine(ttId, ["A3"])])).toMatchObject({
      status: 400, body: { error: { code: "max_per_order_exceeded" } },
    });
    expect(await statuses(eventId, ttId)).toEqual({ A1: "available", A2: "available", A3: "available" });
    expect((await buy(eventId, buyer.token, [seatLine(ttId, ["A1"]), seatLine(ttId, ["A2"])])).status).toBe(201);
  });

  it("mixes seated and unseated lines: seated tickets carry the label, unseated ones seat null", async () => {
    const { eventId, ttId, createType } = await seatedEvent(["A1"]);
    const ga = (await createType({ name: "GA", quantity: 5, price_cents: 500 })).body.ticket_type.id;
    const buyer = await register(t);
    const held = await buy(eventId, buyer.token, [seatLine(ttId, ["a1"]), { ticket_type_id: ga, quantity: 2 }]);
    expect(held).toMatchObject({ status: 201, body: { order: { total_cents: 2000 } } });
    const tickets = (await pay(t, buyer.token, held.body.order.id)).body.tickets;
    expect(tickets.map((x: { seat: string | null }) => x.seat).sort()).toEqual(["A1", null, null]);
  });
});

describe("seat map", () => {
  it("is public for published events and 404 for draft events", async () => {
    const e = await draftEvent();
    const ttId = (await e.createType({ seats: ["A1"] })).body.ticket_type.id;
    expect(await seatMap(e.eventId, ttId)).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    expect(await t.api("GET", `/api/events/${e.eventId}/ticket-types/${ttId}/seats`, { token: e.owner.token })).toMatchObject({ status: 404 });
    await e.publish();
    expect(await seatMap(e.eventId, ttId)).toMatchObject({ status: 200, body: { items: [{ label: "A1", status: "available" }], next_cursor: null } });
  });

  it("returns 404 for a ticket type of another event and for an unknown ticket type", async () => {
    const a = await seatedEvent(["A1"]);
    const b = await seatedEvent(["B1"]);
    expect(await seatMap(a.eventId, b.ttId)).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    expect(await seatMap(a.eventId, "tt_doesnotexist")).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
  });

  it("lists seats in creation order, not alphabetical order", async () => {
    const { eventId, ttId } = await seatedEvent(["Z9", "a1", "M-5", "B2"]);
    expect((await seatMap(eventId, ttId)).body.items.map((s: { label: string }) => s.label)).toEqual(["Z9", "a1", "M-5", "B2"]);
  });

  it("paginates: default 50, limit capped at 100, cursor walks every seat once", async () => {
    const all = labels(150);
    const { eventId, ttId } = await seatedEvent(all);
    expect((await seatMap(eventId, ttId)).body.items).toHaveLength(50);
    const first = await seatMap(eventId, ttId, "?limit=101");
    expect(first.body.items).toHaveLength(100);
    const second = await seatMap(eventId, ttId, `?limit=100&cursor=${encodeURIComponent(first.body.next_cursor)}`);
    expect(second.body).toMatchObject({ next_cursor: null });
    expect([...first.body.items, ...second.body.items].map((s: { label: string }) => s.label)).toEqual(all);
  });

  it("rejects invalid limit and forged cursor with 400", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2"]);
    for (const q of ["?limit=0", "?limit=-1", "?limit=abc", "?cursor=forged", "?cursor=%00"]) {
      expect(await seatMap(eventId, ttId, q), q).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    }
  });

  it("rejects a cursor from another seat map", async () => {
    const a = await seatedEvent(["A1", "A2"]);
    const b = await seatedEvent(["B1", "B2"]);
    const cursor = (await seatMap(a.eventId, a.ttId, "?limit=1")).body.next_cursor;
    expect(await seatMap(b.eventId, b.ttId, `?cursor=${encodeURIComponent(cursor)}`)).toMatchObject({ status: 400 });
  });

  it("frees a cancelled hold back to available when nobody waits", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2"]);
    const buyer = await register(t);
    const held = await buy(eventId, buyer.token, [seatLine(ttId, ["A1", "A2"])]);
    expect(await statuses(eventId, ttId)).toEqual({ A1: "held", A2: "held" });
    expect((await t.api("POST", `/api/orders/${held.body.order.id}/cancel`, { token: buyer.token })).status).toBe(200);
    expect(await statuses(eventId, ttId)).toEqual({ A1: "available", A2: "available" });
  });

  it("shows an expired hold as available before the sweeper runs, and lets someone else buy it", async () => {
    const { eventId, ttId } = await seatedEvent(["A1"]);
    const [a, b] = [await register(t), await register(t)];
    const held = await buy(eventId, a.token, [seatLine(ttId, ["A1"])]);
    await db.query("UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1", [held.body.order.id]);
    expect(await statuses(eventId, ttId)).toEqual({ A1: "available" });
    expect(await publicType(eventId, ttId)).toMatchObject({ remaining: 1 });
    const taken = await buy(eventId, b.token, [seatLine(ttId, ["A1"])]);
    expect(taken.status).toBe(201);
    expect(await statuses(eventId, ttId)).toEqual({ A1: "held" });
  });

  it("never sells a seat twice when the expired original order is paid after the seat was re-held", async () => {
    const { eventId, ttId } = await seatedEvent(["A1"]);
    const [a, b] = [await register(t), await register(t)];
    const stale = await buy(eventId, a.token, [seatLine(ttId, ["A1"])]);
    await db.query("UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1", [stale.body.order.id]);
    const fresh = await buy(eventId, b.token, [seatLine(ttId, ["A1"])]);
    expect(fresh.status).toBe(201);
    const latePay = await pay(t, a.token, stale.body.order.id);
    expect(latePay.status).toBeGreaterThanOrEqual(400);
    expect(latePay.status).toBeLessThan(500);
    expect((await pay(t, b.token, fresh.body.order.id))).toMatchObject({ status: 200, body: { tickets: [{ seat: "A1" }] } });
    const sold = await db.query("SELECT count(*)::int AS n FROM tickets WHERE ticket_type_id = $1 AND status <> 'void'", [ttId]);
    expect(sold.rows[0].n).toBe(1);
  });

  it("frees only the refunded seat of a two-seat order", async () => {
    const { owner, orgId, eventId, ttId } = await seatedEvent(["A1", "A2"]);
    const buyer = await register(t);
    const held = await buy(eventId, buyer.token, [seatLine(ttId, ["A1", "A2"])]);
    const tickets = (await pay(t, buyer.token, held.body.order.id)).body.tickets;
    const a2 = tickets.find((x: { seat: string }) => x.seat === "A2");
    const refund = await t.api("POST", `/api/orgs/${orgId}/orders/${held.body.order.id}/refunds`, {
      token: owner.token, headers: { "idempotency-key": randomUUID() }, body: { ticket_ids: [a2.id] },
    });
    expect(refund.status).toBe(201);
    expect(await statuses(eventId, ttId)).toEqual({ A1: "sold", A2: "available" });
    expect(await publicType(eventId, ttId)).toMatchObject({ remaining: 1 });
  });
});

describe("seats and the waitlist", () => {
  it("gives a refunded seat to the first waiter only, as a pending order for that seat with fee and tax", async () => {
    const { owner, orgId, eventId, ttId } = await seatedEvent(["A1"], { price_cents: 1000, fee_cents: 100 }, 1300);
    const buyer = await register(t);
    const held = await buy(eventId, buyer.token, [seatLine(ttId, ["A1"])]);
    const ticket = (await pay(t, buyer.token, held.body.order.id)).body.tickets[0];
    const [first, second] = [await register(t), await register(t)];
    expect((await t.api("POST", `/api/events/${eventId}/ticket-types/${ttId}/waitlist`, { token: first.token })).status).toBe(201);
    expect((await t.api("POST", `/api/events/${eventId}/ticket-types/${ttId}/waitlist`, { token: second.token })).status).toBe(201);
    const refund = await t.api("POST", `/api/orgs/${orgId}/orders/${held.body.order.id}/refunds`, {
      token: owner.token, headers: { "idempotency-key": randomUUID() }, body: { ticket_ids: [ticket.id] },
    });
    expect(refund.status).toBe(201);
    const promoted = (await t.api("GET", "/api/me/orders", { token: first.token })).body.items;
    expect(promoted).toMatchObject([{ status: "pending", subtotal_cents: 1000, fees_cents: 100, tax_cents: 143, total_cents: 1243 }]);
    expect((await t.api("GET", "/api/me/orders", { token: second.token })).body.items).toEqual([]);
    expect(await statuses(eventId, ttId)).toEqual({ A1: "held" });
    expect((await pay(t, first.token, promoted[0].id))).toMatchObject({ status: 200, body: { tickets: [{ seat: "A1" }] } });
  });

  it("does not let a non-waiter grab a freed seat ahead of the waitlist", async () => {
    const { eventId, ttId } = await seatedEvent(["A1"]);
    const [holder, waiter, sniper] = [await register(t), await register(t), await register(t)];
    const held = await buy(eventId, holder.token, [seatLine(ttId, ["A1"])]);
    expect((await t.api("POST", `/api/events/${eventId}/ticket-types/${ttId}/waitlist`, { token: waiter.token })).status).toBe(201);
    expect((await t.api("POST", `/api/orders/${held.body.order.id}/cancel`, { token: holder.token })).status).toBe(200);
    expect((await buy(eventId, sniper.token, [seatLine(ttId, ["A1"])])).status).toBe(409);
    expect((await t.api("GET", "/api/me/orders", { token: waiter.token })).body.items).toMatchObject([{ status: "pending" }]);
  });
});

describe("seat idempotency", () => {
  it("replays the same order for the same seats in a different order and case", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2", "A3"]);
    const buyer = await register(t);
    const first = await buy(eventId, buyer.token, [seatLine(ttId, ["A1", "A2", "A3"])], "same-key");
    const again = await buy(eventId, buyer.token, [seatLine(ttId, ["a3", "A1", "a2"])], "same-key");
    expect(first.status).toBe(201);
    expect(again).toMatchObject({ status: 201, body: { order: { id: first.body.order.id } } });
    expect((await t.api("GET", "/api/me/orders", { token: buyer.token })).body.items).toHaveLength(1);
  });

  it("returns 409 idempotency_conflict for the same key with different seats and holds nothing new", async () => {
    const { eventId, ttId } = await seatedEvent(["A1", "A2"]);
    const buyer = await register(t);
    expect((await buy(eventId, buyer.token, [seatLine(ttId, ["A1"])], "seat-key")).status).toBe(201);
    expect(await buy(eventId, buyer.token, [seatLine(ttId, ["A2"])], "seat-key")).toMatchObject({
      status: 409, body: { error: { code: "idempotency_conflict" } },
    });
    expect(await statuses(eventId, ttId)).toEqual({ A1: "held", A2: "available" });
  });
});

describe("seat concurrency", () => {
  it("20 parallel orders for overlapping seats: every seat held at most once, only 201 or 409", async () => {
    const seats = labels(6);
    const { eventId, ttId } = await seatedEvent(seats, { max_per_order: 3 });
    const buyers = await Promise.all(Array.from({ length: 20 }, () => register(t)));
    const wanted = buyers.map((_, i) => [seats[i % 6]!, seats[(i + 1) % 6]!, seats[(i + 3) % 6]!]);
    const results = await Promise.all(buyers.map((b, i) => buy(eventId, b.token, [seatLine(ttId, wanted[i]!)])));
    for (const r of results) {
      expect([201, 409]).toContain(r.status);
      if (r.status === 409) expect(r.body.error.code).toBe("seat_unavailable");
    }
    const won = results.flatMap((r, i) => r.status === 201 ? wanted[i]! : []);
    expect(new Set(won).size).toBe(won.length);
    const map = await statuses(eventId, ttId);
    expect(Object.entries(map).filter(([, s]) => s === "held").map(([l]) => l).sort()).toEqual([...won].sort());
    const rows = await db.query("SELECT count(*)::int AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.ticket_type_id = $1 AND o.status = 'pending'", [ttId]);
    expect(rows.rows[0].n).toBe(results.filter((r) => r.status === 201).length);
  });

  it("20 parallel orders for one seat: exactly one 201, then exactly one ticket after paying", async () => {
    const { eventId, ttId } = await seatedEvent(["A1"]);
    const buyers = await Promise.all(Array.from({ length: 20 }, () => register(t)));
    const results = await Promise.all(buyers.map((b, i) => buy(eventId, b.token, [seatLine(ttId, [i % 2 ? "a1" : "A1"])])));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(19);
    const winner = results.findIndex((r) => r.status === 201);
    expect((await pay(t, buyers[winner]!.token, results[winner]!.body.order.id)).status).toBe(200);
    expect(await statuses(eventId, ttId)).toEqual({ A1: "sold" });
  });
});
