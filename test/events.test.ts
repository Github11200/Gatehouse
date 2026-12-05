import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type Db } from "../src/db/pool.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
let db: Db;
let token: string;
let staffToken: string;
const org = "/api/orgs/org_events/events";
const otherOrg = "/api/orgs/org_other/events";
const eventInput = {
  title: "Gatehouse Live",
  description: "Live music",
  timezone: "America/Toronto",
  starts_at_local: "2027-03-14T10:00",
  ends_at_local: "2027-03-14T12:00",
};
const ticketInput = { name: "General admission", price_cents: 2500, quantity: 5 };

beforeAll(async () => {
  t = await startTestApp();
  db = createPool(t.config.databaseUrl);
  const [owner, staff] = await Promise.all([register(t), register(t)]);
  token = owner.token;
  staffToken = staff.token;
  await db.query("INSERT INTO orgs (id, name, slug) VALUES ('org_events', 'Events', 'events-team'), ('org_other', 'Other', 'other-team')");
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ('org_events', $1, 'owner'), ('org_events', $2, 'staff'), ('org_other', $1, 'owner')", [owner.user.id, staff.user.id]);
});
afterAll(async () => {
  await db?.end();
  await t?.close();
});

async function createEvent(path = org): Promise<string> {
  const r = await t.api("POST", path, { token, body: eventInput });
  expect(r.status).toBe(201);
  return r.body.event.id;
}

function expectError(r: Awaited<ReturnType<TestApp["api"]>>, status: number, code: string): void {
  expect(r).toMatchObject({ status, body: { error: { code } } });
}

describe("events and ticket types", () => {
  it("lets staff create a draft, add a ticket type and publish it once", async () => {
    const created = await t.api("POST", org, { token: staffToken, body: eventInput });
    expect(created).toMatchObject({ status: 201, body: { event: {
      ...eventInput, status: "draft", starts_at: "2027-03-14T14:00:00.000Z", ends_at: "2027-03-14T16:00:00.000Z",
    } } });
    const id = created.body.event.id;
    const path = `${org}/${id}`;
    expectError(await t.api("GET", `/api/events/${id}`), 404, "not_found");
    expectError(await t.api("POST", `${path}/publish`, { token: staffToken }), 409, "no_ticket_types");
    const type = await t.api("POST", `${path}/ticket-types`, { token: staffToken, body: ticketInput });
    expect(type).toMatchObject({ status: 201, body: { ticket_type: {
      ...ticketInput, max_per_order: 10, remaining: 5, sales_start: null, sales_end: null,
    } } });
    const published = await t.api("POST", `${path}/publish`, { token: staffToken });
    expect(published).toMatchObject({ status: 200, body: { event: { id, status: "published" } } });
    const again = await t.api("POST", `${path}/publish`, { token: staffToken });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(published.body);
    expect(await t.api("GET", `/api/events/${id}`)).toMatchObject({ status: 200, body: {
      event: published.body.event, ticket_types: [type.body.ticket_type],
    } });
  });

  it("merges event edits, recomputes UTC for a timezone change, and handles DST", async () => {
    const id = await createEvent();
    const path = `${org}/${id}`;
    const edit = await t.api("PATCH", path, { token: staffToken, body: { timezone: "America/Vancouver" } });
    expect(edit).toMatchObject({ status: 200, body: { event: {
      ...eventInput, timezone: "America/Vancouver", starts_at: "2027-03-14T17:00:00.000Z", ends_at: "2027-03-14T19:00:00.000Z",
    } } });
    expectError(await t.api("PATCH", path, { token, body: { ends_at_local: "2027-03-14T09:00" } }), 400, "validation_error");
    expectError(await t.api("PATCH", path, { token, body: { timezone: "Not/AZone" } }), 400, "validation_error");
    expectError(await t.api("PATCH", path, { token, body: { timezone: "America/Toronto", starts_at_local: "2027-03-14T02:30" } }), 400, "invalid_local_time");
    expectError(await t.api("POST", org, { token, body: { ...eventInput, title: "bad\0title" } }), 400, "validation_error");
    const fold = await t.api("PATCH", path, { token, body: {
      timezone: "America/Toronto", starts_at_local: "2027-11-07T01:30", ends_at_local: "2027-11-07T02:30",
    } });
    expect(fold).toMatchObject({ status: 200, body: { event: {
      starts_at_local: "2027-11-07T01:30", starts_at: "2027-11-07T05:30:00.000Z", ends_at: "2027-11-07T07:30:00.000Z",
    } } });
    expect(await t.api("GET", path, { token: staffToken })).toMatchObject({ status: 200, body: {
      event: fold.body.event, ticket_types: [],
    } });
  });

  it("paginates oldest first and scopes public results to published events and the requested slug", async () => {
    const first = await createEvent(otherOrg);
    const draft = await createEvent(otherOrg);
    const second = await createEvent(otherOrg);
    for (const id of [first, second]) {
      const path = `${otherOrg}/${id}`;
      expect((await t.api("POST", `${path}/ticket-types`, { token, body: ticketInput })).status).toBe(201);
      expect((await t.api("POST", `${path}/publish`, { token })).status).toBe(200);
    }
    const page = await t.api("GET", "/api/events?org=other-team&limit=1");
    expect(page).toMatchObject({ status: 200, body: { items: [{ id: first }], next_cursor: expect.any(String) } });
    const next = await t.api("GET", `/api/events?org=other-team&limit=1&cursor=${page.body.next_cursor}`);
    expect(next).toMatchObject({ status: 200, body: { items: [{ id: second }], next_cursor: null } });
    const all = await t.api("GET", otherOrg, { token });
    expect(all.status).toBe(200);
    expect(all.body.items.map((event: { id: string }) => event.id)).toEqual([first, draft, second]);
    expect(await t.api("GET", "/api/events?org=unknown-team")).toMatchObject({ status: 200, body: { items: [], next_cursor: null } });
    expectError(await t.api("GET", "/api/events?cursor=forged"), 400, "validation_error");
  });

  it("checks auth and nested ownership before validating either valid JSON or malformed syntax", async () => {
    const id = await createEvent(otherOrg);
    const path = `${otherOrg}/${id}`;
    expectError(await t.api("PATCH", path, { body: "{oops" }), 401, "unauthenticated");
    expectError(await t.api("PATCH", path, { token: staffToken, body: "{oops" }), 404, "not_found");
    expectError(await t.api("PATCH", path, { token, body: "{oops" }), 400, "validation_error");
    expectError(await t.api("PATCH", `${org}/${id}`, { token, body: { title: 42 } }), 404, "not_found");
    const otherType = await t.api("POST", `${path}/ticket-types`, { token, body: ticketInput });
    expect(otherType.status).toBe(201);
    const localId = await createEvent();
    const misplaced = `${org}/${localId}/ticket-types/${otherType.body.ticket_type.id}`;
    expectError(await t.api("PATCH", misplaced, { token: staffToken, body: { quantity: 0 } }), 404, "not_found");
    expectError(await t.api("GET", `${otherOrg}?limit=0`, { token: staffToken }), 404, "not_found");
  });

  it("checks cancelled state after input validation and keeps cancelled events private", async () => {
    const id = await createEvent();
    const path = `${org}/${id}`;
    const type = await t.api("POST", `${path}/ticket-types`, { token, body: ticketInput });
    expect(type.status).toBe(201);
    const typePath = `${path}/ticket-types/${type.body.ticket_type.id}`;
    await db.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [id]);
    expectError(await t.api("GET", `/api/events/${id}`), 404, "not_found");
    const list = await t.api("GET", org, { token: staffToken });
    expect(list.status).toBe(200);
    expect(list.body.items).toContainEqual(expect.objectContaining({ id, status: "cancelled" }));
    expectError(await t.api("PATCH", path, { token, body: { ends_at_local: "2027-03-14T09:00" } }), 400, "validation_error");
    expectError(await t.api("PATCH", path, { token, body: { title: "New title" } }), 409, "event_cancelled");
    expectError(await t.api("POST", `${path}/publish`, { token }), 409, "event_cancelled");
    expectError(await t.api("POST", `${path}/ticket-types`, { token, body: ticketInput }), 409, "event_cancelled");
    expectError(await t.api("PATCH", typePath, { token, body: { quantity: 0 } }), 400, "validation_error");
    expectError(await t.api("PATCH", typePath, { token, body: { quantity: 4 } }), 409, "event_cancelled");
  });

  it("serves concurrent public lists and inventory details with 100 events and 10,000 tickets", async () => {
    await db.query("INSERT INTO orgs (id, name, slug) VALUES ('org_volume', 'Volume', 'volume-team')");
    await db.query(`
      INSERT INTO events (id, org_id, title, timezone, starts_at_local, ends_at_local, starts_at, ends_at, status)
      SELECT 'volume-event-' || n, 'org_volume', 'Volume event', 'UTC', '2027-03-14T10:00', '2027-03-14T12:00',
             '2027-03-14T10:00Z', '2027-03-14T12:00Z', 'published'
      FROM generate_series(1, 100) n;
      INSERT INTO ticket_types (id, event_id, name, price_cents, quantity, max_per_order)
      SELECT 'volume-type-' || n, 'volume-event-' || n, 'General', 0, 120, 10 FROM generate_series(1, 100) n;
      INSERT INTO tickets (id, event_id, ticket_type_id, holder_email, code, status, price_cents)
      SELECT 'volume-ticket-' || e || '-' || t, 'volume-event-' || e, 'volume-type-' || e, 'buyer@example.com',
             'volume-code-' || e || '-' || t, 'valid', 0
      FROM generate_series(1, 100) e CROSS JOIN generate_series(1, 100) t;
    `);
    await Promise.all(Array.from({ length: 50 }, async (_, i) => {
      if (i % 2 === 0) {
        const r = await t.api("GET", "/api/events?org=volume-team");
        expect(r.status).toBe(200);
        expect(r.body.items).toHaveLength(50);
        expect(r.body.next_cursor).toEqual(expect.any(String));
      } else {
        const r = await t.api("GET", `/api/events/volume-event-${i}`);
        expect(r).toMatchObject({ status: 200, body: { ticket_types: [{ remaining: 20 }] } });
      }
    }));
  });

  it("validates merged sales windows and won't lower capacity below sold and live holds", async () => {
    const { user } = await register(t);
    const id = await createEvent();
    const path = `${org}/${id}/ticket-types`;
    const invalidTypes = [
      { price_cents: 0.5 }, { price_cents: 100_000_001 }, { quantity: 1_000_001 }, { max_per_order: 1001 },
      { sales_start: "2027-01-01T10:00" }, { sales_start: "2027-02-30T10:00Z" },
      { sales_start: "2027-03-01T10:00Z", sales_end: "2027-03-01T09:00Z" },
    ];
    for (const body of invalidTypes) {
      expectError(await t.api("POST", path, { token, body: { ...ticketInput, ...body } }), 400, "validation_error");
    }
    const type = await t.api("POST", path, { token, body: { ...ticketInput, sales_end: "2027-03-01T10:00:00Z" } });
    expect(type.status).toBe(201);
    const ttId = type.body.ticket_type.id;
    expectError(await t.api("PATCH", `${path}/${ttId}`, { token, body: { sales_start: "2027-03-01T10:00:00Z" } }), 400, "validation_error");
    await db.query(
      `INSERT INTO tickets (id, event_id, ticket_type_id, holder_email, code, status, price_cents)
       VALUES ('sold', $1, $2, 'buyer@example.com', 'sold-code', 'checked_in', 2500),
              ('voided', $1, $2, 'buyer@example.com', 'void-code', 'void', 2500)`, [id, ttId],
    );
    await db.query(
      `INSERT INTO orders (id, user_id, event_id, org_id, status, total_cents, expires_at)
       VALUES ('live-hold', $1, $2, 'org_events', 'pending', 5000, now() + interval '1 hour'),
              ('past-hold', $1, $2, 'org_events', 'pending', 5000, now() - interval '1 hour')`, [user.id, id],
    );
    await db.query("INSERT INTO order_items VALUES ('live-hold', $1, 2, 2500), ('past-hold', $1, 2, 2500)", [ttId]);
    expect(await t.api("GET", `${org}/${id}`, { token })).toMatchObject({ status: 200, body: {
      ticket_types: [{ id: ttId, remaining: 2 }],
    } });
    expectError(await t.api("PATCH", `${path}/${ttId}`, { token, body: { quantity: 2 } }), 409, "quantity_below_sold");
    const updated = await t.api("PATCH", `${path}/${ttId}`, { token: staffToken, body: {
      quantity: 3, sales_start: "2027-03-01T03:00:00-05:00",
    } });
    expect(updated).toMatchObject({ status: 200, body: { ticket_type: {
      id: ttId, quantity: 3, price_cents: 2500, remaining: 0,
      sales_start: "2027-03-01T08:00:00.000Z", sales_end: "2027-03-01T10:00:00.000Z",
    } } });
  });
});
