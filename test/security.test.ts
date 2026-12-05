import { once } from "node:events";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { Writable } from "node:stream";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { buildApp } from "../src/app.js";
import { LIMITS, loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { sha256 } from "../src/ids.js";
import { buyTickets, CARD_OK, order, setupEvent } from "./fixtures.js";
import { register, startTestApp, uniqueEmail, type TestApp } from "./helpers.js";

let t: TestApp;
let db: ReturnType<typeof createPool>;
beforeAll(async () => {
  t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: "LOCALHOST,127.0.0.1", WEBHOOK_RETRY_BASE_SECONDS: "0.02" });
  db = createPool(t.config.databaseUrl);
});
afterAll(async () => { await t?.close(); await db?.end(); });

it("issues distinct opaque IDs and ticket codes with at least 128 bits of random-byte capacity", async () => {
  const { owner, orgId, eventId, ticketTypes: [type] } = await setupEvent(t);
  const sale = await buyTickets(t, owner.token, eventId, type.id, 10);
  const tickets: { id: string; code: string }[] = sale.tickets;
  expect(tickets).toHaveLength(10);
  const ids = [owner.user.id, orgId, eventId, type.id, sale.order.id, ...tickets.map((ticket) => ticket.id)];
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) {
    expect(id).toMatch(/^[a-z]+_[A-Za-z0-9_-]+$/);
    expect(Buffer.from(id.slice(id.indexOf("_") + 1), "base64url").length).toBeGreaterThanOrEqual(16);
  }
  const codes = tickets.map((ticket) => ticket.code);
  expect(new Set(codes).size).toBe(10);
  for (const code of codes) {
    expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(code, "base64url").length).toBeGreaterThanOrEqual(16);
  }
});

it("stores scrypt hashes, enforces password bounds, expires sessions and resets the login window", async () => {
  const email = uniqueEmail();
  const password = "p".repeat(1024);
  const register = (pw: string) => t.api("POST", "/api/auth/register", { body: { name: "Boundary", email, password: pw } });
  expect((await register("p".repeat(9))).status).toBe(400);
  expect((await register(password + "p")).status).toBe(400);
  const signup = await register(password);
  expect(signup.status).toBe(201);
  const publicUser = { id: expect.any(String), email, name: "Boundary", created_at: expect.any(String) };
  expect(signup.body.user).toEqual(publicUser);
  const { rows: [session] } = await db.query(
    `SELECT u.password_hash, extract(epoch FROM s.expires_at - u.created_at)::float8 AS lifetime
       FROM users u JOIN sessions s ON s.user_id = u.id WHERE s.token_hash = $1`, [sha256(signup.body.token)],
  );
  expect(session.password_hash).toMatch(/^scrypt\$\d+\$[^$]+\$[^$]+$/);
  expect(session.lifetime).toBeGreaterThanOrEqual(86_400);
  expect(session.lifetime).toBeLessThan(86_405);
  await db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [sha256(signup.body.token)]);
  expect((await t.api("GET", "/api/me", { token: signup.body.token })).status).toBe(401);

  const app = await buildApp({ db, config: t.config });
  onTestFinished(() => app.close());
  const login = (pw: string) => app.inject({ method: "POST", url: "/api/auth/login", payload: { email: email.toUpperCase(), password: pw } });
  const failures = await Promise.all(Array.from({ length: 11 }, () => login("not-the-password")));
  expect(failures.map((response) => response.statusCode).sort()).toEqual([...Array<number>(10).fill(401), 429]);
  await db.query(
    "UPDATE login_failures SET failed_at = clock_timestamp() - make_interval(secs => $2) WHERE email_lower = $1",
    [email.toLowerCase(), LIMITS.loginFailureWindowSeconds - 1],
  );
  expect((await login(password)).statusCode).toBe(429);
  await db.query(
    "UPDATE login_failures SET failed_at = clock_timestamp() - make_interval(secs => $2) WHERE email_lower = $1",
    [email.toLowerCase(), LIMITS.loginFailureWindowSeconds + 1],
  );
  const loggedIn = await login(password);
  expect(loggedIn.statusCode).toBe(200);
  expect(loggedIn.json().user).toEqual(publicUser);
  const me = await t.api("GET", "/api/me", { token: loggedIn.json().token });
  expect(me).toMatchObject({ status: 200, body: { user: publicUser } });
  expect(me.body).toEqual({ user: publicUser });
});

it("keeps passwords, tokens, webhook secrets and full cards out of logs and stores only card_last4", async () => {
  const { orgId, owner, eventId, ticketTypes: [type] } = await setupEvent(t);
  const chunks: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(String(chunk)); callback(); } });
  const app = await buildApp({ db, config: t.config }, { logger: true, stream });
  onTestFinished(() => app.close());
  const credentials = { email: uniqueEmail(), password: "sample-password-for-log-test" };
  const signup = await app.inject({ method: "POST", url: "/api/auth/register", payload: { ...credentials, name: "Buyer" } });
  expect(signup.statusCode).toBe(201);
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: credentials });
  expect(login.statusCode).toBe(200);
  const buyerToken = login.json().token;
  const hook = await app.inject({ method: "POST", url: `/api/orgs/${orgId}/webhooks`,
    headers: { authorization: `Bearer ${owner.token}` }, payload: { url: "http://127.0.0.1/receiver", events: ["event.cancelled"] } });
  expect(hook.statusCode).toBe(201);
  const pending = await order(t, buyerToken, eventId, [{ ticket_type_id: type.id, quantity: 1 }]);
  expect(pending.status).toBe(201);
  const { id } = pending.body.order;
  const payment = await app.inject({ method: "POST", url: `/api/orders/${id}/pay`, headers: { authorization: `Bearer ${buyerToken}` },
    payload: { card_number: CARD_OK } });
  expect(payment.statusCode).toBe(200);
  // Mistaken clients can send sensitive query parameters; URLs must not leak them either.
  await app.inject({ method: "GET", url: `/api/health?token=${buyerToken}` });
  const { rows: [saved] } = await db.query("SELECT to_jsonb(o) AS data FROM orders o WHERE id = $1", [id]);
  expect(saved.data.card_last4).toBe("4242");
  expect(JSON.stringify(saved.data)).not.toContain(CARD_OK);
  const logs = chunks.join("");
  expect(logs).toContain("request completed");
  for (const value of [credentials.password, signup.json().token, buyerToken, owner.token, hook.json().secret, CARD_OK]) {
    expect(logs).not.toContain(value);
  }
  expect(() => loadConfig({})).toThrow("DATABASE_URL is required");
});

it("dispatches asynchronously, aborts after five seconds and stops after five attempts for one event", async () => {
  let calls = 0;
  let timeoutMs = 0;
  const server = createServer((req, res) => {
    calls++;
    req.resume();
    if (calls === 1) {
      const start = performance.now();
      res.once("close", () => { timeoutMs = performance.now() - start; });
    } else {
      res.writeHead(503).end();
    }
  });
  const [local] = await lookup("localhost", { all: true, verbatim: true });
  server.listen(0, local!.address);
  onTestFinished(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const { owner, orgId, eventId, ticketTypes: [type] } = await setupEvent(t);
  const token = owner.token;
  const hooks = `/api/orgs/${orgId}/webhooks`;
  const hook = await t.api("POST", hooks, { token, body: { url: `http://LOCALHOST:${port}/`, events: ["order.paid"] } });
  expect(hook.status).toBe(201);
  const sale = await buyTickets(t, token, eventId, type.id);
  expect(sale.order.status).toBe("paid");
  expect(timeoutMs).toBe(0);
  const history = async () => (await t.api("GET", `${hooks}/${hook.body.webhook.id}/deliveries`, { token })).body.items;
  await expect.poll(async () => (await history()).length, { timeout: 10_000 }).toBe(5);
  expect(timeoutMs).toBeGreaterThan(4500);
  expect(timeoutMs).toBeLessThan(6000);
  const attempts = await history();
  expect(attempts.map((entry: { attempt: number }) => entry.attempt)).toEqual([1, 2, 3, 4, 5]);
  expect(attempts.map((entry: { status_code: number | null }) => entry.status_code)).toEqual([null, 503, 503, 503, 503]);
  expect(new Set(attempts.map((entry: { event_id: string }) => entry.event_id)).size).toBe(1);
  const { rows: [outbox] } = await db.query("SELECT done, attempts FROM webhook_outbox WHERE webhook_id = $1", [hook.body.webhook.id]);
  expect(outbox).toEqual({ done: true, attempts: 5 });
  expect(calls).toBe(5);
});

it("rejects malformed bodies on every write route and invalid inputs on routes without bodies", async () => {
  const { owner, orgId, eventId, ticketTypes: [type] } = await setupEvent(t, [{ quantity: 1 }]);
  const token = owner.token;
  const org = `/api/orgs/${orgId}`;
  const event = `${org}/events/${eventId}`;
  const pub = `/api/events/${eventId}`;
  const waitlist = `${pub}/ticket-types/${type.id}/waitlist`;
  const pending = await order(t, token, eventId, [{ ticket_type_id: type.id, quantity: 1 }]);
  expect(pending.status).toBe(201);
  const id = pending.body.order.id;
  const buyerOrder = `/api/orders/${id}`;
  const hooks = `${org}/webhooks`;
  const hook = await t.api("POST", hooks, { token, body: { url: "http://127.0.0.1", events: ["event.cancelled"] } });
  expect(hook.status).toBe(201);
  const endpoint = `${hooks}/${hook.body.webhook.id}`;
  expect((await t.api("POST", waitlist, { token })).status).toBe(201);
  const nonRegistrant = await register(t);
  expect((await t.api("DELETE", waitlist, { token: nonRegistrant.token, body: "{" })).status).toBe(404);
  const routes = [
    ["POST", "/api/auth/register", "name"], ["POST", "/api/auth/login", "email"], ["POST", "/api/auth/logout", "unexpected"],
    ["POST", "/api/orgs", "name"], ["POST", `${org}/members`, "email"],
    ["PATCH", `${org}/members/${owner.user.id}`, "role"], ["DELETE", `${org}/members/${owner.user.id}`, "unexpected"],
    ["POST", `${org}/events`, "title"], ["PATCH", event, "title"], ["POST", `${event}/publish`, "unexpected"],
    ["POST", `${event}/ticket-types`, "name"], ["PATCH", `${event}/ticket-types/${type.id}`, "name"],
    ["PUT", `${event}/cover`, "file"], ["POST", `${event}/attendees/import`, "file"],
    ["POST", `${event}/cancel`, "unexpected"], ["POST", `${event}/check-in`, "code"], ["POST", `${pub}/orders`, "items"],
    ["POST", `${buyerOrder}/pay`, "card_number"], ["POST", `${buyerOrder}/cancel`, "unexpected"],
    ["POST", `${org}/orders/${id}/refunds`, "ticket_ids"], ["POST", waitlist, "unexpected"], ["DELETE", waitlist, "unexpected"],
    ["POST", hooks, "url"], ["DELETE", endpoint, "unexpected"],
  ];
  for (const [method, path, field] of routes) {
    for (const body of ["{", null, { [field]: 42 }, { [field]: "x".repeat(20_000) }]) {
      const response = await t.api(method, path, { token, body, headers: { "idempotency-key": "security-validation" } });
      expect(response.status, `${method} ${path}: ${typeof body === "string" ? "bad JSON" : field}`).toBe(400);
    }
  }
  expect((await t.api("POST", `${buyerOrder}/pay`, { token, body: { card_number: CARD_OK, extra: true } })).status).toBe(400);
  expect((await t.api("POST", `${pub}/orders`, { token, headers: { "idempotency-key": "extra-field" },
    body: { items: [{ ticket_type_id: type.id, quantity: 1, extra: true }] } })).status).toBe(400);
  expect((await t.api("GET", `${event}/attendees?q=${"x".repeat(12_000)}`, { token })).status).toBe(400);
  const validEmail = uniqueEmail();
  expect((await t.api("POST", "/api/auth/register", { body: { email: validEmail, name: "Bad\0name", password: "password-length-ok" } })).status).toBe(400);
  expect((await t.api("POST", "/api/auth/login", { body: { email: "bad\0email", password: "password-length-ok" } })).status).toBe(400);
  for (const path of ["/api/orgs", `${org}/members`, `${org}/events`, "/api/events", `${event}/attendees`,
    `${org}/orders`, "/api/me/orders", "/api/me/tickets", `${org}/ledger`, hooks, `${endpoint}/deliveries`]) {
    expect((await t.api("GET", `${path}?limit=0&limit=2`, { token })).status, path).toBe(400);
  }
  for (const path of ["/api/orgs/%00", `${org}/events/%00`, "/api/events/%00", "/api/events/%00/cover",
    `${org}/events/%00/attendees.csv`, "/api/orders/%00", `${pub}/ticket-types/%00/waitlist/me`, `${hooks}/%00/deliveries`,
    "/api/orgs/%00/webhooks"]) {
    expect((await t.api("GET", path, { token })).status, path).toBe(404);
  }
  for (const path of ["/api/me", "/api/health"]) {
    const response = await fetch(t.url + path, { method: "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
    expect(response.status, path).toBe(200); // No request body or input parameters on these routes.
  }
});
