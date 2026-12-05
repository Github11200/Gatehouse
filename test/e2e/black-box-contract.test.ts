import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { beforeEach, expect, test } from "vitest";

// Vitest 5 can replace BASE_URL with Vite's public path (`/`).
const configuredUrl = process.env.QA_BASE_URL ?? process.env.BASE_URL;
const baseUrl = (configuredUrl && configuredUrl !== "/" ? configuredUrl : "http://localhost:8080").replace(/\/$/, "");
const acceptedCard = "4242424242424242";
const declinedCard = "4000000000000002";
const runId = randomUUID().slice(0, 12);
const secretKeys = /^(?:password(?:_?hash)?|(?:access_?|refresh_?)?token|(?:webhook_?)?secret|card_?number)$/i;
const timestampKeys = /^(?:.*_at|sales_start|sales_end)$/;
let trace: string[];

beforeEach(({ onTestFailed }) => {
  trace = [];
  onTestFailed(() => console.error(trace.slice(-4).join("\n")));
});

function evidenceBody(text: string) {
  const redacted = text
    .replace(/("(?:[^"]*password[^"]*|[^"]*token[^"]*|[^"]*secret[^"]*|card_number)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[redacted]"')
    .replace(/\b\d{13,19}\b/g, "[redacted card]");
  return redacted.slice(0, 800) + (redacted.length > 800 ? "…" : "");
}

function inspectJson(value: unknown, evidence: string, allowedRootKey?: string, root = true) {
  if (!value || typeof value !== "object") {
    if (typeof value === "string") {
      expect(value.includes(acceptedCard) || value.includes(declinedCard), evidence).toBe(false);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!root || key !== allowedRootKey) {
      expect(secretKeys.test(key), `${evidence}; unexpected sensitive field: ${key}`).toBe(false);
    }
    if (entry !== null && timestampKeys.test(key)) {
      expect(entry, `${evidence}; invalid timestamp: ${key}`).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/,
      );
      expect(Number.isNaN(Date.parse(entry as string)), evidence).toBe(false);
    }
    inspectJson(entry, evidence, undefined, false);
  }
}

interface Options {
  method?: string;
  token?: string;
  json?: unknown;
  raw?: string;
  form?: FormData;
  key?: string;
  format?: "csv" | "image";
}

async function http(path: string, options: Options = {}) {
  const method = options.method ?? "GET";
  const headers = new Headers();
  if (options.token) headers.set("Authorization", `Bearer ${options.token}`);
  if (options.key !== undefined) headers.set("Idempotency-Key", options.key);
  const payload = options.raw ?? (options.json === undefined ? undefined : JSON.stringify(options.json));
  if (payload !== undefined) headers.set("Content-Type", "application/json");
  const file = options.form?.get("file");
  const request = `${method} /api${path}${options.token ? " [bearer]" : ""}${
    options.key === undefined ? "" : ` Idempotency-Key=${options.key}`
  }${file instanceof File ? ` multipart file=${file.name} (${file.size} bytes, ${file.type})`
    : payload === undefined ? "" : ` ${evidenceBody(payload)}`}`;
  const traceIndex = trace.push(`> ${request}`) - 1;
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers,
    body: options.form ?? payload,
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  });
  const contentType = response.headers.get("content-type") ?? "";
  const isImage = response.ok && options.format === "image";
  const bytes = isImage ? Buffer.from(await response.arrayBuffer()) : undefined;
  const text = bytes ? "" : await response.text();
  const evidence = `> ${request}\n< ${response.status} ${contentType} ${bytes ? `[${bytes.length} bytes]` : evidenceBody(text)}`;
  trace[traceIndex] = evidence;
  const json = !response.ok || (response.status !== 204 && !options.format);
  let body;
  if (json) {
    expect(contentType, evidence).toMatch(/^application\/json\b/i);
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`Expected JSON\n${evidence}`);
    }
    if (!response.ok) {
      expect(body, evidence).toEqual({
        error: { code: expect.any(String), message: expect.stringMatching(/\S/) },
      });
    }
    const allowedRootKey = response.ok
      ? path === "/auth/register" || path === "/auth/login"
        ? "token"
        : method === "POST" && /^\/orgs\/[^/]+\/webhooks$/.test(path) ? "secret" : undefined
      : undefined;
    inspectJson(body, evidence, allowedRootKey);
  }
  if (response.status === 204) expect(text, evidence).toBe("");
  return { status: response.status, contentType, body, text, bytes, evidence };
}

async function ok(path: string, options: Options = {}, status = 200) {
  const result = await http(path, options);
  const missing = result.status === 404 && result.body?.error?.message === "Route not found";
  expect(result.status, `${missing ? "UNBUILT / missing route\n" : ""}${result.evidence}`).toBe(status);
  return result;
}

async function error(path: string, options: Options, status: number, code: string) {
  const result = await http(path, options);
  if (result.status === 404 && result.body?.error?.message === "Route not found") {
    throw new Error(`UNBUILT / missing route; expected ${status} ${code}\n${result.evidence}`);
  }
  expect(result.status, result.evidence).toBe(status);
  expect(result.body.error.code, result.evidence).toBe(code);
  return result.body.error.message as string;
}

async function page(path: string, token?: string) {
  const { body, evidence } = await ok(path, { token });
  expect(body.items, evidence).toBeInstanceOf(Array);
  expect(body.items.length, evidence).toBeLessThanOrEqual(100);
  if (body.next_cursor !== null) expect(body.next_cursor, evidence).toMatch(/.+/);
  return body;
}

async function pageErrors(path: string, token?: string) {
  const join = path.includes("?") ? "&" : "?";
  await error(`${path}${join}limit=0`, { token }, 400, "validation_error");
  await error(`${path}${join}cursor=not-issued-${runId}`, { token }, 400, "validation_error");
}

function registration(label: string) {
  return { email: `${label}-${randomUUID()}@example.com`, password: randomUUID(), name: `QA ${label}` };
}

async function register(label: string) {
  const input = registration(label);
  const { body, evidence } = await ok("/auth/register", { method: "POST", json: input }, 201);
  expect(body.user, evidence).toMatchObject({
    id: expect.stringMatching(/.+/), email: input.email, name: input.name,
  });
  expect(body.token, evidence).toMatch(/.+/);
  return { token: body.token as string, userId: body.user.id as string, ...input };
}

async function organization(token: string, slug = `qa-${randomUUID()}`) {
  const { body, evidence } = await ok("/orgs", { method: "POST", token, json: { name: "QA org", slug } }, 201);
  expect(body.org, evidence).toMatchObject({ id: expect.stringMatching(/.+/), slug, name: "QA org" });
  return { id: body.org.id as string, slug, path: `/orgs/${body.org.id}` };
}

async function addMember(orgPath: string, token: string, email: string, role: "owner" | "staff") {
  return ok(`${orgPath}/members`, { method: "POST", token, json: { email, role } }, 201);
}

function eventInput() {
  const year = new Date().getUTCFullYear() + 2;
  return {
    title: "QA concert",
    description: "QA tickets",
    timezone: "America/Toronto",
    starts_at_local: `${year}-11-15T10:00`,
    ends_at_local: `${year}-11-15T12:00`,
  };
}

async function createEvent(orgPath: string, token: string, input = eventInput()) {
  const { body, evidence } = await ok(`${orgPath}/events`, { method: "POST", token, json: input }, 201);
  expect(body.event, evidence).toMatchObject({
    id: expect.stringMatching(/.+/), status: "draft", cover_url: null, ...input,
  });
  return { event: body.event, path: `${orgPath}/events/${body.event.id}`, publicPath: `/events/${body.event.id}` };
}

interface TicketTypeOptions {
  name?: string;
  price_cents?: number;
  quantity?: number;
  max_per_order?: number;
  sales_start?: string;
  sales_end?: string;
}

async function ticketType(eventPath: string, token: string, overrides: TicketTypeOptions = {}) {
  const { sales_start, sales_end, ...fields } = overrides;
  const input = { name: "General", price_cents: 1250, quantity: 5, ...fields, sales_start, sales_end };
  const { body, evidence } = await ok(`${eventPath}/ticket-types`, { method: "POST", token, json: input }, 201);
  expect(body.ticket_type, evidence).toMatchObject({
    name: input.name, price_cents: input.price_cents, quantity: input.quantity,
    ...fields, id: expect.stringMatching(/.+/),
  });
  if (sales_start) expect(Date.parse(body.ticket_type.sales_start), evidence).toBe(Date.parse(sales_start));
  if (sales_end) expect(Date.parse(body.ticket_type.sales_end), evidence).toBe(Date.parse(sales_end));
  return body.ticket_type;
}

async function setup(overrides: TicketTypeOptions = {}) {
  const owner = await register("owner");
  const org = await organization(owner.token);
  const event = await createEvent(org.path, owner.token);
  const tt = await ticketType(event.path, owner.token, overrides);
  await ok(`${event.path}/publish`, { method: "POST", token: owner.token });
  return { owner, org, ...event, tt };
}

function orderRequest(token: string, items: { ticket_type_id: string; quantity: number }[], key = randomUUID() as string) {
  return { method: "POST", token, key, json: { items } };
}

function line(ticketTypeId: string, quantity: number) {
  return { ticket_type_id: ticketTypeId, quantity };
}

async function order(eventPath: string, token: string, ticketTypeId: string, quantity = 1) {
  const { body } = await ok(`${eventPath}/orders`, orderRequest(token, [line(ticketTypeId, quantity)]), 201);
  return { ...body, path: `/orders/${body.order.id}` };
}

async function pay(orderPath: string, token: string) {
  return ok(`${orderPath}/pay`, { method: "POST", token, json: { card_number: acceptedCard } });
}

function upload(data: BlobPart, filename: string, mediaType = "application/octet-stream") {
  const form = new FormData();
  form.set("file", new Blob([data], { type: mediaType }), filename);
  return form;
}

test("health reports ready", async () => {
  const { body } = await ok("/health");
  expect(body).toEqual({ status: "ok" });
});

test("auth registers, authenticates, logs in and revokes the logged-out token", async () => {
  const user = await register("auth");
  await error("/me", {}, 401, "unauthenticated");
  await error("/me", { token: "invalid-token" }, 401, "unauthenticated");
  const login = { email: user.email.toUpperCase(), password: user.password };
  await error("/auth/register", { method: "POST", json: { ...login, name: user.name } }, 409, "email_taken");
  const { body } = await ok("/auth/login", { method: "POST", json: login });
  expect(body.user.id).toBe(user.userId);
  expect(body.token).toMatch(/.+/);
  expect((await ok("/me", { token: body.token })).body.user.id).toBe(user.userId);
  await ok("/auth/logout", { method: "POST", token: body.token }, 204);
  await error("/me", { token: body.token }, 401, "unauthenticated");
  await error("/auth/logout", { method: "POST", token: body.token }, 401, "unauthenticated");
});

test("failed logins hide account existence and the 11th failure limits that email", async () => {
  const user = await register("rate");
  const wrong = randomUUID();
  const attempt = (email: string, password: string) => ({ method: "POST", json: { email, password } });
  const unknown = await error("/auth/login", attempt(registration("unknown").email, wrong), 401, "unauthenticated");
  for (let count = 1; count <= 10; count++) {
    expect(await error("/auth/login", attempt(user.email, wrong), 401, "unauthenticated")).toBe(unknown);
  }
  await error("/auth/login", attempt(user.email, wrong), 429, "rate_limited");
  await error("/auth/login", attempt(user.email, user.password), 429, "rate_limited");
  const other = await register("not-limited");
  await ok("/auth/login", attempt(other.email, other.password));
});

test.each([
  ["malformed JSON", { raw: '{"email":' }],
  ["wrong types", { json: { email: ["wrong"], password: 123, name: false } }],
  ["100 KB password", { json: { ...registration("large"), password: "x".repeat(100 * 1024) } }],
  ["unexpected fields", { json: { ...registration("extra"), unexpected: true } }],
] as const)("registration rejects %s with a JSON 4xx", async (_label, input) => {
  const result = await http("/auth/register", { method: "POST", ...input });
  expect(result.status, result.evidence).toBeGreaterThanOrEqual(400);
  expect(result.status, result.evidence).toBeLessThan(500);
});

test("password and slug length/format rules use validation_error", async () => {
  for (const length of [9, 1025]) {
    await error("/auth/register", {
      method: "POST", json: { ...registration("length"), password: "x".repeat(length) },
    }, 400, "validation_error");
  }
  for (const length of [10, 1024]) {
    await ok("/auth/register", {
      method: "POST", json: { ...registration("length-ok"), password: "x".repeat(length) },
    }, 201);
  }
  const { token } = await register("slug");
  for (const slug of ["ab", "a".repeat(41), "UpperCase", "with_space"]) {
    await error("/orgs", { method: "POST", token, json: { name: "QA", slug } }, 400, "validation_error");
  }
});

test("orgs and members: lifecycle, visibility, owner-only writes and error precedence", async () => {
  const owner = await register("owner");
  const staff = await register("staff");
  const stranger = await register("stranger");
  const org = await organization(owner.token);
  const other = await organization(stranger.token);
  const members = `${org.path}/members`;
  await error("/orgs", { method: "POST", token: owner.token, json: { name: "Duplicate", slug: org.slug } }, 409, "slug_taken");
  await error(members, { method: "POST", json: { email: 1 } }, 401, "unauthenticated");
  await error(other.path, { token: owner.token }, 404, "not_found");
  await error(org.path, { token: stranger.token }, 404, "not_found");
  await error(members, { method: "POST", token: stranger.token, json: { email: 1 } }, 404, "not_found");
  await error(members, { method: "POST", token: owner.token, json: { email: stranger.email, role: "admin" } }, 400, "validation_error");
  await error(members, { method: "POST", token: owner.token, json: { email: registration("absent").email, role: "staff" } }, 404, "not_found");
  expect((await addMember(org.path, owner.token, staff.email, "staff")).body).toMatchObject({
    user: { id: staff.userId }, role: "staff",
  });
  expect((await ok(org.path, { token: staff.token })).body.org.id).toBe(org.id);
  expect((await page("/orgs", staff.token)).items).toMatchObject([{ id: org.id, role: "staff" }]);
  expect((await page(`${members}?limit=1`, staff.token)).items).toMatchObject([{ user: { id: owner.userId }, role: "owner" }]);
  await pageErrors(members, staff.token);
  await error(members, { method: "POST", token: staff.token, json: { email: 1 } }, 403, "forbidden");
  await error(members, { method: "POST", token: owner.token, json: { email: staff.email, role: "owner" } }, 409, "already_member");
  const ownerMember = `${members}/${owner.userId}`;
  const staffMember = `${members}/${staff.userId}`;
  for (const method of ["PATCH", "DELETE"]) {
    const json = method === "PATCH" ? { role: "staff" } : undefined;
    await error(ownerMember, { method, token: staff.token, json }, 403, "forbidden");
    await error(`${members}/${stranger.userId}`, { method, token: owner.token, json }, 404, "not_found");
    await error(ownerMember, { method, token: owner.token, json }, 409, "last_owner");
  }
  expect((await ok(staffMember, { method: "PATCH", token: owner.token, json: { role: "owner" } })).body.role).toBe("owner");
  await ok(staffMember, { method: "DELETE", token: owner.token }, 204);
  await error(org.path, { token: staff.token }, 404, "not_found");
});

test("concurrent demotions leave at least one owner", async () => {
  const first = await register("first-owner");
  const second = await register("second-owner");
  const org = await organization(first.token);
  await addMember(org.path, first.token, second.email, "owner");
  const members = `${org.path}/members`;
  const demote = (token: string, id: string) => http(`${members}/${id}`, {
    method: "PATCH", token, json: { role: "staff" },
  });
  const results = await Promise.all([demote(first.token, second.userId), demote(second.token, first.userId)]);
  expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  const rejected = results.find((result) => result.status !== 200)!;
  expect(rejected.body.error.code, rejected.evidence).toBe("last_owner");
  const { items } = await page(members, first.token);
  expect(items.filter((entry: { role: string }) => entry.role === "owner")).toHaveLength(1);
});

test("pagination defaults to 50, clamps at 100, and resumes oldest-first without duplicates", async () => {
  const { token } = await register("pagination");
  const ids: string[] = [];
  for (let index = 0; index < 101; index++) {
    ids.push((await organization(token)).id);
  }
  const first = await page("/orgs", token);
  const max = await page("/orgs?limit=999", token);
  expect(first.items.map((org: { id: string }) => org.id)).toEqual(ids.slice(0, 50));
  expect(max.items.map((org: { id: string }) => org.id)).toEqual(ids.slice(0, 100));
  expect(first.next_cursor).toMatch(/.+/);
  expect(max.next_cursor).toMatch(/.+/);
  const next = await page(`/orgs?cursor=${encodeURIComponent(first.next_cursor)}`, token);
  expect(next.items.map((org: { id: string }) => org.id)).toEqual(ids.slice(50, 100));
  const last = await page(`/orgs?cursor=${encodeURIComponent(max.next_cursor)}`, token);
  expect(last.items.map((org: { id: string }) => org.id)).toEqual(ids.slice(100));
  expect(last.next_cursor).toBeNull();
  await pageErrors("/orgs", token);
});

test("events: staff lifecycle, private drafts, anonymous publication and permanent cancellation", async () => {
  const owner = await register("events-owner");
  const staff = await register("events-staff");
  const stranger = await register("events-stranger");
  const org = await organization(owner.token);
  const other = await organization(stranger.token);
  await addMember(org.path, owner.token, staff.email, "staff");
  const { path, publicPath, event } = await createEvent(org.path, staff.token);
  await error(path, { token: stranger.token }, 404, "not_found");
  await error(`${other.path}/events/${event.id}/cancel`, { method: "POST", token: stranger.token }, 404, "not_found");
  await error(`${path}/cancel`, { method: "POST", token: staff.token }, 403, "forbidden");
  await error(publicPath, {}, 404, "not_found");
  const publicList = `/events?org=${org.slug}`;
  expect((await page(publicList)).items).toEqual([]);
  expect((await page(`/events?org=unknown-${runId}`)).items).toEqual([]);
  const privateList = `${org.path}/events`;
  expect((await page(privateList, staff.token)).items).toMatchObject([{ id: event.id, status: "draft" }]);
  await pageErrors(privateList, owner.token);
  await pageErrors(publicList);
  await error(`${path}/publish`, { method: "POST", token: staff.token }, 409, "no_ticket_types");
  const edited = await ok(path, { method: "PATCH", token: staff.token, json: { title: "Updated title" } });
  expect(edited.body.event).toMatchObject({ title: "Updated title", description: event.description });
  const tt = await ticketType(path, staff.token);
  expect(tt).toMatchObject({ max_per_order: 10, remaining: 5 });
  const ttPath = `${path}/ticket-types/${tt.id}`;
  await error(ttPath, { method: "PATCH", token: staff.token, json: { price_cents: 1.5 } }, 400, "validation_error");
  const updated = await ok(ttPath, { method: "PATCH", token: staff.token, json: { quantity: 6 } });
  expect(updated.body.ticket_type).toMatchObject({ remaining: 6, price_cents: 1250 });
  const publish = { method: "POST", token: staff.token };
  const published = await ok(`${path}/publish`, publish);
  expect(published.body.event.status).toBe("published");
  expect((await ok(`${path}/publish`, publish)).body).toEqual(published.body);
  expect((await ok(publicPath)).body).toMatchObject({
    event: { id: event.id, status: "published" }, ticket_types: [{ id: tt.id }],
  });
  expect((await page(publicList)).items).toMatchObject([{ id: event.id }]);
  expect((await ok(`${path}/cancel`, { method: "POST", token: owner.token })).body.event.status).toBe("cancelled");
  await error(publicPath, {}, 404, "not_found");
  expect((await page(publicList)).items).toEqual([]);
  expect((await ok(path, { token: owner.token })).body.event.status).toBe("cancelled");
  for (const [suffix, method, json] of [
    ["", "PATCH", { title: "Too late" }],
    ["/publish", "POST", undefined],
    ["/cancel", "POST", undefined],
    ["/ticket-types", "POST", { name: "Late", price_cents: 0, quantity: 1 }],
    [`/ticket-types/${tt.id}`, "PATCH", { quantity: 2 }],
  ] as const) {
    await error(`${path}${suffix}`, { method, json, token: owner.token }, 409, "event_cancelled");
  }
});

test("event times reject DST gaps and resolve duplicated local times to the earlier instant", async () => {
  const { token } = await register("timezone");
  const org = await organization(token);
  const create = (changes: object) => ({ method: "POST", token, json: { ...eventInput(), ...changes } });
  await error(`${org.path}/events`, create({ timezone: "Unknown/Zone" }), 400, "validation_error");
  await error(`${org.path}/events`, create({ starts_at_local: "2027-03-14T02:30" }), 400, "invalid_local_time");
  await error(`${org.path}/events`, create({ ends_at_local: eventInput().starts_at_local }), 400, "validation_error");
  const { event } = await createEvent(org.path, token, {
    ...eventInput(), starts_at_local: "2027-11-07T01:30", ends_at_local: "2027-11-07T03:00",
  });
  expect(Date.parse(event.starts_at)).toBe(Date.parse("2027-11-07T05:30:00Z"));
  expect(Date.parse(event.ends_at)).toBe(Date.parse("2027-11-07T08:00:00Z"));
});

test("orders: hold inventory, enforce visibility and payment rules, and issue tickets", async () => {
  const { org, owner, tt, publicPath, path } = await setup({ quantity: 3 });
  const buyer = await register("buyer");
  const outsider = await register("order-outsider");
  const staff = await register("order-staff");
  await addMember(org.path, owner.token, staff.email, "staff");
  const pending = await order(publicPath, buyer.token, tt.id, 2);
  expect(pending.order).toMatchObject({ status: "pending", total_cents: 2500, expires_at: expect.stringMatching(/Z$/) });
  expect(pending.tickets).toEqual([]);
  expect((await ok(publicPath)).body.ticket_types).toMatchObject([{ id: tt.id, remaining: 1 }]);
  await error(`${path}/ticket-types/${tt.id}`, {
    method: "PATCH", token: owner.token, json: { quantity: 1 },
  }, 409, "quantity_below_sold");
  await error(pending.path, { token: outsider.token }, 404, "not_found");
  await ok(pending.path, { token: staff.token });
  await ok(pending.path, { token: owner.token });
  const payPath = `${pending.path}/pay`;
  const cancelPath = `${pending.path}/cancel`;
  await error(payPath, { method: "POST", token: owner.token, json: { card_number: acceptedCard } }, 403, "forbidden");
  await error(payPath, { method: "POST", token: outsider.token, json: { card_number: acceptedCard } }, 404, "not_found");
  await error(cancelPath, { method: "POST", token: staff.token }, 403, "forbidden");
  await error(cancelPath, { method: "POST", token: outsider.token }, 404, "not_found");
  await error(payPath, { method: "POST", token: buyer.token, json: { card_number: "1234" } }, 400, "invalid_card");
  await error(payPath, { method: "POST", token: buyer.token, json: { card_number: declinedCard } }, 402, "payment_declined");
  expect((await ok(pending.path, { token: buyer.token })).body.order.status).toBe("pending");
  const paid = await pay(pending.path, buyer.token);
  expect(paid.body.order.status).toBe("paid");
  expect(paid.body.tickets).toHaveLength(2);
  expect(paid.body.tickets).toMatchObject(Array.from({ length: 2 }, () => ({
    holder_email: buyer.email, status: "valid", code: expect.stringMatching(/.+/),
  })));
  expect(new Set(paid.body.tickets.map((ticket: { code: string }) => ticket.code)).size).toBe(2);
  await error(payPath, { method: "POST", token: buyer.token, json: { card_number: acceptedCard } }, 409, "invalid_order_state");
  await error(cancelPath, { method: "POST", token: buyer.token }, 409, "invalid_order_state");
  expect((await page("/me/orders", buyer.token)).items).toMatchObject([{ id: pending.order.id, status: "paid" }]);
  expect((await page("/me/tickets", buyer.token)).items).toHaveLength(2);
  expect((await page("/me/tickets", outsider.token)).items).toHaveLength(0);
  const orgOrders = `${org.path}/orders`;
  expect((await page(orgOrders, staff.token)).items).toMatchObject([{ id: pending.order.id }]);
  await error(orgOrders, { token: outsider.token }, 404, "not_found");
  await pageErrors("/me/orders", buyer.token);
  await pageErrors("/me/tickets", buyer.token);
  await pageErrors(orgOrders, staff.token);
  const held = await order(publicPath, buyer.token, tt.id);
  expect((await ok(`${held.path}/cancel`, { method: "POST", token: buyer.token })).body.order.status).toBe("cancelled");
  expect((await ok(publicPath)).body.ticket_types).toMatchObject([{ id: tt.id, remaining: 1 }]);
});

test("order creation errors are atomic and failed requests do not consume idempotency keys", async () => {
  const { org, owner, path, tt, publicPath } = await setup({ quantity: 2, max_per_order: 2 });
  const buyer = await register("validation-buyer");
  const limited = await ticketType(path, owner.token, { name: "Limited", quantity: 1 });
  const closed = await ticketType(path, owner.token, { name: "Closed", sales_end: "2000-01-01T00:00:00Z" });
  const draft = await createEvent(org.path, owner.token);
  const foreign = await ticketType(draft.path, owner.token);
  const buy = `${publicPath}/orders`;
  await error(`${draft.publicPath}/orders`, orderRequest(buyer.token, [line(foreign.id, 1)]), 404, "not_found");
  await error(buy, orderRequest(buyer.token, [line(foreign.id, 1)]), 400, "validation_error");
  await error(buy, orderRequest(buyer.token, [line(tt.id, 1)], ""), 400, "validation_error");
  await error(buy, orderRequest(buyer.token, [line(tt.id, 1)], "x".repeat(256)), 400, "validation_error");
  await error(buy, orderRequest(buyer.token, [line(tt.id, 1), line(tt.id, 2)]), 400, "max_per_order_exceeded");
  await error(buy, orderRequest(buyer.token, [line(closed.id, 1)]), 409, "sales_closed");
  const key = randomUUID();
  await error(buy, orderRequest(buyer.token, [line(tt.id, 1), line(limited.id, 2)], key), 409, "sold_out");
  const { body } = await ok(publicPath);
  expect(body.ticket_types).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: tt.id, remaining: 2 }),
    expect.objectContaining({ id: limited.id, remaining: 1 }),
  ]));
  await ok(buy, orderRequest(buyer.token, [line(tt.id, 2)], key), 201);
});

test("idempotency normalizes item lines and concurrent replays hold exactly one order", async () => {
  const { owner, tt, path, publicPath } = await setup({ quantity: 5 });
  const extra = await ticketType(path, owner.token, { name: "Extra", quantity: 5 });
  const buyer = await register("idempotent-buyer");
  const other = await register("second-buyer");
  const buy = `${publicPath}/orders`;
  const key = randomUUID();
  const split = orderRequest(buyer.token, [line(tt.id, 1), line(extra.id, 1), line(tt.id, 1)], key);
  const grouped = orderRequest(buyer.token, [line(extra.id, 1), line(tt.id, 2)], key);
  const [first, replay] = await Promise.all([ok(buy, split, 201), ok(buy, grouped, 201)]);
  expect(replay.body).toEqual(first.body);
  expect((await page("/me/orders", buyer.token)).items).toHaveLength(1);
  await error(buy, orderRequest(buyer.token, [line(tt.id, 1)], key), 409, "idempotency_conflict");
  await ok(buy, orderRequest(other.token, [line(tt.id, 1)], key), 201);
});

test("simultaneous buyers cannot oversell and simultaneous payments cannot double-charge", async () => {
  const { owner, org, tt, publicPath } = await setup({ quantity: 1 });
  const buyers = await Promise.all([register("racer-a"), register("racer-b")]);
  const orders = await Promise.all(buyers.map(({ token }) => http(
    `${publicPath}/orders`, orderRequest(token, [line(tt.id, 1)]),
  )));
  expect(orders.map((result) => result.status).sort()).toEqual([201, 409]);
  expect(orders.find((result) => result.status === 409)?.body.error.code).toBe("sold_out");
  const winner = orders.findIndex((result) => result.status === 201);
  const path = `/orders/${orders[winner].body.order.id}`;
  const token = buyers[winner].token;
  const payments = await Promise.all(Array.from({ length: 2 }, () => http(`${path}/pay`, {
    method: "POST", token, json: { card_number: acceptedCard },
  })));
  expect(payments.map((result) => result.status).sort()).toEqual([200, 409]);
  expect(payments.find((result) => result.status === 409)?.body.error.code).toBe("invalid_order_state");
  expect((await ok(path, { token })).body.tickets).toHaveLength(1);
  const ledger = await page(`${org.path}/ledger`, owner.token);
  expect(ledger.items).toMatchObject([{ type: "payment", amount_cents: 1250 }]);
});

test("a free order is paid immediately without a ledger entry", async () => {
  const { owner, org, tt, publicPath } = await setup({ price_cents: 0 });
  const buyer = await register("free-buyer");
  const free = await order(publicPath, buyer.token, tt.id);
  expect(free.order).toMatchObject({ status: "paid", total_cents: 0 });
  expect(free.tickets).toMatchObject([{ status: "valid", holder_email: buyer.email }]);
  expect((await page(`${org.path}/ledger`, owner.token)).items).toEqual([]);
});

test("refunds are ticket-specific, atomic and idempotent; ledger totals span all pages", async () => {
  const { org, owner, tt, publicPath } = await setup({ quantity: 5 });
  const buyer = await register("refund-buyer");
  const staff = await register("refund-staff");
  const outsider = await register("refund-outsider");
  const other = await organization(outsider.token);
  await addMember(org.path, owner.token, staff.email, "staff");
  const pending = await order(publicPath, buyer.token, tt.id, 2);
  const another = await order(publicPath, buyer.token, tt.id);
  const refundPath = `${org.path}${pending.path}/refunds`;
  const request = (ticketIds: string[], token = owner.token, key: string = randomUUID()) => ({
    method: "POST", token, key, json: { ticket_ids: ticketIds },
  });
  await error(refundPath, request([randomUUID()]), 409, "invalid_order_state");
  const { body: paid } = await pay(pending.path, buyer.token);
  const { body: paidOther } = await pay(another.path, buyer.token);
  const [first, second] = paid.tickets;
  await error(refundPath, request([first.id], staff.token), 403, "forbidden");
  await error(`${other.path}${pending.path}/refunds`, request([first.id], outsider.token), 404, "not_found");
  await error(refundPath, request([first.id, paidOther.tickets[0].id]), 400, "validation_error");
  expect((await ok(pending.path, { token: buyer.token })).body.tickets.every(
    (ticket: { status: string }) => ticket.status === "valid",
  )).toBe(true);
  const refund = request([first.id]);
  const partial = await ok(refundPath, refund, 201);
  expect(partial.body).toMatchObject({ refund: expect.any(Object), order: { status: "partially_refunded" } });
  expect((await ok(refundPath, refund, 201)).body).toEqual(partial.body);
  await error(refundPath, request([second.id], owner.token, refund.key), 409, "idempotency_conflict");
  await error(refundPath, request([first.id]), 409, "already_refunded");
  expect((await ok(refundPath, request([second.id]), 201)).body.order.status).toBe("refunded");
  expect((await ok(pending.path, { token: buyer.token })).body.tickets).toMatchObject([{ status: "void" }, { status: "void" }]);
  const ledger = `${org.path}/ledger`;
  await error(ledger, { token: staff.token }, 403, "forbidden");
  await error(ledger, { token: outsider.token }, 404, "not_found");
  await pageErrors(ledger, owner.token);
  const all = await page(ledger, owner.token);
  const firstPage = await page(`${ledger}?limit=1`, owner.token);
  expect(firstPage.items).toHaveLength(1);
  expect(firstPage.next_cursor).toMatch(/.+/);
  expect(all.items).toMatchObject([
    { type: "payment", amount_cents: 2500 }, { type: "payment", amount_cents: 1250 },
    { type: "refund", amount_cents: 1250 }, { type: "refund", amount_cents: 1250 },
  ]);
  expect(firstPage.summary).toEqual({
    gross_cents: 3750, refunded_cents: 2500, net_cents: 1250, fees_cents: 0, tax_cents: 0,
  });
  expect(all.summary).toEqual(firstPage.summary);
});

test("waitlist follows FIFO on release and re-promotes after cancelling a promoted order", async () => {
  const { tt, publicPath } = await setup({ quantity: 1 });
  const [buyer, first, second, third] = await Promise.all(
    ["hold-buyer", "wait-first", "wait-second", "wait-third"].map(register),
  );
  const wait = `${publicPath}/ticket-types/${tt.id}/waitlist`;
  const join = (token: string) => ({ method: "POST", token });
  await error(wait, join(first.token), 409, "not_sold_out");
  const held = await order(publicPath, buyer.token, tt.id);
  expect((await ok(wait, join(first.token), 201)).body.position).toBe(1);
  await error(wait, join(first.token), 409, "already_on_waitlist");
  expect((await ok(wait, join(second.token), 201)).body.position).toBe(2);
  expect((await ok(wait, join(third.token), 201)).body.position).toBe(3);
  await ok(wait, { method: "DELETE", token: second.token }, 204);
  await error(wait, { method: "DELETE", token: second.token }, 404, "not_found");
  expect((await ok(`${wait}/me`, { token: third.token })).body.position).toBe(2);
  await ok(`${held.path}/cancel`, { method: "POST", token: buyer.token });
  await error(`${wait}/me`, { token: first.token }, 404, "not_found");
  expect((await ok(`${wait}/me`, { token: third.token })).body.position).toBe(1);
  const promoted = await page("/me/orders", first.token);
  expect(promoted.items).toMatchObject([{ status: "pending" }]);
  expect((await ok(publicPath)).body.ticket_types).toMatchObject([{ remaining: 0 }]);
  await ok(`/orders/${promoted.items[0].id}/cancel`, { method: "POST", token: first.token });
  await error(`${wait}/me`, { token: third.token }, 404, "not_found");
  const next = await page("/me/orders", third.token);
  expect(next.items).toMatchObject([{ status: "pending" }]);
  await ok(`/orders/${next.items[0].id}/cancel`, { method: "POST", token: third.token });
  expect((await ok(publicPath)).body.ticket_types).toMatchObject([{ remaining: 1 }]);
});

test("check-in admits once, distinguishes void tickets, and hides codes from other events", async () => {
  const { owner, org, tt, path, publicPath } = await setup();
  const buyer = await register("checkin-buyer");
  const staff = await register("scanner");
  const outsider = await register("scanner-outsider");
  await addMember(org.path, owner.token, staff.email, "staff");
  const purchase = await order(publicPath, buyer.token, tt.id, 2);
  const { body } = await pay(purchase.path, buyer.token);
  const [admit, voided] = body.tickets;
  const check = (code: string, token = staff.token) => ({ method: "POST", token, json: { code } });
  const checkPath = `${path}/check-in`;
  const other = await createEvent(org.path, owner.token);
  await error(checkPath, check(admit.code, outsider.token), 404, "not_found");
  await error(`${other.path}/check-in`, check(admit.code), 404, "not_found");
  await error(checkPath, check(randomUUID()), 404, "not_found");
  const scans = await Promise.all([http(checkPath, check(admit.code)), http(checkPath, check(admit.code))]);
  expect(scans.map((scan) => scan.status).sort()).toEqual([200, 409]);
  expect(scans.find((scan) => scan.status === 200)?.body.ticket).toMatchObject({
    id: admit.id, status: "checked_in", checked_in_at: expect.stringMatching(/Z$/),
  });
  expect(scans.find((scan) => scan.status === 409)?.body.error.code).toBe("already_checked_in");
  const refund = (id: string) => ({
    method: "POST", token: owner.token, key: randomUUID(), json: { ticket_ids: [id] },
  });
  const refundPath = `${org.path}${purchase.path}/refunds`;
  await error(refundPath, refund(admit.id), 409, "ticket_checked_in");
  await ok(refundPath, refund(voided.id), 201);
  await error(checkPath, check(voided.code), 409, "ticket_void");
});

test("cancelling an event cancels holds, refunds checked-in tickets and does not promote its waitlist", async () => {
  const { owner, org, tt, path, publicPath } = await setup({ quantity: 2 });
  const buyer = await register("cancel-buyer");
  const waiter = await register("cancel-waiter");
  const purchase = await order(publicPath, buyer.token, tt.id);
  const { body } = await pay(purchase.path, buyer.token);
  await ok(`${path}/check-in`, { method: "POST", token: owner.token, json: { code: body.tickets[0].code } });
  const held = await order(publicPath, buyer.token, tt.id);
  const wait = `${publicPath}/ticket-types/${tt.id}/waitlist`;
  await ok(wait, { method: "POST", token: waiter.token }, 201);
  await ok(`${path}/cancel`, { method: "POST", token: owner.token });
  const refunded = await ok(purchase.path, { token: buyer.token });
  expect(refunded.body).toMatchObject({ order: { status: "refunded" }, tickets: [{ status: "void" }] });
  expect((await ok(held.path, { token: buyer.token })).body.order.status).toBe("cancelled");
  expect((await page("/me/orders", waiter.token)).items).toEqual([]);
  await error(`${wait}/me`, { token: waiter.token }, 404, "not_found");
  await error(wait, { method: "POST", token: waiter.token }, 404, "not_found");
  await error(`${publicPath}/orders`, orderRequest(buyer.token, [line(tt.id, 1)]), 404, "not_found");
  expect((await page(`${org.path}/ledger`, owner.token)).summary).toEqual({
    gross_cents: 1250, refunded_cents: 1250, net_cents: 0, fees_cents: 0, tax_cents: 0,
  });
});

test("CSV import keeps valid rows, caps capacity and size, and exports safe attendee data", async () => {
  const { owner, org, tt, path } = await setup({ quantity: 2 });
  const staff = await register("csv-staff");
  const outsider = await register("csv-outsider");
  await addMember(org.path, owner.token, staff.email, "staff");
  const attendees = `${path}/attendees`;
  const importPath = `${attendees}/import`;
  const csv = "email,name,ticket_type\n";
  const input = (rows: string) => ({
    method: "POST", token: staff.token, form: upload(csv + rows, "attendees.csv", "text/csv"),
  });
  const email = `qa-${runId}@example.com`;
  await error(attendees, { token: outsider.token }, 404, "not_found");
  const imported = await ok(importPath, input(`${email},=1+1,${tt.name}\nnot-email,Bad,Unknown\n`));
  expect(imported.body).toMatchObject({ imported: 1, errors: [{ row: 2, reason: expect.stringMatching(/\S/) }] });
  expect((await page(`${attendees}?q=${encodeURIComponent(email.toUpperCase())}`, staff.token)).items).toHaveLength(1);
  expect((await page(`${attendees}?q=${encodeURIComponent("=1+")}`, staff.token)).items).toHaveLength(1);
  for (const literal of ["%", "_"]) {
    expect((await page(`${attendees}?q=${encodeURIComponent(literal)}`, staff.token)).items).toEqual([]);
  }
  await pageErrors(attendees, staff.token);
  await error(importPath, input(`more-${email},More,${tt.name}\nother-${email},Other,${tt.name}\n`), 409, "sold_out");
  expect((await page(attendees, staff.token)).items).toHaveLength(1);
  await error(importPath, input("x".repeat(1_048_577)), 413, "payload_too_large");
  await error(importPath, input(Array.from({ length: 1001 }, (_, index) =>
    `row-${index}@example.com,Name,${tt.name}\n`,
  ).join("")), 413, "payload_too_large");
  const exported = await ok(`${attendees}.csv`, { token: staff.token, format: "csv" });
  expect(exported.contentType).toMatch(/^text\/csv\b/i);
  const [header, row] = exported.text.trimEnd().split(/\r?\n/);
  expect(header.replaceAll('"', "")).toBe("ticket_id,email,name,ticket_type,seat,status,checked_in_at");
  expect(row).toContain(email);
  expect(row).not.toMatch(/,"?=1\+1(?:"|,)/);
  expect((await page(`${org.path}/ledger`, owner.token)).items).toEqual([]);
});

test("cover uploads validate bytes and size, and public downloads require publication", async () => {
  const { owner, path, publicPath } = await setup();
  const staff = await register("cover-staff");
  const orgPath = path.split("/events/")[0];
  await addMember(orgPath, owner.token, staff.email, "staff");
  const png = new Uint8Array(Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBRsAAAAASUVORK5CYII=",
    "base64",
  ));
  const cover = `${path}/cover`;
  const publicCover = `${publicPath}/cover`;
  const put = { method: "PUT", token: staff.token };
  await error(publicCover, {}, 404, "not_found");
  await error(cover, { ...put, form: upload("not a PNG", "cover.png", "image/png") }, 400, "unsupported_media_type");
  await error(cover, { ...put, form: upload(new Uint8Array(5_242_881), "cover.png") }, 413, "payload_too_large");
  const uploaded = await ok(cover, { ...put, form: upload(png, "cover.txt", "text/plain") });
  expect(uploaded.body.cover_url).toMatch(/\/api\/events\/[^/]+\/cover$/);
  expect((await ok(publicPath)).body.event.cover_url).toBe(uploaded.body.cover_url);
  const downloaded = await ok(publicCover, { format: "image" });
  expect(downloaded.contentType).toMatch(/^image\/png\b/i);
  expect(downloaded.bytes).toEqual(Buffer.from(png));
  await ok(`${path}/cancel`, { method: "POST", token: owner.token });
  await error(publicCover, {}, 404, "not_found");
});

test("webhook management is owner-only and exposes a secret just once", async () => {
  const owner = await register("webhook-owner");
  const staff = await register("webhook-staff");
  const outsider = await register("webhook-outsider");
  const org = await organization(owner.token);
  const other = await organization(outsider.token);
  await addMember(org.path, owner.token, staff.email, "staff");
  const hooks = `${org.path}/webhooks`;
  const subscribe = (url: string, events = ["order.paid"], token = owner.token) => ({
    method: "POST", token, json: { url, events },
  });
  await error(hooks, subscribe("ftp://example.com"), 400, "validation_error");
  await error(hooks, subscribe("https://example.com", ["not.an.event"]), 400, "validation_error");
  await error(hooks, subscribe("http://127.0.0.1:9/"), 400, "validation_error");
  await error(hooks, subscribe("https://example.com", ["order.paid"], staff.token), 403, "forbidden");
  await error(hooks, { token: outsider.token }, 404, "not_found");
  // No events are triggered in this test. A public IP keeps registration independent of DNS.
  const { body } = await ok(hooks, subscribe("https://1.1.1.1/gatehouse-qa"), 201);
  expect(body.secret).toMatch(/.+/);
  expect(body.webhook.id).toMatch(/.+/);
  const hook = `${hooks}/${body.webhook.id}`;
  const deliveries = `${hook}/deliveries`;
  const list = await page(hooks, owner.token);
  expect(list.items).toMatchObject([{ id: body.webhook.id }]);
  expect(JSON.stringify(list).includes(body.secret)).toBe(false);
  expect((await page(deliveries, owner.token)).items).toEqual([]);
  await pageErrors(hooks, owner.token);
  await pageErrors(deliveries, owner.token);
  await error(deliveries, { token: staff.token }, 404, "not_found");
  await error(`${other.path}/webhooks/${body.webhook.id}/deliveries`, { token: outsider.token }, 404, "not_found");
  await ok(hook, { method: "DELETE", token: owner.token }, 204);
  await error(deliveries, { token: owner.token }, 404, "not_found");
});

const webhookEndpoint = process.env.QA_WEBHOOK_URL;
if (webhookEndpoint) {
  test("webhook delivery signs raw bytes and retries with the same event ID", async () => {
    const endpoint = new URL(webhookEndpoint);
    const attempts: { raw: string; timestamp: string; signature: string; path: string; method: string }[] = [];
    const receiver = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      attempts.push({
        raw: Buffer.concat(chunks).toString("utf8"),
        timestamp: String(request.headers["x-gatehouse-timestamp"] ?? ""),
        signature: String(request.headers["x-gatehouse-signature"] ?? ""),
        path: request.url ?? "",
        method: request.method ?? "",
      });
      response.writeHead(attempts.length === 1 ? 503 : 204).end();
    });
    receiver.listen(Number(endpoint.port), endpoint.hostname);
    await once(receiver, "listening");
    try {
      const { owner, org, tt, publicPath } = await setup();
      const buyer = await register("webhook-buyer");
      const { body } = await ok(`${org.path}/webhooks`, {
        method: "POST", token: owner.token, json: { url: endpoint.href, events: ["order.paid"] },
      }, 201);
      const purchase = await order(publicPath, buyer.token, tt.id);
      const paid = await pay(purchase.path, buyer.token);
      const deliveries = `${org.path}/webhooks/${body.webhook.id}/deliveries`;
      await expect.poll(async () => (await page(deliveries, owner.token)).items.map(
        (entry: { status_code: number | null }) => entry.status_code,
      ), { timeout: 12_000, interval: 200 }).toEqual([503, 204]);
      expect(attempts).toHaveLength(2);
      const ids = attempts.map(({ path, method, raw, timestamp, signature }) => {
        expect(path).toBe(endpoint.pathname);
        expect(method).toBe("POST");
        expect(timestamp).toMatch(/^\d+$/);
        expect(signature).toBe(`sha256=${createHmac("sha256", body.secret).update(`${timestamp}.${raw}`).digest("hex")}`);
        const event = JSON.parse(raw);
        expect(event).toMatchObject({
          id: expect.stringMatching(/.+/), type: "order.paid",
          created_at: expect.stringMatching(/Z$/), data: { order: { id: purchase.order.id } },
        });
        expect(paid.body.tickets.some((ticket: { code: string }) => raw.includes(ticket.code))).toBe(false);
        inspectJson(event, "webhook payload");
        return event.id;
      });
      expect(new Set(ids).size).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => receiver.close((error) => error ? reject(error) : resolve()));
    }
  });
}
