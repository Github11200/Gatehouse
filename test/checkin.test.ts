import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { addMember, buyTickets, createEvent, createOrg, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
let setup: Awaited<ReturnType<typeof setupEvent>>;
let staff: Awaited<ReturnType<typeof addMember>>;
let path: string;

beforeAll(async () => {
  t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: "127.0.0.1" });
  setup = await setupEvent(t);
  staff = await addMember(t, setup.owner.token, setup.orgId, "staff");
  path = `/api/orgs/${setup.orgId}/events/${setup.eventId}/check-in`;
});
afterAll(async () => { await t?.close(); });

it("allows only one of ten staff scans and emits one webhook without the code", async () => {
  const received: unknown[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing webhook receiver address");
  const hook = await t.api("POST", `/api/orgs/${setup.orgId}/webhooks`, {
    token: setup.owner.token,
    body: { url: `http://127.0.0.1:${address.port}/check-in`, events: ["ticket.checked_in"] },
  });
  expect(hook.status).toBe(201);
  const buyer = await register(t);
  const { tickets: [ticket] } = await buyTickets(t, buyer.token, setup.eventId, setup.ticketTypes[0].id);
  const scans = await Promise.all(Array.from({ length: 10 }, () => t.api("POST", path, {
    token: staff.token, body: { code: ticket.code },
  })));
  const successful = scans.filter((r) => r.status === 200);
  expect(successful).toHaveLength(1);
  expect(successful[0]!.body.ticket).toMatchObject({ id: ticket.id, status: "checked_in", checked_in_at: expect.any(String) });
  for (const r of scans.filter((r) => r.status !== 200)) {
    expect(r).toMatchObject({ status: 409, body: { error: { code: "already_checked_in" } } });
  }
  await expect.poll(() => received).toHaveLength(1);
  expect(received[0]).toMatchObject({ type: "ticket.checked_in", data: { ticket: { id: ticket.id, status: "checked_in" } } });
  expect(received[0]).not.toHaveProperty("data.ticket.code");
});

it("returns 404 for unknown and other-event codes and 409 for a void ticket", async () => {
  const other = await createEvent(t, setup.owner.token, setup.orgId);
  const otherPath = `/api/orgs/${setup.orgId}/events/${other.eventId}`;
  const buyer = await register(t);
  const { tickets: [ticket] } = await buyTickets(t, buyer.token, other.eventId, other.ticketTypes[0].id);
  for (const code of [ticket.code, "unknown-code"]) {
    expect(await t.api("POST", path, { token: staff.token, body: { code } })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
  }
  expect((await t.api("POST", `${otherPath}/cancel`, { token: setup.owner.token })).status).toBe(200);
  expect(await t.api("POST", `${otherPath}/check-in`, {
    token: staff.token, body: { code: ticket.code },
  })).toMatchObject({ status: 409, body: { error: { code: "ticket_void" } } });
});

it("checks user, membership and nested ownership before validating the code", async () => {
  const outsider = await register(t);
  const otherOrg = await createOrg(t, outsider.token);
  expect(await t.api("POST", path, { body: "{bad json" })).toMatchObject({ status: 401, body: { error: { code: "unauthenticated" } } });
  for (const target of [path, `/api/orgs/${otherOrg}/events/${setup.eventId}/check-in`]) {
    expect(await t.api("POST", target, { token: outsider.token, body: "{bad json" })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
  }
  for (const body of ["{bad json", { code: 123 }, { code: "\0" }]) {
    expect(await t.api("POST", path, { token: staff.token, body })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  }
});
