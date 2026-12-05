import { afterAll, beforeAll, expect, it } from "vitest";
import { toCsv } from "../../src/domain/csv.js";
import { setupEvent } from "../fixtures.js";
import { startTestApp, type TestApp } from "../helpers.js";

let t: TestApp;
let fixture: Awaited<ReturnType<typeof setupEvent>>;

beforeAll(async () => {
  t = await startTestApp();
  fixture = await setupEvent(t, [{ name: "GA" }]);
});
afterAll(async () => { await t?.close(); });

it("protects formulas after leading whitespace including full-width prefixes", () => {
  expect(toCsv([[" =1", "\t+2", "\r-3", "\n@x", " ＝1", " ＋2", " －3", " ＠x"]]))
    .toBe("' =1,'\t+2,\"'\r-3\",\"'\n@x\",' ＝1,' ＋2,' －3,' ＠x");
});

it("imports valid rows around a malformed CSV row and reports that row", async () => {
  const form = new FormData();
  form.set("file", new Blob([
    "email,name,ticket_type\r\n" +
    "first@example.com,First,GA\r\n" +
    'mal"formed@example.com,Broken,GA\r\n' +
    "last@example.com,Last,GA",
  ], { type: "text/csv" }), "attendees.csv");
  const response = await fetch(
    `${t.url}/api/orgs/${fixture.orgId}/events/${fixture.eventId}/attendees/import`,
    { method: "POST", headers: { authorization: `Bearer ${fixture.owner.token}` }, body: form },
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    imported: 2,
    errors: [{ row: 2, reason: expect.any(String) }],
  });
});
