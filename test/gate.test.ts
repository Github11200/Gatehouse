import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { buyTickets, CARD_DECLINED, createOrg, createEvent, order, pay, setupEvent } from "./fixtures.js";
import { register, startTestApp, uniqueEmail, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

it("loads all three operational settings from the environment", () => {
  const compose = readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8");
  expect(compose).toMatch(/ORDER_HOLD_SECONDS: \$\{ORDER_HOLD_SECONDS:-600\}/);
  expect(compose).toMatch(/WEBHOOK_RETRY_BASE_SECONDS: \$\{WEBHOOK_RETRY_BASE_SECONDS:-2\}/);
  expect(compose).toMatch(/WEBHOOK_ALLOWED_HOSTS: \$\{WEBHOOK_ALLOWED_HOSTS:-\}/);

  const defaults = loadConfig({ DATABASE_URL: "postgres://unused" });
  expect(defaults.orderHoldSeconds).toBe(600);
  expect(defaults.webhookRetryBaseSeconds).toBe(2);
  expect(defaults.webhookAllowedHosts).toEqual([]);

  const configured = loadConfig({
    DATABASE_URL: "postgres://unused",
    ORDER_HOLD_SECONDS: "7",
    WEBHOOK_RETRY_BASE_SECONDS: "3",
    WEBHOOK_ALLOWED_HOSTS: "Example.com, 127.0.0.1",
  });
  expect(configured.orderHoldSeconds).toBe(7);
  expect(configured.webhookRetryBaseSeconds).toBe(3);
  expect(configured.webhookAllowedHosts).toEqual(["example.com", "127.0.0.1"]);
});

it("returns JSON error envelopes and JSON content types across representative error statuses", async () => {
  const email = uniqueEmail();
  const signup = await t.api("POST", "/api/auth/register", {
    body: { email, password: "correct horse battery", name: "Gate" },
  });
  const orgId = await createOrg(t, signup.body.token);
  const { eventId, ticketTypes: [type] } = await createEvent(t, signup.body.token, orgId);
  const pending = await order(t, signup.body.token, eventId, [{ ticket_type_id: type.id, quantity: 1 }]);

  const failures = [
    await t.api("GET", "/api/me"),
    await t.api("GET", "/api/events/event_missing"),
    await t.api("POST", "/api/auth/register", { body: "{" }),
    await t.api("POST", "/api/auth/register", {
      body: { email, password: "correct horse battery", name: "Duplicate" },
    }),
    await pay(t, signup.body.token, pending.body.order.id, CARD_DECLINED),
  ];
  expect(failures.map(({ status }) => status)).toEqual([401, 404, 400, 409, 402]);
  for (const response of failures) {
    expect(response.headers.get("content-type")).toMatch(/^application\/json\b/i);
    expect(response.body.error).toEqual({
      code: expect.any(String),
      message: expect.any(String),
    });
  }
});

it("keeps response timestamps in UTC and money values as integer cents", async () => {
  const buyer = await register(t, "Buyer");
  const orgId = await createOrg(t, buyer.token);
  const { eventId, ticketTypes: [type] } = await createEvent(t, buyer.token, orgId, [{ price_cents: 1250 }]);
  const sale = await buyTickets(t, buyer.token, eventId, type.id);
  const responses = [
    await t.api("GET", "/api/me", { token: buyer.token }),
    await t.api("GET", `/api/orgs/${orgId}/events/${eventId}`, { token: buyer.token }),
    await t.api("GET", `/api/orders/${sale.order.id}`, { token: buyer.token }),
    await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: buyer.token }),
  ];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (key.endsWith("_at") && child !== null) expect(child, key).toMatch(/T.*Z$/);
        if (key.endsWith("_cents")) expect(child, key).toEqual(expect.any(Number));
        if (key.endsWith("_cents")) expect(Number.isInteger(child), key).toBe(true);
        visit(child);
      }
    }
  };
  for (const response of responses) {
    expect(response.status).toBe(200);
    visit(response.body);
  }
});

it("rejects arrays and oversized JSON fields without taking the server down", async () => {
  const arrayBody = await t.api("POST", "/api/auth/register", { body: [] });
  expect(arrayBody.status).toBeGreaterThanOrEqual(400);
  expect(arrayBody.status).toBeLessThan(500);

  const hugeField = await t.api("POST", "/api/auth/register", {
    body: { email: uniqueEmail(), password: "correct horse battery", name: "x".repeat(1_048_576) },
  });
  expect(hugeField.status).toBeGreaterThanOrEqual(400);
  expect(hugeField.status).toBeLessThan(500);
  expect(await t.api("GET", "/api/health")).toMatchObject({ status: 200, body: { status: "ok" } });
});

it("rejects a modified opaque event ID as not found", async () => {
  const owner = await register(t);
  const orgId = await createOrg(t, owner.token);
  const { eventId } = await createEvent(t, owner.token, orgId);
  const altered = `${eventId.slice(0, -1)}${eventId.endsWith("A") ? "B" : "A"}`;
  expect((await t.api("GET", `/api/events/${altered}`)).body.error.code).toBe("not_found");
});

it("paginates the public event list oldest-first, defaults to 50 and caps limits at 100", async () => {
  const owner = await register(t);
  const orgId = await createOrg(t, owner.token);
  const db = createPool(t.config.databaseUrl);
  try {
    await db.query(`
      INSERT INTO events (id, org_id, title, timezone, starts_at_local, ends_at_local, starts_at, ends_at, status)
      SELECT 'gate-event-' || n, $1, 'Gate event', 'UTC', '2030-01-01T10:00', '2030-01-01T11:00',
             '2030-01-01T10:00Z', '2030-01-01T11:00Z', 'published'
      FROM generate_series(1, 105) n
    `, [orgId]);
  } finally {
    await db.end();
  }

  const listPath = `/api/orgs/${orgId}/events`;
  const first = await t.api("GET", listPath, { token: owner.token });
  expect(first).toMatchObject({ status: 200, body: { items: expect.any(Array), next_cursor: expect.any(String) } });
  expect(first.body.items).toHaveLength(50);
  expect(first.body.items[0].id).toBe("gate-event-1");

  const capped = await t.api("GET", `${listPath}?limit=500`, { token: owner.token });
  expect(capped.body.items).toHaveLength(100);
  expect(capped.body.items[0].id).toBe("gate-event-1");
  for (const limit of ["0", "-1", "abc"]) {
    expect((await t.api("GET", `${listPath}?limit=${limit}`, { token: owner.token })).body.error.code).toBe("validation_error");
  }
  expect((await t.api("GET", `${listPath}?cursor=forged`, { token: owner.token })).body.error.code).toBe("validation_error");

  const pages = [first.body, await t.api("GET", `${listPath}?cursor=${first.body.next_cursor}`, { token: owner.token }).then((r) => r.body)];
  while (pages.at(-1)?.next_cursor) {
    pages.push((await t.api("GET", `${listPath}?cursor=${pages.at(-1)!.next_cursor}`, { token: owner.token })).body);
  }
  const ids = pages.flatMap((page) => page.items.map((event: { id: string }) => event.id));
  expect(ids).toHaveLength(105);
  expect(new Set(ids).size).toBe(105);
  expect(ids[104]).toBe("gate-event-105");
});

it("contains the required submission and run-note artifacts", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const harness = readFileSync(new URL("../HARNESS.md", import.meta.url), "utf8");
  const decisions = readFileSync(new URL("../DECISIONS.md", import.meta.url), "utf8");
  expect(readme).toMatch(/architecture/i);
  expect(readme).toMatch(/test/i);
  expect(readme).toMatch(/limitations/i);
  expect(harness.length).toBeGreaterThan(0);
  expect(decisions.length).toBeGreaterThan(0);
  expect(readFileSync(new URL("../test/perf/seed.sql", import.meta.url), "utf8").length).toBeGreaterThan(0);
  expect(readFileSync(new URL("../test/perf/load.ts", import.meta.url), "utf8")).toMatch(/p95/i);
});

it("keeps ledger write paths append-only", () => {
  const sourceRoot = new URL("../src/", import.meta.url);
  const scan = (directory: URL): string[] => readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, directory);
      return entry.isDirectory() ? scan(path) : path.pathname.endsWith(".ts") || path.pathname.endsWith(".sql")
        ? [readFileSync(path, "utf8")]
        : [];
    });
  const ledgerWrites = scan(sourceRoot).filter((source) => /(?:UPDATE|DELETE\s+FROM)\s+ledger_entries/i.test(source));
  expect(ledgerWrites).toEqual([]);
});

it("settles concurrent pay/cancel requests at most once around order expiry", async () => {
  const short = await startTestApp({ ORDER_HOLD_SECONDS: "0.05", SWEEP_INTERVAL_MS: "1000" });
  try {
    const { owner, eventId, ticketTypes: [type] } = await setupEvent(short, [{ quantity: 1 }]);
    const pending = await order(short, owner.token, eventId, [{ ticket_type_id: type.id, quantity: 1 }]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const outcomes = await Promise.all([
      pay(short, owner.token, pending.body.order.id),
      short.api("POST", `/api/orders/${pending.body.order.id}/cancel`, { token: owner.token }),
    ]);
    expect(outcomes.every((response) => response.status === 200 || response.status === 409)).toBe(true);
    // The hold may lapse before either request lands; then both are 409 (spec: after expires_at).
    expect(outcomes.filter((response) => response.status === 200).length).toBeLessThanOrEqual(1);
    const final = await short.api("GET", `/api/orders/${pending.body.order.id}`, { token: owner.token });
    expect(["paid", "cancelled", "expired"]).toContain(final.body.order.status);
    if (final.body.order.status === "paid") {
      expect(final.body.tickets).toHaveLength(1);
      expect(final.body.order.card_last4).toBe("4242");
    } else {
      expect(final.body.tickets).toHaveLength(0);
    }
  } finally {
    await short.close();
  }
});

it("promotes each concurrently released unit exactly once without overselling", async () => {
  const { eventId, ticketTypes: [type] } = await setupEvent(t, [{ quantity: 2 }]);
  const buyers = await Promise.all([register(t), register(t)]);
  const waiters = await Promise.all([register(t), register(t), register(t)]);
  const holds = await Promise.all(buyers.map((buyer) =>
    order(t, buyer.token, eventId, [{ ticket_type_id: type.id, quantity: 1 }])));
  const queue = `/api/events/${eventId}/ticket-types/${type.id}/waitlist`;
  for (const waiter of waiters) expect((await t.api("POST", queue, { token: waiter.token })).status).toBe(201);
  const releases = await Promise.all(holds.map((hold, index) =>
    t.api("POST", `/api/orders/${hold.body.order.id}/cancel`, { token: buyers[index]!.token })));
  expect(releases.map((response) => response.status)).toEqual([200, 200]);
  const promoted = await Promise.all(waiters.map(async (waiter) => {
    const result = await t.api("GET", "/api/me/orders", { token: waiter.token });
    return result.body.items.filter((item: { event_id: string; status: string }) =>
      item.event_id === eventId && item.status === "pending").length;
  }));
  expect(promoted).toEqual([1, 1, 0]);
  expect((await t.api("GET", `/api/events/${eventId}`)).body.ticket_types[0].remaining).toBe(0);
  expect(await t.api("GET", `${queue}/me`, { token: waiters[2]!.token })).toMatchObject({ status: 200, body: { position: 1 } });
});
