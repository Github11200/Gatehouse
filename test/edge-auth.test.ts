import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { sha256 } from "../src/ids.js";
import { buyTickets, createEvent } from "./fixtures.js";
import { register, startTestApp, uniqueEmail, type TestApp } from "./helpers.js";

// Edge cases for auth (rate limit, expiry, logout, passwords, user shape) and pagination on every list family.

let t: TestApp;
let db: ReturnType<typeof createPool>;
beforeAll(async () => {
  t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: "127.0.0.1" });
  db = createPool(t.config.databaseUrl);
});
afterAll(async () => { await db?.end(); await t?.close(); });

const PW = "correct horse battery";
const login = (email: string, password: string) => t.api("POST", "/api/auth/login", { body: { email, password } });
const signup = (email: string, password: string, name = "Edge") => t.api("POST", "/api/auth/register", { body: { email, password, name } });
const expectError = (r: { status: number; body: any }, status: number, code: string) => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect(r.body.error.code).toBe(code);
  expect(r.body.error.message).toEqual(expect.any(String));
};
const SECRET_KEY = /pass|hash|token|secret|salt/i;
function expectNoSecrets(value: unknown, where: string) {
  if (Array.isArray(value)) return value.forEach((v) => expectNoSecrets(v, where));
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      expect(k, `${where}: key ${k}`).not.toMatch(SECRET_KEY);
      expectNoSecrets(v, where);
    }
  }
}

describe("login rate limit", () => {
  it("allows exactly 10 failures, then 429 rate_limited even for the right password", async () => {
    const { email } = await register(t);
    for (let i = 0; i < 10; i++) expectError(await login(email, "wrong-password"), 401, "unauthenticated");
    expectError(await login(email, PW), 429, "rate_limited");
    expectError(await login(email, "wrong-password"), 429, "rate_limited");
  });

  it("9 failures still let the right password in", async () => {
    const { email } = await register(t);
    for (let i = 0; i < 9; i++) expectError(await login(email, "wrong-password"), 401, "unauthenticated");
    const ok = await login(email, PW);
    expect(ok.status).toBe(200);
    expect(ok.body.token).toEqual(expect.any(String));
  });

  it("counts failures per email case-insensitively", async () => {
    const { email } = await register(t);
    for (let i = 0; i < 10; i++) {
      expectError(await login(i % 2 ? email.toUpperCase() : email, "wrong-password"), 401, "unauthenticated");
    }
    expectError(await login(email.toUpperCase(), PW), 429, "rate_limited");
    expectError(await login(email, PW), 429, "rate_limited");
  });

  it("does not affect other emails while one is limited", async () => {
    const limited = await register(t);
    const other = await register(t);
    for (let i = 0; i < 10; i++) await login(limited.email, "wrong-password");
    expectError(await login(limited.email, PW), 429, "rate_limited");
    expect((await login(other.email, PW)).status).toBe(200);
    expectError(await login(other.email, "wrong-password"), 401, "unauthenticated");
  });

  it("does not revoke tokens already issued to the limited user", async () => {
    const { email, token } = await register(t);
    for (let i = 0; i < 10; i++) await login(email, "wrong-password");
    expectError(await login(email, PW), 429, "rate_limited");
    expect((await t.api("GET", "/api/me", { token })).status).toBe(200);
  });

  it("limits unknown emails the same way and answers identically", async () => {
    const known = await register(t);
    const unknown = uniqueEmail("ghost");
    for (let i = 0; i < 10; i++) {
      const a = await login(known.email, "wrong-password");
      const b = await login(unknown, "wrong-password");
      expect(a.status).toBe(401);
      expect(b.body).toEqual(a.body);
    }
    const a = await login(known.email, "wrong-password");
    const b = await login(unknown, "wrong-password");
    expectError(a, 429, "rate_limited");
    expect(b.status).toBe(429);
    expect(b.body).toEqual(a.body);
  });
});

describe("login failure message", () => {
  it("is identical for wrong password, unknown email and upper-case unknown email", async () => {
    const { email } = await register(t);
    const responses = [
      await login(email, "wrong-password"),
      await login(uniqueEmail("nobody"), "wrong-password"),
      await login(uniqueEmail("nobody").toUpperCase(), PW),
    ];
    for (const r of responses) {
      expectError(r, 401, "unauthenticated");
      expect(r.body).toEqual(responses[0]!.body);
    }
  });

  it("logs in with a differently-cased email", async () => {
    const { email, user } = await register(t);
    const r = await login(email.toUpperCase(), PW);
    expect(r.status).toBe(200);
    expect(r.body.user.id).toBe(user.id);
  });
});

describe("tokens", () => {
  const setExpiry = (token: string, sql: string) =>
    db.query(`UPDATE sessions SET expires_at = ${sql} WHERE token_hash = $1`, [sha256(token)]);

  it("a token just short of 24h works; past expiry it is 401 on every authenticated route", async () => {
    const { token } = await register(t);
    await setExpiry(token, "now() + interval '1 minute'");
    expect((await t.api("GET", "/api/me", { token })).status).toBe(200);
    await setExpiry(token, "now() - interval '1 millisecond'");
    for (const [method, path] of [["GET", "/api/me"], ["GET", "/api/orgs"], ["GET", "/api/me/tickets"], ["POST", "/api/auth/logout"]] as const) {
      expectError(await t.api(method, path, { token }), 401, "unauthenticated");
    }
    expectError(await t.api("POST", "/api/orgs", { token, body: { name: "x", slug: `x-${randomBytes(4).toString("hex")}` } }), 401, "unauthenticated");
  });

  it("login issues a session that expires 24h after login", async () => {
    const { email } = await register(t);
    const r = await login(email, PW);
    const { rows: [row] } = await db.query(
      "SELECT extract(epoch FROM expires_at - now())::float8 AS ttl FROM sessions WHERE token_hash = $1", [sha256(r.body.token)],
    );
    expect(row.ttl).toBeGreaterThan(86_400 - 30);
    expect(row.ttl).toBeLessThanOrEqual(86_400);
  });

  it("logout revokes only that token; another session of the same user keeps working", async () => {
    const { email, token: first } = await register(t);
    const second = (await login(email, PW)).body.token as string;
    expect((await t.api("POST", "/api/auth/logout", { token: first })).status).toBe(204);
    expectError(await t.api("GET", "/api/me", { token: first }), 401, "unauthenticated");
    expect((await t.api("GET", "/api/me", { token: second })).status).toBe(200);
  });

  it("logout twice returns 401 the second time", async () => {
    const { token } = await register(t);
    expect((await t.api("POST", "/api/auth/logout", { token })).status).toBe(204);
    expectError(await t.api("POST", "/api/auth/logout", { token }), 401, "unauthenticated");
  });

  it("logout without a token, with an unknown token or a non-Bearer scheme is 401", async () => {
    expectError(await t.api("POST", "/api/auth/logout"), 401, "unauthenticated");
    expectError(await t.api("POST", "/api/auth/logout", { token: "x".repeat(43) }), 401, "unauthenticated");
    expectError(await t.api("GET", "/api/me", { headers: { authorization: "Basic abc" } }), 401, "unauthenticated");
  });

  it("logging in again after logout issues a new working token", async () => {
    const { email, token } = await register(t);
    await t.api("POST", "/api/auth/logout", { token });
    const again = await login(email, PW);
    expect(again.status).toBe(200);
    expect(again.body.token).not.toBe(token);
    expect((await t.api("GET", "/api/me", { token: again.body.token })).status).toBe(200);
  });
});

describe("passwords and registration", () => {
  it("rejects 9 characters, accepts 10 and logs in with it", async () => {
    const email = uniqueEmail();
    expectError(await signup(email, "a".repeat(9)), 400, "validation_error");
    expect((await signup(email, "a".repeat(10))).status).toBe(201);
    expect((await login(email, "a".repeat(10))).status).toBe(200);
  });

  it("rejects 1025 characters, accepts 1024 and logs in with it", async () => {
    const email = uniqueEmail();
    expectError(await signup(email, "b".repeat(1025)), 400, "validation_error");
    expect((await signup(email, "b".repeat(1024))).status).toBe(201);
    expect((await login(email, "b".repeat(1024))).status).toBe(200);
  });

  it("a 1025-character login password is a 4xx, never a 500", async () => {
    const { email } = await register(t);
    const r = await login(email, "c".repeat(1025));
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
  });

  it("duplicate email with different case either way is 409 email_taken", async () => {
    const lower = uniqueEmail("mixed");
    expect((await signup(lower.toUpperCase(), PW)).status).toBe(201);
    expectError(await signup(lower, PW), 409, "email_taken");
    expectError(await signup(lower.replace("@example.com", "@EXAMPLE.com"), PW), 409, "email_taken");
  });
});

describe("user objects", () => {
  it("never contain password, hash or token fields on any route that returns a user", async () => {
    const owner = await register(t);
    const staff = await register(t);
    const reg = await signup(uniqueEmail(), PW);
    const lg = await login(owner.email, PW);
    const orgId = (await t.api("POST", "/api/orgs", { token: owner.token, body: { name: "Shape", slug: `shape-${randomBytes(4).toString("hex")}` } })).body.org.id;
    const responses: [string, any][] = [
      ["register.user", reg.body.user],
      ["login.user", lg.body.user],
      ["me", (await t.api("GET", "/api/me", { token: owner.token })).body],
      ["add member", (await t.api("POST", `/api/orgs/${orgId}/members`, { token: owner.token, body: { email: staff.email, role: "staff" } })).body],
      ["patch member", (await t.api("PATCH", `/api/orgs/${orgId}/members/${staff.user.id}`, { token: owner.token, body: { role: "owner" } })).body],
      ["members list", (await t.api("GET", `/api/orgs/${orgId}/members`, { token: owner.token })).body],
    ];
    for (const [where, body] of responses) {
      expect(body, where).toBeTruthy();
      expectNoSecrets(body, where);
    }
    for (const u of [reg.body.user, lg.body.user]) expect(Object.keys(u).sort()).toEqual(["created_at", "email", "id", "name"]);
  });
});

describe("pagination", () => {
  // One org with 101 of everything; every list family is checked against it.
  const N = 101;
  let owner: Awaited<ReturnType<typeof register>>;
  let buyer: Awaited<ReturnType<typeof register>>;
  let orgId: string;
  let slug: string;
  let eventIds: string[];
  let orderIds: string[];
  let lists: Record<string, { path: string; token?: string; ids?: string[] }>;

  beforeAll(async () => {
    owner = await register(t, "Owner");
    buyer = await register(t, "Buyer");
    slug = `pg-${randomBytes(5).toString("hex")}`;
    orgId = (await t.api("POST", "/api/orgs", { token: owner.token, body: { name: "Paging", slug } })).body.org.id;
    eventIds = [];
    let typeId = "";
    for (let i = 0; i < N; i++) {
      const { eventId, ticketTypes } = await createEvent(t, owner.token, orgId, [{ price_cents: 100, quantity: 1000, max_per_order: 1000 }]);
      eventIds.push(eventId);
      if (i === 0) typeId = ticketTypes[0].id;
    }
    const main = eventIds[0]!;
    orderIds = [];
    for (let i = 0; i < N; i++) orderIds.push((await buyTickets(t, buyer.token, main, typeId, 1)).order.id);
    await db.query(
      `INSERT INTO users (id, email, email_lower, name, password_hash)
       SELECT 'usr_pg_' || $1 || n, 'pg' || $1 || n || '@example.com', 'pg' || $1 || n || '@example.com', 'Fixture', 'unused'
       FROM generate_series(1, $2::int) n`, [slug, N],
    );
    await db.query(
      `INSERT INTO memberships (org_id, user_id, role) SELECT $1, 'usr_pg_' || $2 || n, 'staff' FROM generate_series(1, $3::int) n`,
      [orgId, slug, N],
    );
    const hook = await t.api("POST", `/api/orgs/${orgId}/webhooks`, { token: owner.token, body: { url: "http://127.0.0.1:9/hook", events: ["order.paid"] } });
    expect(hook.status, JSON.stringify(hook.body)).toBe(201);
    const ev = `/api/orgs/${orgId}/events/${main}`;
    lists = {
      "my orgs": { path: "/api/orgs", token: owner.token },
      members: { path: `/api/orgs/${orgId}/members`, token: owner.token },
      "org events": { path: `/api/orgs/${orgId}/events`, token: owner.token, ids: eventIds },
      "public events": { path: `/api/events?org=${slug}`, ids: eventIds },
      attendees: { path: `${ev}/attendees`, token: owner.token },
      "org orders": { path: `/api/orgs/${orgId}/orders`, token: owner.token, ids: orderIds },
      "my orders": { path: "/api/me/orders", token: buyer.token, ids: orderIds },
      "my tickets": { path: "/api/me/tickets", token: buyer.token },
      ledger: { path: `/api/orgs/${orgId}/ledger`, token: owner.token },
      webhooks: { path: `/api/orgs/${orgId}/webhooks`, token: owner.token },
      deliveries: { path: `/api/orgs/${orgId}/webhooks/${hook.body.webhook.id}/deliveries`, token: owner.token },
      teams: { path: `/api/orgs/${orgId}/teams`, token: owner.token },
      "promo codes": { path: `${ev}/promo-codes`, token: owner.token },
    };
  }, 300_000);

  const q = (path: string, query: string) => `${path}${path.includes("?") ? "&" : "?"}${query}`;
  const cur = (c: string) => `cursor=${encodeURIComponent(c)}`;
  const big = ["members", "org events", "public events", "attendees", "org orders", "my orders", "my tickets", "ledger"];

  it("limit 0, -1, abc, 1.5, empty, +5 and 1e2 are 400 validation_error on every list", async () => {
    for (const [name, { path, token }] of Object.entries(lists)) {
      for (const limit of ["0", "-1", "abc", "1.5", "", "%2B5", "1e2"]) {
        const r = await t.api("GET", q(path, `limit=${limit}`), { token });
        expect(r.status, `${name} limit=${limit}`).toBe(400);
        expect(r.body.error.code, `${name} limit=${limit}`).toBe("validation_error");
      }
    }
  });

  it("defaults to 50 items with a next_cursor", async () => {
    for (const name of big) {
      const { path, token } = lists[name]!;
      const r = await t.api("GET", path, { token });
      expect(r.status, name).toBe(200);
      expect(r.body.items, name).toHaveLength(50);
      expect(r.body.next_cursor, name).toEqual(expect.any(String));
    }
  });

  it("limit 101 and a huge limit return 100 items; the rest follows with next_cursor null", async () => {
    for (const name of big) {
      const { path, token } = lists[name]!;
      for (const limit of ["101", "99999999999999999999"]) {
        const r = await t.api("GET", q(path, `limit=${limit}`), { token });
        expect(r.status, `${name} limit=${limit}`).toBe(200);
        expect(r.body.items, `${name} limit=${limit}`).toHaveLength(100);
        const rest = await t.api("GET", q(path, `limit=${limit}&${cur(r.body.next_cursor)}`), { token });
        expect(rest.status, name).toBe(200);
        expect(rest.body.items.length, name).toBeGreaterThanOrEqual(1);
        expect(rest.body.next_cursor, name).toBeNull();
      }
    }
  });

  it("next_cursor is null when the last page is exactly full", async () => {
    for (const name of big) {
      const { path, token } = lists[name]!;
      const first = await t.api("GET", q(path, "limit=100"), { token });
      const rest = await t.api("GET", q(path, `limit=100&${cur(first.body.next_cursor)}`), { token });
      const remaining = rest.body.items.length;
      const tail = await t.api("GET", q(path, `limit=${remaining}&${cur(first.body.next_cursor)}`), { token });
      expect(tail.body.items, name).toHaveLength(remaining);
      expect(tail.body.next_cursor, name).toBeNull();
    }
  });

  it("walks every item oldest first with no gaps or duplicates", async () => {
    for (const [name, { path, token, ids }] of Object.entries(lists)) {
      if (!ids) continue;
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const r: any = await t.api("GET", q(path, `limit=7${cursor ? `&${cur(cursor)}` : ""}`), { token });
        expect(r.status, name).toBe(200);
        seen.push(...r.body.items.map((x: any) => x.id));
        cursor = r.body.next_cursor;
      } while (cursor);
      expect(seen, name).toEqual(ids);
    }
  });

  it("created_at is non-decreasing on every big list that exposes it", async () => {
    const checked: string[] = [];
    for (const name of big) {
      if (name === "members") continue; // items are {user, role}; the user's created_at is not the list order
      const { path, token } = lists[name]!;
      const r = await t.api("GET", q(path, "limit=100"), { token });
      const times = r.body.items.map((x: any) => Date.parse(x.created_at));
      if (times.some((v: number) => !Number.isFinite(v))) continue; // no created_at on this item shape
      expect(times, name).toEqual([...times].sort((a, b) => a - b));
      checked.push(name);
    }
    expect(checked, "lists with created_at").toEqual(expect.arrayContaining(["org events", "public events", "org orders", "my orders"]));
  });

  it("forged and tampered cursors are 400 validation_error on every list", async () => {
    const forged = [randomBytes(30).toString("base64url"), "AAAA", "x".repeat(500), "\u0000", "MTIz", "-1"];
    for (const [name, { path, token }] of Object.entries(lists)) {
      for (const c of forged) {
        const r = await t.api("GET", q(path, cur(c)), { token });
        expect(r.status, `${name} cursor=${JSON.stringify(c)}`).toBe(400);
        expect(r.body.error.code, `${name} cursor=${JSON.stringify(c)}`).toBe("validation_error");
      }
    }
    for (const name of big) {
      const { path, token } = lists[name]!;
      const cursor: string = (await t.api("GET", q(path, "limit=1"), { token })).body.next_cursor;
      const mid = Math.floor(cursor.length / 2);
      for (const c of [cursor.slice(0, mid) + (cursor[mid] === "A" ? "B" : "A") + cursor.slice(mid + 1), cursor.slice(0, -1), cursor + "A"]) {
        const r = await t.api("GET", q(path, cur(c)), { token });
        expect(r.status, `${name} tampered`).toBe(400);
        expect(r.body.error.code, `${name} tampered`).toBe("validation_error");
      }
    }
  });

  it("a cursor from another list family is 400 on every list", async () => {
    const fromOrders: string = (await t.api("GET", q(lists["org orders"]!.path, "limit=1"), { token: owner.token })).body.next_cursor;
    const fromEvents: string = (await t.api("GET", q(lists["org events"]!.path, "limit=1"), { token: owner.token })).body.next_cursor;
    for (const [name, { path, token }] of Object.entries(lists)) {
      const r = await t.api("GET", q(path, cur(name === "org orders" ? fromEvents : fromOrders)), { token });
      expect(r.status, name).toBe(400);
      expect(r.body.error.code, name).toBe("validation_error");
    }
  });

  it("a cursor from the same route but another org, event, user or org filter is 400", async () => {
    const other = await register(t);
    const otherOrg = (await t.api("POST", "/api/orgs", { token: owner.token, body: { name: "Other", slug: `pg-o-${randomBytes(4).toString("hex")}` } })).body.org.id;
    const e1 = await createEvent(t, owner.token, otherOrg, [{ price_cents: 0, quantity: 10 }]);
    await createEvent(t, owner.token, otherOrg, [{ price_cents: 0, quantity: 10 }]);
    await buyTickets(t, other.token, e1.eventId, e1.ticketTypes[0].id, 1);
    await buyTickets(t, other.token, e1.eventId, e1.ticketTypes[0].id, 1);
    const next = async (path: string, token?: string): Promise<string> => (await t.api("GET", q(path, "limit=1"), { token })).body.next_cursor;
    const cases: [string, string, string | undefined][] = [
      [await next(lists["org events"]!.path, owner.token), `/api/orgs/${otherOrg}/events`, owner.token],
      [await next(lists.attendees!.path, owner.token), `/api/orgs/${otherOrg}/events/${e1.eventId}/attendees`, owner.token],
      [await next("/api/me/tickets", buyer.token), "/api/me/tickets", other.token],
      [await next("/api/me/orders", buyer.token), "/api/me/orders", other.token],
      [await next(lists["org orders"]!.path, owner.token), `/api/orgs/${otherOrg}/orders`, owner.token],
      [await next("/api/events", undefined), `/api/events?org=${slug}`, undefined],
    ];
    for (const [cursor, path, token] of cases) {
      const r = await t.api("GET", q(path, cur(cursor)), { token });
      expect(r.status, path).toBe(400);
      expect(r.body.error.code, path).toBe("validation_error");
    }
  });

  it("ledger summary is the same on every page", async () => {
    const { path, token } = lists.ledger!;
    const first = await t.api("GET", q(path, "limit=1"), { token });
    const second = await t.api("GET", q(path, `limit=1&${cur(first.body.next_cursor)}`), { token });
    expect(first.body.summary).toBeTruthy();
    expect(second.body.summary).toEqual(first.body.summary);
  });
});
