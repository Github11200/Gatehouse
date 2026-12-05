import { afterAll, beforeAll, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { parseCsv } from "../src/domain/csv.js";
import { addMember, createEvent, createOrg, order, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
let fixture: Awaited<ReturnType<typeof setupEvent>>;
let staff: Awaited<ReturnType<typeof addMember>>;
const header = "email,name,ticket_type\r\n";
const attendees = (eventId = fixture.eventId, orgId = fixture.orgId) => `/api/orgs/${orgId}/events/${eventId}/attendees`;

beforeAll(async () => {
  t = await startTestApp();
  fixture = await setupEvent(t, [{ name: "GA" }]);
  staff = await addMember(t, fixture.owner.token, fixture.orgId, "staff");
});
afterAll(async () => { await t?.close(); });

async function upload(csv: string | Uint8Array<ArrayBuffer>, path = attendees(), token = staff.token) {
  const form = new FormData();
  form.set("file", new Blob([csv], { type: "text/csv" }), "attendees.csv");
  const res = await fetch(`${t.url}${path}/import`, { method: "POST", body: form, headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
}

it("imports complimentary tickets and reports invalid rows using data row numbers", async () => {
  const csv = "\uFEFF" + header + 'ada@example.com,"Ada, Lovelace",GA\r\nnope,Bruno,GA\r\nx@example.com,X,Missing\r\n' +
    'y@example.com,"  ",GA\r\nz@example.com,Z\r\nnul@example.com,Bad\0Name,GA\r\nléa@example.com,Léa,GA\r\nlea@example.com,Léa,GA';
  expect(await upload(csv)).toMatchObject({ status: 200, body: {
    imported: 2, errors: [2, 3, 4, 5, 6, 7].map((row) => ({ row, reason: expect.any(String) })),
  } });
  const list = await t.api("GET", attendees(), { token: staff.token });
  expect(list).toMatchObject({ status: 200, body: { items: [
    { holder_email: "ada@example.com", holder_name: "Ada, Lovelace", price_cents: 0, order_id: null, status: "valid" },
    { holder_email: "lea@example.com", holder_name: "Léa", price_cents: 0, order_id: null, status: "valid" },
  ], next_cursor: null } });
  expect(list.body.items.every((ticket: object) => !("code" in ticket))).toBe(true);
});

it("paginates literal case-insensitive name and email matches for staff", async () => {
  const { eventId } = await createEvent(t, fixture.owner.token, fixture.orgId, [{ name: "GA" }]);
  const path = attendees(eventId);
  expect((await upload(header + "first@example.com,Ada%_B,GA\r\nsecond@example.com,ADA%_C,GA\r\nthird@example.com,AdaXYZ,GA", path)).status).toBe(200);
  const first = await t.api("GET", `${path}?q=aDa%25_&limit=1`, { token: staff.token });
  expect(first).toMatchObject({ status: 200, body: { items: [{ holder_email: "first@example.com" }], next_cursor: expect.any(String) } });
  const next = await t.api("GET", `${path}?q=aDa%25_&limit=1&cursor=${first.body.next_cursor}`, { token: staff.token });
  expect(next).toMatchObject({ status: 200, body: { items: [{ holder_email: "second@example.com" }], next_cursor: null } });
  expect(await t.api("GET", `${path}?q=THIRD%40EXAMPLE`, { token: staff.token })).toMatchObject({ status: 200, body: { items: [{ holder_name: "AdaXYZ" }] } });
  for (const query of ["?cursor=bad", "?q=one&q=two", "?q=%00"]) {
    expect(await t.api("GET", path + query, { token: staff.token })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  }
});

it("rejects an entire import if any type lacks inventory and serializes competing imports", async () => {
  const { eventId } = await createEvent(t, fixture.owner.token, fixture.orgId, [{ name: "GA", quantity: 2 }, { name: "VIP", quantity: 1 }]);
  const path = attendees(eventId);
  const csv = header + "a@example.com,A,GA\r\nb@example.com,B,VIP\r\nc@example.com,C,VIP";
  expect(await upload(csv, path)).toMatchObject({ status: 409, body: { error: { code: "sold_out" } } });
  expect(await t.api("GET", path, { token: staff.token })).toMatchObject({ status: 200, body: { items: [] } });
  const responses = await Promise.all(["b", "c"].map((name) => upload(header + `${name}@example.com,${name},VIP`, path)));
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(responses.find((r) => r.status === 409)?.body).toMatchObject({ error: { code: "sold_out" } });
});

it("shares inventory with a simultaneous purchase", async () => {
  const { eventId, ticketTypes } = await createEvent(t, fixture.owner.token, fixture.orgId, [{ name: "GA", quantity: 1 }]);
  const buyer = await register(t);
  const [imported, purchased] = await Promise.all([
    upload(header + "a@example.com,A,GA", attendees(eventId)),
    order(t, buyer.token, eventId, [{ ticket_type_id: ticketTypes[0].id, quantity: 1 }]),
  ]);
  const statuses = [imported.status, purchased.status];
  expect([[200, 409], [409, 201]]).toContainEqual(statuses);
  expect((imported.status === 409 ? imported : purchased).body).toMatchObject({ error: { code: "sold_out" } });
});

it("rejects bad CSV and enforces upload byte and data-row limits", async () => {
  for (const csv of ["name,email,ticket_type\r\n", Uint8Array.of(255)]) {
    expect(await upload(csv)).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  }
  expect(await upload(header + 'x@example.com,"Unclosed quote,GA')).toMatchObject({
    status: 200, body: { imported: 0, errors: [{ row: 1, reason: expect.any(String) }] },
  });
  const atLimit = header + "x".repeat(1_048_576 - header.length);
  expect(await upload(atLimit)).toMatchObject({ status: 200, body: { imported: 0, errors: [{ row: 1 }] } });
  for (const csv of [atLimit + "x", header + "x\r\n".repeat(1001)]) {
    expect(await upload(csv)).toMatchObject({ status: 413, body: { error: { code: "payload_too_large" } } });
  }
});

it("exports 10,000 tickets in every status, escapes spreadsheet formulas and omits codes", async () => {
  const { eventId, ticketTypes } = await createEvent(t, fixture.owner.token, fixture.orgId, [{ name: "GA", quantity: 10_000 }]);
  const otherEvent = await createEvent(t, fixture.owner.token, fixture.orgId, [{ name: "GA" }]);
  expect((await upload(header + "other@example.com,Other,GA", attendees(otherEvent.eventId))).status).toBe(200);
  const db = createPool(t.config.databaseUrl);
  try {
    await db.query(
      `INSERT INTO tickets (id, event_id, ticket_type_id, holder_email, holder_name, code, status, price_cents, checked_in_at)
       SELECT 'export-' || n, $1, $2, 'buyer@example.com', '=1+1', 'secret-code-' || n,
          CASE n WHEN 1 THEN 'checked_in' WHEN 2 THEN 'void' ELSE 'valid' END, 0,
          CASE WHEN n = 1 THEN '2030-06-01T22:00:00Z'::timestamptz END
       FROM generate_series(1, 10000) n`, [eventId, ticketTypes[0].id],
    );
  } finally {
    await db.end();
  }
  const result = await t.api("GET", attendees(eventId) + ".csv", { token: staff.token });
  expect(result.status).toBe(200);
  expect(result.headers.get("content-type")).toMatch(/^text\/csv/);
  expect(result.body).not.toContain("secret-code");
  const rows = parseCsv(result.body);
  expect(rows).toHaveLength(10_001);
  expect(rows.slice(0, 4)).toEqual([
    ["ticket_id", "email", "name", "ticket_type", "seat", "status", "checked_in_at"],
    ["export-1", "buyer@example.com", "'=1+1", "GA", "", "checked_in", "2030-06-01T22:00:00.000Z"],
    ["export-2", "buyer@example.com", "'=1+1", "GA", "", "void", ""],
    ["export-3", "buyer@example.com", "'=1+1", "GA", "", "valid", ""],
  ]);
  expect(rows.at(-1)?.[0]).toBe("export-10000");
});

it("returns 401 or tenant-safe 404 before parsing list queries or uploads", async () => {
  const outsider = await register(t);
  const otherOrg = await createOrg(t, outsider.token);
  expect(await t.api("GET", attendees() + "?limit=bad")).toMatchObject({ status: 401, body: { error: { code: "unauthenticated" } } });
  for (const path of [attendees(), attendees(fixture.eventId, otherOrg)]) {
    for (const suffix of ["?limit=bad", ".csv"]) {
      expect(await t.api("GET", path + suffix, { token: outsider.token })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    }
    expect(await upload("invalid csv", path, outsider.token)).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
  }
});

it("rejects imports into a cancelled event after validating the upload", async () => {
  const { eventId } = await createEvent(t, fixture.owner.token, fixture.orgId, [{ name: "GA" }]);
  const path = attendees(eventId);
  expect((await t.api("POST", `/api/orgs/${fixture.orgId}/events/${eventId}/cancel`, { token: fixture.owner.token })).status).toBe(200);
  expect(await upload("invalid csv", path)).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  expect(await upload(header + "a@example.com,A,GA", path)).toMatchObject({ status: 409, body: { error: { code: "event_cancelled" } } });
});
