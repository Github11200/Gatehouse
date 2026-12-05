import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { createPool } from "../src/db/pool.js";
import { emitWebhook } from "../src/webhooks/emit.js";
import { startOutbox } from "../src/workers/outbox.js";
import { buyTickets, createEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
let token: string;
let hooks: string;
let orgId: string;
let eventId: string;
const url = "http://127.0.0.1/receiver";
const events = ["order.paid"];

beforeAll(async () => {
  t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: "127.0.0.1", WEBHOOK_RETRY_BASE_SECONDS: "0.2" });
  ({ token } = await register(t));
  const org = await t.api("POST", "/api/orgs", { token, body: { name: "Webhook Org", slug: "webhook-org" } });
  expect(org.status).toBe(201);
  orgId = org.body.org.id;
  hooks = `/api/orgs/${orgId}/webhooks`;
  ({ eventId } = await createEvent(t, token, orgId, [], false));
});
afterAll(async () => { await t?.close(); });

it("returns the signing secret only at creation and paginates the webhook list", async () => {
  const first = await t.api("POST", hooks, { token, body: { url, events } });
  expect(first.status).toBe(201);
  expect(first.body.secret).toMatch(/^whsec_/);
  expect(first.body.webhook).toEqual({ id: expect.any(String), url, events, created_at: expect.any(String) });
  const second = await t.api("POST", hooks, { token, body: { url, events } });
  expect(second.status).toBe(201);

  const page = await t.api("GET", `${hooks}?limit=1`, { token });
  expect(page).toMatchObject({ status: 200, body: { items: [first.body.webhook], next_cursor: expect.any(String) } });
  const last = await t.api("GET", `${hooks}?limit=1&cursor=${page.body.next_cursor}`, { token });
  expect(last).toMatchObject({ status: 200, body: { items: [second.body.webhook], next_cursor: null } });
  expect(JSON.stringify([page.body, last.body])).not.toContain("secret");
  for (const result of [first, second]) {
    expect((await t.api("DELETE", `${hooks}/${result.body.webhook.id}`, { token })).status).toBe(204);
  }
  expect((await t.api("GET", hooks, { token })).body.items).toEqual([]);
});

async function receiver(statuses: number[], beforeResponse?: () => Promise<void>) {
  const requests: { body: Buffer; method?: string; path?: string; headers: IncomingHttpHeaders; time: number }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ body: Buffer.concat(chunks), method: req.method, path: req.url, headers: req.headers, time: performance.now() });
    const status = statuses[requests.length - 1] ?? 204;
    await beforeResponse?.();
    res.writeHead(status, { Location: "/redirected" }).end();
  });
  server.listen(0, "127.0.0.1");
  onTestFinished(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing receiver address");
  return { url: `http://127.0.0.1:${address.port}/receiver?channel=orders`, requests };
}

async function createWebhook(target: string) {
  const result = await t.api("POST", hooks, { token, body: { url: target, events } });
  expect(result.status).toBe(201);
  const path = `${hooks}/${result.body.webhook.id}`;
  onTestFinished(async () => { await t.api("DELETE", path, { token }); });
  return { path, secret: result.body.secret as string };
}

async function enqueue(config: TestApp["config"], targetOrg: string, leaseSeconds = 0) {
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await emitWebhook(client, targetOrg, eventId, "order.paid", { order: { id: "order-é" } });
    const result = await client.query<{ id: string; body: string }>(
      "SELECT id, body FROM webhook_events WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [targetOrg],
    );
    const event = result.rows[0]!;
    if (leaseSeconds) {
      await client.query("UPDATE webhook_outbox SET next_attempt_at = clock_timestamp() + make_interval(secs => $2) WHERE event_id = $1",
        [event.id, leaseSeconds]);
    }
    await client.query("COMMIT");
    return event;
  } finally {
    await client.end();
  }
}

it("signs exact UTF-8 bytes and records exponential retries in the paginated history", async () => {
  const target = await receiver([500, 500, 204]);
  const hook = await createWebhook(target.url);
  const event = await enqueue(t.config, orgId);

  await expect.poll(async () => (await t.api("GET", `${hook.path}/deliveries`, { token })).body.items.length,
    { timeout: 4000 }).toBe(3);
  const first = await t.api("GET", `${hook.path}/deliveries?limit=2`, { token });
  const last = await t.api("GET", `${hook.path}/deliveries?cursor=${first.body.next_cursor}`, { token });
  const history = [...first.body.items, ...last.body.items];
  expect(history).toEqual([500, 500, 204].map((status_code, index) => ({
    id: expect.any(String), event_id: event.id, attempt: index + 1, status_code, created_at: expect.any(String),
  })));
  expect(last.body.next_cursor).toBeNull();
  expect(target.requests).toHaveLength(3);
  for (const request of target.requests) {
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/receiver?channel=orders");
    expect(request.body).toEqual(Buffer.from(event.body));
    expect(request.headers.host).toBe(new URL(target.url).host);
    expect(request.headers["content-type"]).toBe("application/json");
    const timestamp = request.headers["x-gatehouse-timestamp"];
    expect(timestamp).toMatch(/^\d+$/);
    const digest = createHmac("sha256", hook.secret).update(`${timestamp}.`).update(request.body).digest("hex");
    expect(request.headers["x-gatehouse-signature"]).toBe(`sha256=${digest}`);
  }
  expect(target.requests[1]!.time - target.requests[0]!.time).toBeGreaterThanOrEqual(180);
  expect(target.requests[2]!.time - target.requests[1]!.time).toBeGreaterThanOrEqual(380);
});

it("delivers a newly due job while an earlier receiver is still responding", async () => {
  const slowResponse = Promise.withResolvers<void>();
  const slow = await receiver([204], () => slowResponse.promise);
  const slowHook = await createWebhook(slow.url);
  try {
    await enqueue(t.config, orgId);
    await expect.poll(() => slow.requests.length).toBe(1);

    const fast = await receiver([204]);
    const fastHook = await createWebhook(fast.url);
    const event = await enqueue(t.config, orgId);
    await expect.poll(async () => (await t.api("GET", `${fastHook.path}/deliveries`, { token })).body.items,
      { timeout: 3000 }).toMatchObject([{ event_id: event.id, attempt: 1, status_code: 204 }]);
  } finally {
    slowResponse.resolve();
  }
  await expect.poll(async () => (await t.api("GET", `${slowHook.path}/deliveries`, { token })).body.items.length)
    .toBe(2);
});

it("delivers order.paid without admission codes", async () => {
  const target = await receiver([204]);
  await createWebhook(target.url);
  const buyer = await register(t);
  const { eventId, ticketTypes } = await createEvent(t, token, orgId);
  const { order, tickets } = await buyTickets(t, buyer.token, eventId, ticketTypes[0].id);
  await expect.poll(() => target.requests.length, { timeout: 3000 }).toBe(1);
  const payload = JSON.parse(target.requests[0]!.body.toString());
  expect(payload.data).toMatchObject({ order: { id: order.id }, tickets: [{ id: tickets[0].id }] });
  expect(payload.data.tickets[0]).not.toHaveProperty("code");
  expect(target.requests[0]!.body.toString()).not.toContain(tickets[0].code);
});

it("recovers a persisted lease only after expiry and delivers once with two dispatchers", async () => {
  const target = await receiver([204]);
  const hook = await createWebhook(target.url);
  const db = createPool(t.config.databaseUrl);
  const stop = startOutbox({ db, config: t.config });
  onTestFinished(async () => { await stop(); await db.end(); });

  await enqueue(t.config, orgId, 0.8);
  await wait(350);
  expect(target.requests).toHaveLength(0);
  await expect.poll(async () => (await t.api("GET", `${hook.path}/deliveries`, { token })).body.items,
    { timeout: 3000 }).toMatchObject([{ attempt: 1, status_code: 204 }]);
  await wait(300);
  expect(target.requests).toHaveLength(1);
});

it("records a redirect as failure and only retries the original URL", async () => {
  const target = await receiver([302, 204]);
  const hook = await createWebhook(target.url);
  await enqueue(t.config, orgId);
  await expect.poll(async () => {
    const result = await t.api("GET", `${hook.path}/deliveries`, { token });
    return result.body.items.map((attempt: { status_code: number }) => attempt.status_code);
  }, { timeout: 4000 }).toEqual([302, 204]);
  expect(target.requests.map((r) => r.path)).toEqual(["/receiver?channel=orders", "/receiver?channel=orders"]);
});

it("stops pending retries after deletion", async () => {
  const target = await receiver([500, 204]);
  const hook = await createWebhook(target.url);
  const base = t.config.webhookRetryBaseSeconds;
  t.config.webhookRetryBaseSeconds = 0.8;
  try {
    await enqueue(t.config, orgId);
    await expect.poll(async () => (await t.api("GET", `${hook.path}/deliveries`, { token })).body.items.length,
      { timeout: 3000, interval: 20 }).toBe(1);
    expect((await t.api("DELETE", hook.path, { token })).status).toBe(204);
    expect((await t.api("GET", `${hook.path}/deliveries`, { token })).status).toBe(404);
    await wait(1400);
    expect(target.requests).toHaveLength(1);
  } finally {
    t.config.webhookRetryBaseSeconds = base;
  }
});

it("rechecks target policy at delivery and records no response for a blocked target", async () => {
  const target = await receiver([204]);
  const hook = await createWebhook(target.url);
  const allowed = t.config.webhookAllowedHosts;
  t.config.webhookAllowedHosts = [];
  try {
    await enqueue(t.config, orgId);
    await expect.poll(async () => (await t.api("GET", `${hook.path}/deliveries`, { token })).body.items,
      { timeout: 4000 }).toMatchObject([{ attempt: 1, status_code: null }]);
    expect(target.requests).toHaveLength(0);
    expect((await t.api("DELETE", hook.path, { token })).status).toBe(204);
  } finally {
    t.config.webhookAllowedHosts = allowed;
  }
});

it("rejects private IPs and hostnames without an exact allow-list match", async () => {
  const locked = await startTestApp();
  onTestFinished(() => locked.close());
  const owner = await register(locked);
  const org = await locked.api("POST", "/api/orgs", { token: owner.token, body: { name: "Locked", slug: "locked" } });
  expect(org.status).toBe(201);
  for (const target of ["http://127.0.0.1", "http://169.254.169.254", "http://[::1]", "http://localhost"]) {
    expect(await locked.api("POST", `/api/orgs/${org.body.org.id}/webhooks`, {
      token: owner.token, body: { url: target, events },
    })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  }
});

it("validates malformed URLs and event lists", async () => {
  for (const body of [
    { url, events: [] }, { url, events: ["order.unknown"] }, { url: 42, events },
    { url: "ftp://127.0.0.1", events }, { url: `${url}\u0000`, events },
  ]) {
    expect(await t.api("POST", hooks, { token, body }))
      .toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  }
});

it("hides other tenants and nested resources before checking roles or request input", async () => {
  const hook = await createWebhook(url);
  const staff = await register(t);
  const outside = await register(t);
  const otherOrg = await t.api("POST", "/api/orgs", {
    token: outside.token, body: { name: "Other Org", slug: "other-org" },
  });
  expect(otherOrg.status).toBe(201);
  expect((await t.api("POST", `/api/orgs/${orgId}/members`, {
    token, body: { email: staff.email, role: "staff" },
  })).status).toBe(201);

  expect((await t.api("POST", hooks, { body: null })).status).toBe(401);
  expect((await t.api("POST", hooks, { token: outside.token, body: null })).status).toBe(404);
  expect((await t.api("POST", hooks, { token: staff.token, body: null })).status).toBe(403);
  expect((await t.api("GET", `${hooks}?limit=bad`, { token: staff.token })).status).toBe(403);
  expect((await t.api("DELETE", hook.path, { token: staff.token })).status).toBe(404);
  expect((await t.api("GET", `${hook.path}/deliveries`, { token: staff.token })).status).toBe(404);
  expect((await t.api("GET", `${hooks}/missing/deliveries`, { token: staff.token })).status).toBe(404);
  const otherPath = hook.path.replace(orgId, otherOrg.body.org.id);
  expect((await t.api("GET", `${otherPath}/deliveries?limit=bad`, { token: outside.token })).status).toBe(404);
  expect((await t.api("DELETE", otherPath, { token: outside.token })).status).toBe(404);
});

describe("security review regressions", () => {
  it("NUL bytes in path IDs return 404, never 500", async () => {
    const t = await startTestApp();
    try {
      const { token } = await register(t);
      for (const path of ["/api/orgs/%00/webhooks", "/api/orgs/%00/events", "/api/orders/%00", "/api/events/%00"]) {
        const r = await t.api("GET", path, { token });
        expect(r.status, path).toBe(404);
      }
      expect((await t.api("GET", "/api/orgs/%00/webhooks")).status).toBe(401);
    } finally {
      await t.close();
    }
  });
});
