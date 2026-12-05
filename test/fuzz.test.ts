import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, buyTickets, createEvent, setupEvent } from "./fixtures.js";
import { register, type TestApp } from "./helpers.js";

const configuredBase = process.env["BASE_URL"];
const liveUrl = (/^https?:\/\//i.test(configuredBase ?? "") ? configuredBase! : "http://localhost:8080").replace(/\/+$/, "");
const healthProbe = await fetch(`${liveUrl}/api/health`, { signal: AbortSignal.timeout(1500) })
  .then((r) => r.status === 200)
  .catch((error) => String(error));
const reachable = healthProbe === true;

const loadPayloads = async (name: string) => (await readFile(new URL(`./fuzz-payloads/${name}`, import.meta.url), "utf8"))
  .split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
const payloads = [
  ...await loadPayloads("sqli.txt"),
  ...await loadPayloads("xss.txt"),
  ...await loadPayloads("command-injection.txt"),
  ...await loadPayloads("auth-bypass.txt"),
];
const authPayloads = await loadPayloads("auth-bypass.txt");
const allowedErrors = new Set([400, 401, 402, 403, 404, 409, 413, 429]);
const sqlError = /\b(?:SQLSTATE|syntax error at or near|unterminated quoted string|relation .* does not exist|duplicate key value violates|postgres(?:ql)? error)\b/i;
const hasUnescapedDanger = (value: string) => /[<>"']/.test(value);

interface Response {
  status: number;
  body: any;
  headers: Headers;
}

interface RequestOptions {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

function makeLiveApp(): TestApp {
  const api: TestApp["api"] = async (method, path, opts: RequestOptions = {}) => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] ??= "application/json";
      body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }
    const res = await fetch(liveUrl + path, { method, headers, body });
    const text = await res.text();
    let parsed: any = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* retain non-JSON response for diagnostics */ }
    return { status: res.status, body: parsed, headers: res.headers };
  };
  return { url: liveUrl, api } as TestApp;
}

function safeRequest(method: string, path: string, opts: RequestOptions = {}) {
  const headers = { ...opts.headers };
  if (opts.token) headers.authorization = "Bearer <generated-test-token>";
  if (headers.authorization && /Bearer\s+[^<]/i.test(headers.authorization)) {
    headers.authorization = "Bearer <fuzz-payload>";
  }
  return { method, path, headers, body: opts.body };
}

function setAtPath(source: any, path: string, value: unknown): any {
  const copy = structuredClone(source);
  const parts = path.split(".");
  let node = copy;
  for (const part of parts.slice(0, -1)) node = node[part];
  node[parts.at(-1)!] = value;
  return copy;
}

function encodePathValue(value: string) {
  return encodeURIComponent(value);
}

const csvCell = (value: string) => `"${value.replaceAll('"', '""')}"`;

describe.skipIf(!reachable)("live API security fuzz", () => {
  let t: TestApp;
  let owner: Awaited<ReturnType<typeof register>>;
  let staff: Awaited<ReturnType<typeof register>>;
  let buyer: Awaited<ReturnType<typeof register>>;
  let orgId: string;
  let eventId: string;
  let draftId: string;
  let ticketTypeId: string;
  let pendingOrderId: string;
  let paid: Awaited<ReturnType<typeof buyTickets>>;
  let refundTickets: Awaited<ReturnType<typeof buyTickets>>;
  let webhookId: string;

  beforeAll(async () => {
    t = makeLiveApp();
    const fixture = await setupEvent(t, [{ name: "GA", quantity: 1_000_000, max_per_order: 100 }]);
    owner = fixture.owner;
    orgId = fixture.orgId;
    eventId = fixture.eventId;
    ticketTypeId = fixture.ticketTypes[0]!.id;
    staff = await addMember(t, owner.token, orgId, "staff");
    buyer = await register(t, "Fuzz Buyer");
    const draft = await createEvent(t, owner.token, orgId, [{ name: "Draft GA" }], false);
    draftId = draft.eventId;
    const pending = await t.api("POST", `/api/events/${eventId}/orders`, {
      token: buyer.token,
      body: { items: [{ ticket_type_id: ticketTypeId, quantity: 1 }] },
      headers: { "idempotency-key": "fuzz-pending-order" },
    });
    pendingOrderId = pending.body.order.id;
    paid = await buyTickets(t, buyer.token, eventId, ticketTypeId, 1);
    refundTickets = await buyTickets(t, buyer.token, eventId, ticketTypeId, 32);
    webhookId = "missing-webhook-id";
  });

  it("replays corpus values through JSON fields, path IDs, queries, headers and multipart input", async () => {
    const findings: { rule: string; request: unknown; response: unknown }[] = [];
    let totalProbes = 0;
    let failedProbes = 0;
    const probe = async (
      method: string,
      path: string,
      opts: RequestOptions,
      payload: string,
      authBypass = false,
    ) => {
      totalProbes++;
      const before = findings.length;
      let response: Response;
      try {
        response = await t.api(method, path, opts);
      } catch (error) {
        failedProbes++;
        findings.push({
          rule: "request threw instead of returning a spec response",
          request: safeRequest(method, path, opts),
          response: String(error),
        });
        return;
      }
      const request = safeRequest(method, path, opts);
      const responseBody = typeof response.body === "string" ? response.body : JSON.stringify(response.body);
      const add = (rule: string) => findings.push({ rule, request, response: { status: response.status, body: response.body } });
      if (!(response.status >= 200 && response.status < 300) && !allowedErrors.has(response.status)) add("status is not a spec 4xx or normal 2xx");
      if (!(response.status >= 200 && response.status < 300)
        && (!response.body || typeof response.body !== "object"
          || !response.body.error || typeof response.body.error.code !== "string"
          || typeof response.body.error.message !== "string")) add("non-2xx response does not use the spec error envelope");
      if (response.status >= 500) add("server error");
      if (authBypass && response.status >= 200 && response.status < 300) add("auth-bypass payload received 2xx on an authenticated route");
      if (response.status >= 400 && typeof response.body?.error?.message === "string"
        && hasUnescapedDanger(payload) && response.body.error.message.includes(payload)) add("unescaped payload echoed in error message");
      if (sqlError.test(responseBody)) add("SQL error text exposed");
      if (findings.length > before) failedProbes++;
    };

    const standardToken = owner.token;
    const standardCases: {
      method: string; path: string; body: any; field: string; token?: string; headers?: Record<string, string>;
    }[] = [
      ...["email", "password", "name"].map((field) => ({
        method: "POST", path: "/api/auth/register", field, body: { email: "fuzz-user@example.test", password: "correct-horse-battery-42", name: "Fuzz User" },
      })),
      ...["email", "password"].map((field) => ({
        method: "POST", path: "/api/auth/login", field, body: { email: owner.email, password: "correct-horse-battery-42" },
      })),
      ...["name", "slug"].map((field) => ({
        method: "POST", path: "/api/orgs", field, token: standardToken,
        body: { name: "Fuzz Org", slug: `fuzz-${Date.now().toString(36)}` },
      })),
      ...["email", "role"].map((field) => ({
        method: "POST", path: `/api/orgs/${orgId}/members`, field, token: standardToken,
        body: { email: "missing-member@example.test", role: "staff" },
      })),
      {
        method: "PATCH", path: `/api/orgs/${orgId}/members/${staff.user.id}`, field: "role", token: standardToken, body: { role: "staff" },
      },
      ...["title", "description", "timezone", "starts_at_local", "ends_at_local"].flatMap((field) => [
        {
          method: "POST", path: `/api/orgs/${orgId}/events`, field, token: standardToken,
          body: { title: "Fuzz Event", description: "A test event", timezone: "America/Toronto", starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T22:00" },
        },
        {
          method: "PATCH", path: `/api/orgs/${orgId}/events/${draftId}`, field, token: standardToken,
          body: { title: "Fuzz Draft", description: "A test event", timezone: "America/Toronto", starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T22:00" },
        },
      ]),
      ...["name", "price_cents", "quantity", "max_per_order", "sales_start", "sales_end"].flatMap((field) => [
        {
          method: "POST", path: `/api/orgs/${orgId}/events/${draftId}/ticket-types`, field, token: standardToken,
          body: { name: "Fuzz Type", price_cents: 2500, quantity: 100, max_per_order: 10 },
        },
        {
          method: "PATCH", path: `/api/orgs/${orgId}/events/${eventId}/ticket-types/${ticketTypeId}`, field, token: standardToken,
          body: { name: "GA", price_cents: 2500, quantity: 1_000_000, max_per_order: 10 },
        },
      ]),
      { method: "POST", path: `/api/events/${eventId}/orders`, field: "items", token: buyer.token, body: { items: [{ ticket_type_id: ticketTypeId, quantity: 1 }] } },
      { method: "POST", path: `/api/events/${eventId}/orders`, field: "items.0.ticket_type_id", token: buyer.token, body: { items: [{ ticket_type_id: ticketTypeId, quantity: 1 }] } },
      { method: "POST", path: `/api/events/${eventId}/orders`, field: "items.0.quantity", token: buyer.token, body: { items: [{ ticket_type_id: ticketTypeId, quantity: 1 }] } },
      { method: "POST", path: `/api/orders/${pendingOrderId}/pay`, field: "card_number", token: buyer.token, body: { card_number: "4242424242424242" } },
      { method: "POST", path: `/api/orgs/${orgId}/orders/${paid.order.id}/refunds`, field: "ticket_ids", token: standardToken, body: { ticket_ids: [paid.tickets[0]!.id] } },
      { method: "POST", path: `/api/orgs/${orgId}/webhooks`, field: "url", token: standardToken, body: { url: "https://example.com/hook", events: ["order.paid"] } },
      { method: "POST", path: `/api/orgs/${orgId}/webhooks`, field: "events", token: standardToken, body: { url: "https://example.com/hook", events: ["order.paid"] } },
      { method: "POST", path: `/api/orgs/${orgId}/events/${eventId}/check-in`, field: "code", token: standardToken, body: { code: paid.tickets[0]!.code } },
    ];

    for (const payload of payloads) {
      for (const testCase of standardCases) {
        const body = setAtPath(testCase.body, testCase.field, testCase.field === "ticket_ids" ? [payload] : payload);
        const headers = { ...testCase.headers };
        if (testCase.method === "POST" && testCase.path.endsWith("/orders")) headers["idempotency-key"] = `fuzz-${crypto.randomUUID()}`;
        if (testCase.path.endsWith("/refunds")) headers["idempotency-key"] = `fuzz-refund-${crypto.randomUUID()}`;
        await probe(testCase.method, testCase.path, { token: testCase.token, body, headers }, payload);
      }
    }

    const pathCases: { method: string; path: string; token?: string; body?: unknown }[] = [
      { method: "GET", path: "/api/orgs/{org}", token: owner.token },
      { method: "GET", path: "/api/orgs/{org}/members", token: owner.token },
      { method: "GET", path: "/api/orgs/{org}/events", token: owner.token },
      { method: "GET", path: "/api/orgs/{org}/orders", token: owner.token },
      { method: "GET", path: "/api/orgs/{org}/ledger", token: owner.token },
      { method: "GET", path: "/api/orgs/{org}/webhooks", token: owner.token },
      { method: "POST", path: "/api/orgs/{org}/events", token: owner.token, body: { title: "Path Fuzz", description: "", timezone: "America/Toronto", starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T22:00" } },
      { method: "GET", path: "/api/orgs/{org}/events/{event}", token: owner.token },
      { method: "PATCH", path: "/api/orgs/{org}/events/{event}", token: owner.token, body: { title: "Path Fuzz" } },
      { method: "POST", path: "/api/orgs/{org}/events/{event}/publish", token: owner.token },
      { method: "POST", path: "/api/orgs/{org}/events/{event}/cancel", token: owner.token },
      { method: "POST", path: "/api/orgs/{org}/events/{event}/ticket-types", token: owner.token, body: { name: "Path Fuzz" } },
      { method: "PATCH", path: "/api/orgs/{org}/events/{event}/ticket-types/{type}", token: owner.token, body: { name: "Path Fuzz" } },
      { method: "GET", path: "/api/events/{event}" },
      { method: "POST", path: "/api/events/{event}/orders", token: buyer.token, body: { items: [{ ticket_type_id: ticketTypeId, quantity: 1 }] } },
      { method: "GET", path: "/api/orders/{order}", token: buyer.token },
      { method: "POST", path: "/api/orders/{order}/pay", token: buyer.token, body: { card_number: "4242424242424242" } },
      { method: "POST", path: "/api/orders/{order}/cancel", token: buyer.token },
      { method: "POST", path: "/api/orgs/{org}/orders/{order}/refunds", token: owner.token, body: { ticket_ids: [paid.tickets[0]!.id] } },
      { method: "POST", path: "/api/events/{event}/ticket-types/{type}/waitlist", token: buyer.token },
      { method: "DELETE", path: "/api/events/{event}/ticket-types/{type}/waitlist", token: buyer.token },
      { method: "GET", path: "/api/events/{event}/ticket-types/{type}/waitlist/me", token: buyer.token },
      { method: "POST", path: "/api/orgs/{org}/events/{event}/check-in", token: staff.token, body: { code: paid.tickets[0]!.code } },
      { method: "GET", path: "/api/orgs/{org}/events/{event}/attendees", token: staff.token },
      { method: "POST", path: "/api/orgs/{org}/events/{event}/attendees/import", token: staff.token },
      { method: "GET", path: "/api/orgs/{org}/events/{event}/attendees.csv", token: staff.token },
      { method: "PUT", path: "/api/orgs/{org}/events/{event}/cover", token: staff.token },
      { method: "GET", path: "/api/events/{event}/cover" },
      { method: "POST", path: "/api/orgs/{org}/webhooks", token: owner.token, body: { url: "https://example.com/hook", events: ["order.paid"] } },
      { method: "DELETE", path: "/api/orgs/{org}/webhooks/{webhook}", token: owner.token },
      { method: "GET", path: "/api/orgs/{org}/webhooks/{webhook}/deliveries", token: owner.token },
      { method: "PATCH", path: "/api/orgs/{org}/members/{member}", token: owner.token, body: { role: "staff" } },
      { method: "DELETE", path: "/api/orgs/{org}/members/{member}", token: owner.token },
    ];
    const identifiers: Record<string, string> = {
      org: orgId, event: eventId, type: ticketTypeId, order: pendingOrderId, member: staff.user.id, webhook: webhookId,
    };
    for (const payload of payloads) {
      for (const route of pathCases) {
        for (const marker of route.path.match(/\{[^}]+\}/g) ?? []) {
          const key = marker.slice(1, -1);
          const path = route.path.replace(marker, encodePathValue(payload));
          await probe(route.method, path, { token: route.token, body: route.body }, payload);
          if (identifiers[key] === undefined) throw new Error(`Missing path fixture for ${key}`);
        }
      }
    }

    const paginated = [
      `/api/orgs?`,
      `/api/orgs/${orgId}/members?`,
      `/api/orgs/${orgId}/events?`,
      `/api/events?`,
      `/api/me/orders?`,
      `/api/me/tickets?`,
      `/api/orgs/${orgId}/orders?`,
      `/api/orgs/${orgId}/ledger?`,
      `/api/orgs/${orgId}/webhooks?`,
      `/api/orgs/${orgId}/webhooks/${webhookId}/deliveries?`,
      `/api/orgs/${orgId}/events/${eventId}/attendees?`,
    ];
    for (const payload of payloads) {
      for (const path of paginated) {
        for (const query of ["limit", "cursor"]) {
          await probe("GET", `${path}${query}=${encodeURIComponent(payload)}`, { token: owner.token }, payload);
        }
      }
      await probe("GET", `/api/events?org=${encodeURIComponent(payload)}`, {}, payload);
      await probe("GET", `/api/orgs/${orgId}/events/${eventId}/attendees?q=${encodeURIComponent(payload)}`, { token: staff.token }, payload);
    }

    for (const payload of payloads) {
      await probe("POST", `/api/events/${eventId}/orders`, {
        token: buyer.token, body: { items: [{ ticket_type_id: ticketTypeId, quantity: 1 }] },
        headers: { "idempotency-key": payload },
      }, payload);
      const remainingTicket = refundTickets.tickets.shift();
      if (remainingTicket) {
        await probe("POST", `/api/orgs/${orgId}/orders/${refundTickets.order.id}/refunds`, {
          token: owner.token, body: { ticket_ids: [remainingTicket.id] }, headers: { "idempotency-key": payload },
        }, payload);
      }
    }

    const bypassRoutes: { method: string; path: string; body?: unknown }[] = [
      { method: "POST", path: "/api/auth/logout" },
      { method: "GET", path: "/api/me" },
      { method: "POST", path: "/api/orgs", body: { name: "Auth Probe", slug: "auth-probe" } },
      { method: "GET", path: "/api/orgs" },
      { method: "GET", path: `/api/orgs/${orgId}` },
      { method: "GET", path: `/api/orgs/${orgId}/members` },
      { method: "POST", path: `/api/orgs/${orgId}/members`, body: { email: staff.email, role: "staff" } },
      { method: "PATCH", path: `/api/orgs/${orgId}/members/${staff.user.id}`, body: { role: "staff" } },
      { method: "DELETE", path: `/api/orgs/${orgId}/members/${staff.user.id}` },
      { method: "POST", path: `/api/orgs/${orgId}/events`, body: { title: "Auth Probe", description: "", timezone: "America/Toronto", starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T22:00" } },
      { method: "GET", path: `/api/orgs/${orgId}/events` },
      { method: "GET", path: `/api/orgs/${orgId}/events/${eventId}` },
      { method: "PATCH", path: `/api/orgs/${orgId}/events/${draftId}`, body: { title: "Auth Probe" } },
      { method: "POST", path: `/api/orgs/${orgId}/events/${draftId}/publish` },
      { method: "POST", path: `/api/orgs/${orgId}/events/${draftId}/cancel` },
      { method: "POST", path: `/api/orgs/${orgId}/events/${draftId}/ticket-types`, body: { name: "Auth Probe" } },
      { method: "PATCH", path: `/api/orgs/${orgId}/events/${eventId}/ticket-types/${ticketTypeId}`, body: { name: "Auth Probe" } },
      { method: "POST", path: `/api/events/${eventId}/orders`, body: { items: [{ ticket_type_id: ticketTypeId, quantity: 1 }] } },
      { method: "POST", path: `/api/orders/${pendingOrderId}/pay`, body: { card_number: "4242424242424242" } },
      { method: "POST", path: `/api/orders/${pendingOrderId}/cancel` },
      { method: "GET", path: `/api/orders/${pendingOrderId}` },
      { method: "GET", path: "/api/me/orders" },
      { method: "GET", path: "/api/me/tickets" },
      { method: "GET", path: `/api/orgs/${orgId}/orders` },
      { method: "POST", path: `/api/orgs/${orgId}/orders/${paid.order.id}/refunds`, body: { ticket_ids: [paid.tickets[0]!.id] } },
      { method: "GET", path: `/api/orgs/${orgId}/ledger` },
      { method: "POST", path: `/api/events/${eventId}/ticket-types/${ticketTypeId}/waitlist` },
      { method: "DELETE", path: `/api/events/${eventId}/ticket-types/${ticketTypeId}/waitlist` },
      { method: "GET", path: `/api/events/${eventId}/ticket-types/${ticketTypeId}/waitlist/me` },
      { method: "POST", path: `/api/orgs/${orgId}/events/${eventId}/check-in`, body: { code: paid.tickets[0]!.code } },
      { method: "GET", path: `/api/orgs/${orgId}/events/${eventId}/attendees` },
      { method: "POST", path: `/api/orgs/${orgId}/events/${eventId}/attendees/import` },
      { method: "GET", path: `/api/orgs/${orgId}/events/${eventId}/attendees.csv` },
      { method: "PUT", path: `/api/orgs/${orgId}/events/${eventId}/cover` },
      { method: "POST", path: `/api/orgs/${orgId}/webhooks`, body: { url: "https://example.com/hook", events: ["order.paid"] } },
      { method: "GET", path: `/api/orgs/${orgId}/webhooks` },
      { method: "DELETE", path: `/api/orgs/${orgId}/webhooks/${webhookId}` },
      { method: "GET", path: `/api/orgs/${orgId}/webhooks/${webhookId}/deliveries` },
    ];
    for (const payload of authPayloads) {
      for (const route of bypassRoutes) {
        const opts = { body: route.body, headers: { authorization: `Bearer ${payload}` } };
        await probe(route.method, route.path, opts, payload, true);
      }
    }

    const multipartProbe = async (method: string, path: string, filename: string, contentType: string, contents: Buffer, payload: string) => {
      totalProbes++;
      const before = findings.length;
      const boundary = "GatehouseFuzzBoundary";
      const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`);
      const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
      const body = Buffer.concat([prefix, contents, suffix]);
      const headers = { authorization: `Bearer ${staff.token}`, "content-type": `multipart/form-data; boundary=${boundary}` };
      const request = { ...safeRequest(method, path, { headers }), body: { filename, contentType, contents: contents.toString("utf8") } };
      try {
        const res = await fetch(liveUrl + path, { method, headers, body });
        const text = await res.text();
        let responseBody: any = text;
        try { responseBody = text ? JSON.parse(text) : null; } catch { /* retain non-JSON response */ }
        const response = { status: res.status, body: responseBody };
        const add = (rule: string) => findings.push({ rule, request, response });
        if (!(res.status >= 200 && res.status < 300) && !allowedErrors.has(res.status)) add("multipart status is not a spec 4xx or normal 2xx");
        if (!(res.status >= 200 && res.status < 300)
          && (!responseBody || typeof responseBody !== "object" || !responseBody.error
            || typeof responseBody.error.code !== "string" || typeof responseBody.error.message !== "string")) add("multipart error envelope is invalid");
        if (res.status >= 500) add("multipart request caused a server error");
        if (res.status >= 400 && typeof responseBody?.error?.message === "string"
          && hasUnescapedDanger(payload) && responseBody.error.message.includes(payload)) add("unescaped payload echoed in multipart error message");
        if (sqlError.test(JSON.stringify(responseBody))) add("SQL error text exposed");
      } catch (error) {
        failedProbes++;
        findings.push({ rule: "multipart request threw instead of returning a spec response", request, response: String(error) });
        return;
      }
      if (findings.length > before) failedProbes++;
    };

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR9sAAAAASUVORK5CYII=", "base64");
    for (const payload of payloads) {
      const csvRows = [
        ["email", "name", "ticket_type"],
        ["csv-fuzz@example.test", "Safe Name", "GA"],
      ];
      for (const column of [0, 1, 2]) {
        const row = [...csvRows[1]!];
        row[column] = payload;
        const csv = `${csvRows[0]!.join(",")}\r\n${row.map(csvCell).join(",")}`;
        await multipartProbe("POST", `/api/orgs/${orgId}/events/${eventId}/attendees/import`, `fuzz-${Date.now()}.csv`, "text/csv", Buffer.from(csv), payload);
      }
      const cleanCsv = Buffer.from("email,name,ticket_type\r\ncsv-name-fuzz@example.test,Safe Name,GA");
      await multipartProbe("POST", `/api/orgs/${orgId}/events/${eventId}/attendees/import`, payload, "text/csv", cleanCsv, payload);
      await multipartProbe("PUT", `/api/orgs/${orgId}/events/${eventId}/cover`, payload, "image/png", png, payload);
    }

    console.log(`FUZZ_RESULTS ${JSON.stringify({ passed: totalProbes - failedProbes, total: totalProbes, failures: failedProbes })}`);
    expect(findings, JSON.stringify(findings, null, 2)).toEqual([]);
  });
});
