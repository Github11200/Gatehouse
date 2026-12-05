import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type Db } from "../src/db/pool.js";
import { order, pay, setupEvent } from "./fixtures.js";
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

const users = (n: number) => Promise.all(Array.from({ length: n }, () => register(t)));
const remaining = async (eventId: string) => (await t.api("GET", `/api/events/${eventId}`)).body.ticket_types[0].remaining;
const statuses = (rs: { status: number }[]) => rs.map((r) => r.status).sort();

describe("orders under concurrency", () => {
  it("15 buyers of 1 against quantity 10: exactly 10 succeed", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 10 }]);
    const buyers = await users(15);
    const rs = await Promise.all(buyers.map((b) => order(t, b.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }])));
    expect(statuses(rs)).toEqual([...Array(10).fill(201), ...Array(5).fill(409)]);
    expect(rs.filter((r) => r.status === 409).every((r) => r.body.error.code === "sold_out")).toBe(true);
    expect(await remaining(eventId)).toBe(0);
  });

  it("50 buyers of 2 against quantity 25: never oversells", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 25 }]);
    const buyers = await users(50);
    const rs = await Promise.all(buyers.map((b) => order(t, b.token, eventId, [{ ticket_type_id: tt.id, quantity: 2 }])));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(12);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(38);
    expect(await remaining(eventId)).toBe(1);
  });

  it("the same Idempotency-Key fired 10 times creates one order", async () => {
    const { eventId, ticketTypes: [tt] } = await setupEvent(t);
    const [buyer] = await users(1);
    const rs = await Promise.all(Array.from({ length: 10 }, () => order(t, buyer!.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }], "same-key")));
    expect(statuses(rs)).toEqual(Array(10).fill(201));
    expect(new Set(rs.map((r) => r.body.order.id)).size).toBe(1);
    expect((await db.query("SELECT 1 FROM orders WHERE user_id = $1", [buyer!.user.id])).rowCount).toBe(1);
  });

  it("pay fired 10 times charges once and issues tickets once", async () => {
    const { eventId, orgId, ticketTypes: [tt] } = await setupEvent(t, [{ price_cents: 1000 }]);
    const [buyer] = await users(1);
    const id = (await order(t, buyer!.token, eventId, [{ ticket_type_id: tt.id, quantity: 3 }])).body.order.id;
    const rs = await Promise.all(Array.from({ length: 10 }, () => pay(t, buyer!.token, id)));
    expect(statuses(rs)).toEqual([200, ...Array(9).fill(409)]);
    const ledger = await db.query("SELECT amount_cents FROM ledger_entries WHERE org_id = $1 AND type = 'payment'", [orgId]);
    expect(ledger.rows).toEqual([{ amount_cents: 3000 }]);
    expect((await db.query("SELECT 1 FROM tickets WHERE order_id = $1", [id])).rowCount).toBe(3);
  });
});
