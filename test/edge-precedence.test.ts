import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, buyTickets, CARD_OK, createEvent, createOrg, order, setupEvent } from "./fixtures.js";
import { register, startTestApp, uniqueEmail, type TestApp } from "./helpers.js";

// SPEC: "When a request has several problems, return the first that applies in this order: 401, 404, 403, 400, then 409."
// Plus: malformed input on every route is a 4xx with the {error:{code,message}} envelope, never a 500.

let t: TestApp;
beforeAll(async () => { t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: "127.0.0.1" }); });
afterAll(async () => { await t?.close(); });

type Res = Awaited<ReturnType<TestApp["api"]>>;
const MISSING = "does-not-exist";

function expectError(res: Res, status: number, code: string, label = "") {
  expect({ status: res.status, code: res.body?.error?.code }, label).toEqual({ status, code });
  expect(typeof res.body.error.message, label).toBe("string");
}

// Owner, staff, staff on a team that does not cover the event, an outsider with their own org,
// a buyer with a paid order, and the event (on team "covered") it all hangs off.
async function world() {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 50 }]);
  const staff = await addMember(t, owner.token, orgId, "staff");
  const fenced = await addMember(t, owner.token, orgId, "staff");
  const outsider = await register(t, "Outsider");
  const otherOrg = await createOrg(t, outsider.token);
  const covered = await t.api("POST", `/api/orgs/${orgId}/teams`, { token: owner.token, body: { name: "Covered" } });
  const fence = await t.api("POST", `/api/orgs/${orgId}/teams`, { token: owner.token, body: { name: "Fence" } });
  expect([covered.status, fence.status]).toEqual([201, 201]);
  expect((await t.api("POST", `/api/orgs/${orgId}/teams/${fence.body.team.id}/members`, {
    token: owner.token, body: { user_id: fenced.user.id, role: "lead" },
  })).status).toBe(201);
  expect((await t.api("PATCH", `/api/orgs/${orgId}/events/${eventId}`, {
    token: owner.token, body: { team_id: covered.body.team.id },
  })).status).toBe(200);
  const buyer = await register(t, "Buyer");
  const paid = await buyTickets(t, buyer.token, eventId, tt.id, 2);
  const org = `/api/orgs/${orgId}`;
  const event = `${org}/events/${eventId}`;
  return { owner, orgId, eventId, tt, staff, fenced, outsider, otherOrg, buyer, paid, org, event, teamId: covered.body.team.id as string };
}

describe("error precedence 401 > 404 > 403 > 400 > 409", () => {
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => { w = await world(); });

  it("returns 401 before 404 when the token is missing or forged and every id is unknown, on every module", async () => {
    const routes: [string, string][] = [
      ["GET", `/api/orgs/${MISSING}`], ["PATCH", `/api/orgs/${MISSING}/members/${MISSING}`],
      ["DELETE", `/api/orgs/${MISSING}/members/${MISSING}`], ["PATCH", `/api/orgs/${MISSING}/events/${MISSING}`],
      ["POST", `/api/orgs/${MISSING}/events/${MISSING}/ticket-types`], ["POST", `/api/orders/${MISSING}/pay`],
      ["POST", `/api/orders/${MISSING}/cancel`], ["GET", `/api/orders/${MISSING}`],
      ["POST", `/api/orgs/${MISSING}/orders/${MISSING}/refunds`], ["GET", `/api/orgs/${MISSING}/ledger`],
      ["POST", `/api/orgs/${MISSING}/events/${MISSING}/check-in`], ["POST", `/api/orgs/${MISSING}/events/${MISSING}/attendees/import`],
      ["PUT", `/api/orgs/${MISSING}/events/${MISSING}/cover`], ["POST", `/api/orgs/${MISSING}/webhooks`],
      ["DELETE", `/api/orgs/${MISSING}/webhooks/${MISSING}`], ["POST", `/api/orgs/${MISSING}/teams`],
      ["PATCH", `/api/orgs/${MISSING}/teams/${MISSING}`], ["POST", `/api/orgs/${MISSING}/events/${MISSING}/promo-codes`],
      ["PATCH", `/api/orgs/${MISSING}/events/${MISSING}/promo-codes/${MISSING}`], ["POST", `/api/tickets/${MISSING}/transfer`],
      ["GET", `/api/tickets/${MISSING}`], ["POST", `/api/events/${MISSING}/orders`],
      ["POST", `/api/events/${MISSING}/ticket-types/${MISSING}/waitlist`],
    ];
    for (const [method, path] of routes) {
      const body = method === "GET" ? undefined : { bogus: 1 };
      expectError(await t.api(method, path, { body }), 401, "unauthenticated", `${method} ${path}`);
      expectError(await t.api(method, path, { token: "forged-token", body: method === "GET" ? undefined : "{" }), 401, "unauthenticated", `${method} ${path} forged`);
    }
  });

  it.each([101, 5000, 12000])("over-long path ids (%i chars) use normal auth and resource precedence", async (length) => {
    const id = "x".repeat(length);
    expectError(await t.api("GET", `/api/tickets/${id}`), 401, "unauthenticated");
    expectError(await t.api("GET", `/api/tickets/${id}`, { token: w.buyer.token }), 404, "not_found");
    expectError(await t.api("GET", `/api/events/${id}`), 404, "not_found");
    expectError(await t.api("GET", `/api/events/${id}`, { token: w.buyer.token }), 404, "not_found");
  });

  it("orgs/members: outsider 404 > staff 403 > owner 400 > 409", async () => {
    const path = `${w.org}/members`;
    expectError(await t.api("POST", path, { token: w.outsider.token, body: { email: 5 } }), 404, "not_found");
    expectError(await t.api("POST", path, { token: w.staff.token, body: { email: 5 } }), 403, "forbidden");
    // Existing member + bad role: 400 beats already_member.
    expectError(await t.api("POST", path, { token: w.owner.token, body: { email: w.staff.email, role: "king" } }), 400, "validation_error");
    expectError(await t.api("POST", path, { token: w.owner.token, body: { email: w.staff.email, role: "staff" } }), 409, "already_member");
    // Demoting the last owner with a bad body: 400, not last_owner.
    const self = `${path}/${w.owner.user.id}`;
    expectError(await t.api("PATCH", self, { token: w.staff.token, body: { role: "king" } }), 403, "forbidden");
    expectError(await t.api("PATCH", self, { token: w.owner.token, body: { role: "king" } }), 400, "validation_error");
    expectError(await t.api("PATCH", self, { token: w.owner.token, body: { role: "staff" } }), 409, "last_owner");
    expectError(await t.api("PATCH", `${path}/${MISSING}`, { token: w.staff.token, body: { role: "king" } }), 404, "not_found");
  });

  it("orgs create and register: 400 beats slug_taken / email_taken", async () => {
    const slug = `prec-${Date.now()}`;
    expect((await t.api("POST", "/api/orgs", { token: w.owner.token, body: { name: "A", slug } })).status).toBe(201);
    expectError(await t.api("POST", "/api/orgs", { token: w.owner.token, body: { name: 7, slug } }), 400, "validation_error");
    expectError(await t.api("POST", "/api/orgs", { token: w.owner.token, body: { name: "B", slug } }), 409, "slug_taken");
    expectError(await t.api("POST", "/api/auth/register", { body: { email: w.owner.email, password: "short", name: "x" } }), 400, "validation_error");
  });

  it("events: cross-tenant and uncovered-team are 404; owner + bad body on a cancelled event is 400 not 409", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const outsider = await register(t);
    const otherOrg = await createOrg(t, outsider.token);
    const path = `/api/orgs/${orgId}/events/${eventId}`;
    expectError(await t.api("PATCH", `/api/orgs/${otherOrg}/events/${eventId}`, { token: outsider.token, body: { title: 5 } }), 404, "not_found");
    expectError(await t.api("PATCH", `${w.event}`, { token: w.fenced.token, body: { title: 5 } }), 404, "not_found");
    expectError(await t.api("POST", `${w.event}/cancel`, { token: w.fenced.token }), 404, "not_found");
    expect((await t.api("POST", `${path}/cancel`, { token: owner.token })).status).toBe(200);
    expectError(await t.api("PATCH", path, { token: owner.token, body: { title: 5 } }), 400, "validation_error");
    expectError(await t.api("PATCH", path, { token: owner.token, body: { starts_at_local: "nope" } }), 400, "validation_error");
    expectError(await t.api("POST", `${path}/publish`, { token: owner.token, body: { extra: true } }), 400, "validation_error");
    expectError(await t.api("POST", `${path}/cancel`, { token: owner.token, body: { extra: true } }), 400, "validation_error");
  });

  it("ticket types: uncovered staff 404 before 400; bad body on a cancelled event is 400; quantity_below_sold only for a valid body", async () => {
    expectError(await t.api("POST", `${w.event}/ticket-types`, { token: w.fenced.token, body: { name: 5 } }), 404, "not_found");
    expectError(await t.api("PATCH", `${w.event}/ticket-types/${w.tt.id}`, { token: w.fenced.token, body: { name: 5 } }), 404, "not_found");
    expectError(await t.api("PATCH", `${w.event}/ticket-types/${MISSING}`, { token: w.staff.token, body: { name: 5 } }), 404, "not_found");
    expectError(await t.api("PATCH", `${w.event}/ticket-types/${w.tt.id}`, { token: w.staff.token, body: { quantity: 0, price_cents: -1 } }), 400, "validation_error");
    expectError(await t.api("PATCH", `${w.event}/ticket-types/${w.tt.id}`, { token: w.staff.token, body: { quantity: 1 } }), 409, "quantity_below_sold");
    const { owner, orgId, eventId } = await setupEvent(t);
    const path = `/api/orgs/${orgId}/events/${eventId}`;
    expect((await t.api("POST", `${path}/cancel`, { token: owner.token })).status).toBe(200);
    expectError(await t.api("POST", `${path}/ticket-types`, { token: owner.token, body: { name: "x", price_cents: -5, quantity: 1 } }), 400, "validation_error");
  });

  it("orders create: 404 unknown/draft/cancelled event before 400; 400 bad body before sold_out", async () => {
    const bad = { items: [{ ticket_type_id: w.tt.id, quantity: "two" }] };
    expectError(await t.api("POST", `/api/events/${MISSING}/orders`, { token: w.buyer.token, body: bad, headers: { "idempotency-key": "p1" } }), 404, "not_found");
    const draft = await createEvent(t, w.owner.token, w.orgId, [{}], false);
    expectError(await t.api("POST", `/api/events/${draft.eventId}/orders`, { token: w.buyer.token, body: bad, headers: { "idempotency-key": "p2" } }), 404, "not_found");
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t, [{ quantity: 1 }]);
    await buyTickets(t, owner.token, eventId, tt.id, 1);
    expectError(await order(t, w.buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 0 }]), 400, "validation_error");
    expectError(await order(t, w.buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }]), 409, "sold_out");
    expect((await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/cancel`, { token: owner.token })).status).toBe(200);
    // SPEC: "A draft, cancelled or unknown event returns 404."
    expectError(await order(t, w.buyer.token, eventId, [{ ticket_type_id: tt.id, quantity: -1 }]), 404, "not_found");
  });

  it.each(["unknown", "inactive", "future", "expired", "not applicable"])("orders create: %s promo (400) outranks sold_out (409)", async (kind) => {
    const { owner, orgId, eventId, ticketTypes: [tt, other] } = await setupEvent(t, [{ quantity: 1 }, {}]);
    await buyTickets(t, owner.token, eventId, tt.id);
    if (kind !== "unknown") {
      const promo = await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/promo-codes`, {
        token: owner.token, body: {
          code: "BAD-PROMO", discount_type: "percent", discount_value: 10,
          ...(kind === "inactive" ? { active: false } : {}),
          ...(kind === "future" ? { starts_at: "2090-01-01T00:00:00Z" } : {}),
          ...(kind === "expired" ? { ends_at: "2000-01-01T00:00:00Z" } : {}),
          ...(kind === "not applicable" ? { ticket_type_ids: [other.id] } : {}),
        },
      });
      expect(promo.status).toBe(201);
    }
    expectError(await t.api("POST", `/api/events/${eventId}/orders`, {
      token: w.buyer.token, headers: { "idempotency-key": "bad-promo-sold-out" },
      body: { items: [{ ticket_type_id: tt.id, quantity: 1 }], promo_code: "BAD-PROMO" },
    }), 400, "invalid_promo_code");
  });

  it("orders create: invalid promo (400) outranks seat_unavailable (409)", async () => {
    const seated = await t.api("POST", `${w.event}/ticket-types`, {
      token: w.owner.token, body: { name: "Promo seats", price_cents: 100, seats: ["A1", "A2"] },
    });
    expect(seated.status).toBe(201);
    const items = [{ ticket_type_id: seated.body.ticket_type.id, seats: ["A1"] }];
    expect((await t.api("POST", `/api/events/${w.eventId}/orders`, {
      token: w.owner.token, headers: { "idempotency-key": "hold-promo-seat" }, body: { items },
    })).status).toBe(201);
    expectError(await t.api("POST", `/api/events/${w.eventId}/orders`, {
      token: w.buyer.token, headers: { "idempotency-key": "bad-promo-seat" }, body: { items, promo_code: "NOPE-NOPE" },
    }), 400, "invalid_promo_code");
  });

  it("orders create: unknown seat on a later line (400) outranks seat_unavailable on an earlier line (409)", async () => {
    const types = [];
    for (const name of ["First", "Second"]) {
      const r = await t.api("POST", `${w.event}/ticket-types`, {
        token: w.owner.token, body: { name, price_cents: 100, seats: ["A1"] },
      });
      expect(r.status).toBe(201);
      types.push(r.body.ticket_type);
    }
    types.sort((a, b) => a.id < b.id ? -1 : 1);
    expect((await t.api("POST", `/api/events/${w.eventId}/orders`, {
      token: w.owner.token, headers: { "idempotency-key": "hold-first-line" },
      body: { items: [{ ticket_type_id: types[0].id, seats: ["A1"] }] },
    })).status).toBe(201);
    expectError(await t.api("POST", `/api/events/${w.eventId}/orders`, {
      token: w.buyer.token, headers: { "idempotency-key": "unknown-later-line" },
      body: { items: [{ ticket_type_id: types[0].id, seats: ["A1"] }, { ticket_type_id: types[1].id, seats: ["ZZ9"] }] },
    }), 400, "validation_error");
  });

  it.each(["promo", "seat", "shape"])("orders create: invalid %s (400) outranks sales_closed (409)", async (kind) => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const seated = await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/ticket-types`, {
      token: owner.token, body: { name: "Closed seats", price_cents: 100, seats: ["A1"], sales_end: "2000-01-01T00:00:00Z" },
    });
    expect(seated.status).toBe(201);
    expectError(await t.api("POST", `/api/events/${eventId}/orders`, {
      token: w.buyer.token, headers: { "idempotency-key": `closed-${kind}` },
      body: {
        items: [{ ticket_type_id: seated.body.ticket_type.id, ...(kind === "shape" ? { quantity: 1 } : { seats: [kind === "seat" ? "ZZ9" : "A1"] }) }],
        ...(kind === "promo" ? { promo_code: "NOPE-NOPE" } : {}),
      },
    }), 400, kind === "promo" ? "invalid_promo_code" : "validation_error");
  });

  it.each(["already used", "exhausted"])("orders create: unknown seat (400) outranks promo %s (409)", async (kind) => {
    const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
    const path = `/api/orgs/${orgId}/events/${eventId}`;
    expect((await t.api("POST", `${path}/promo-codes`, {
      token: owner.token, body: { code: "ONE-USE", discount_type: "percent", discount_value: 10, max_redemptions: 1 },
    })).status).toBe(201);
    expect((await t.api("POST", `/api/events/${eventId}/orders`, {
      token: owner.token, headers: { "idempotency-key": "use-promo" },
      body: { items: [{ ticket_type_id: tt.id, quantity: 1 }], promo_code: "ONE-USE" },
    })).status).toBe(201);
    const seated = await t.api("POST", `${path}/ticket-types`, {
      token: owner.token, body: { name: "Unknown seat", price_cents: 100, seats: ["A1"] },
    });
    expect(seated.status).toBe(201);
    expectError(await t.api("POST", `/api/events/${eventId}/orders`, {
      token: kind === "already used" ? owner.token : w.buyer.token, headers: { "idempotency-key": "unknown-seat-used-promo" },
      body: { items: [{ ticket_type_id: seated.body.ticket_type.id, seats: ["ZZ9"] }], promo_code: "ONE-USE" },
    }), 400, "validation_error");
  });

  it("orders pay/cancel: stranger/uncovered 404 > org staff 403 > buyer 400 > invalid_order_state 409", async () => {
    const id = w.paid.order.id;
    expectError(await t.api("POST", `/api/orders/${id}/pay`, { token: w.outsider.token, body: { card_number: 5 } }), 404, "not_found");
    expectError(await t.api("POST", `/api/orders/${id}/cancel`, { token: w.outsider.token, body: { x: 1 } }), 404, "not_found");
    expectError(await t.api("POST", `/api/orders/${id}/pay`, { token: w.fenced.token, body: { card_number: 5 } }), 404, "not_found");
    // SPEC: "Owners and staff can see orders for their org's events, so paying or cancelling one that isn't theirs is a 403."
    expectError(await t.api("POST", `/api/orders/${id}/pay`, { token: w.staff.token, body: { card_number: 5 } }), 403, "forbidden");
    expectError(await t.api("POST", `/api/orders/${id}/cancel`, { token: w.owner.token, body: { x: 1 } }), 403, "forbidden");
    // Paid order: re-paying with an invalid card is 400 first, a valid card is 409.
    const badCard = await t.api("POST", `/api/orders/${id}/pay`, { token: w.buyer.token, body: { card_number: 5 } });
    expect(badCard.status).toBe(400);
    expect(["validation_error", "invalid_card"]).toContain(badCard.body.error.code);
    expectError(await t.api("POST", `/api/orders/${id}/pay`, { token: w.buyer.token, body: { card_number: CARD_OK } }), 409, "invalid_order_state");
    expectError(await t.api("POST", `/api/orders/${id}/cancel`, { token: w.buyer.token, body: { x: 1 } }), 400, "validation_error");
    expectError(await t.api("POST", `/api/orders/${id}/cancel`, { token: w.buyer.token }), 409, "invalid_order_state");
  });

  it("refunds: staff on a team that does not cover the event gets 404 not 403", async () => {
    const refunds = `${w.org}/orders/${w.paid.order.id}/refunds`;
    expectError(await t.api("POST", refunds, { token: w.fenced.token, body: { ticket_ids: [] }, headers: { "idempotency-key": "r1" } }), 404, "not_found");
    expectError(await t.api("POST", refunds, { token: w.staff.token, body: { ticket_ids: [] }, headers: { "idempotency-key": "r2" } }), 403, "forbidden");
    expectError(await t.api("POST", refunds, { token: w.outsider.token, body: { ticket_ids: [] }, headers: { "idempotency-key": "r3" } }), 404, "not_found");
  });

  it("check-in: uncovered staff 404 > staff 400 > 409 already_checked_in", async () => {
    const path = `${w.event}/check-in`;
    const code = w.paid.tickets[0].code;
    expectError(await t.api("POST", path, { token: w.outsider.token, body: { code: 5 } }), 404, "not_found");
    expectError(await t.api("POST", path, { token: w.fenced.token, body: { code: 5 } }), 404, "not_found");
    expectError(await t.api("POST", path, { token: w.staff.token, body: { code: 5 } }), 400, "validation_error");
    expect((await t.api("POST", path, { token: w.staff.token, body: { code } })).status).toBe(200);
    expectError(await t.api("POST", path, { token: w.staff.token, body: { code, extra: true } }), 400, "validation_error");
    expectError(await t.api("POST", path, { token: w.staff.token, body: { code } }), 409, "already_checked_in");
  });

  it("attendees import, CSV, list and cover: outsider/uncovered 404 before the 400", async () => {
    for (const suffix of ["attendees/import", "cover"]) {
      const method = suffix === "cover" ? "PUT" : "POST";
      expectError(await t.api(method, `${w.event}/${suffix}`, { token: w.outsider.token, body: { file: 1 } }), 404, "not_found", suffix);
      expectError(await t.api(method, `${w.event}/${suffix}`, { token: w.fenced.token, body: { file: 1 } }), 404, "not_found", suffix);
      expectError(await t.api(method, `${w.event}/${suffix}`, { token: w.staff.token, body: { file: 1 } }), 400, "validation_error", suffix);
    }
    for (const path of [`${w.event}/attendees`, `${w.event}/attendees.csv`]) {
      expectError(await t.api("GET", `${path}?limit=bad`, { token: w.fenced.token }), 404, "not_found", path);
    }
  });

  it("webhooks: outsider 404 > staff 403 > owner 400; unknown webhook id is 404 even for staff", async () => {
    const hooks = `${w.org}/webhooks`;
    expectError(await t.api("POST", hooks, { token: w.outsider.token, body: { url: 5 } }), 404, "not_found");
    expectError(await t.api("POST", hooks, { token: w.staff.token, body: { url: 5 } }), 403, "forbidden");
    expectError(await t.api("POST", hooks, { token: w.owner.token, body: { url: 5 } }), 400, "validation_error");
    expectError(await t.api("DELETE", `${hooks}/${MISSING}`, { token: w.staff.token }), 404, "not_found");
    expectError(await t.api("GET", `${hooks}/${MISSING}/deliveries`, { token: w.staff.token }), 404, "not_found");
    const hook = await t.api("POST", hooks, { token: w.owner.token, body: { url: "http://127.0.0.1:9/x", events: ["order.paid"] } });
    expect(hook.status).toBe(201);
    // "A member forbidden from an action in their own org gets 403": plain staff may not manage webhooks.
    // A lead "only sees and deletes their own webhooks", so the owner's webhook is 404 for them.
    expectError(await t.api("DELETE", `${hooks}/${hook.body.webhook.id}`, { token: w.staff.token }), 403, "forbidden");
    expectError(await t.api("DELETE", `${hooks}/${hook.body.webhook.id}`, { token: w.fenced.token }), 404, "not_found");
  });

  it("teams: outsider 404 > plain staff 403 > owner 400 > team_not_empty 409", async () => {
    const teams = `${w.org}/teams`;
    expectError(await t.api("POST", teams, { token: w.outsider.token, body: { name: 5 } }), 404, "not_found");
    expectError(await t.api("POST", teams, { token: w.staff.token, body: { name: 5 } }), 403, "forbidden");
    expectError(await t.api("POST", teams, { token: w.owner.token, body: { name: 5 } }), 400, "validation_error");
    expectError(await t.api("PATCH", `${teams}/${MISSING}`, { token: w.staff.token, body: { name: 5 } }), 404, "not_found");
    expectError(await t.api("PATCH", `${teams}/${w.teamId}`, { token: w.staff.token, body: { name: 5 } }), 403, "forbidden");
    expectError(await t.api("PATCH", `${teams}/${w.teamId}`, { token: w.owner.token, body: { name: 5 } }), 400, "validation_error");
    expectError(await t.api("POST", `${teams}/${w.teamId}/members`, { token: w.owner.token, body: { user_id: w.staff.user.id, role: "boss" } }), 400, "validation_error");
    expectError(await t.api("DELETE", `${teams}/${w.teamId}`, { token: w.staff.token }), 403, "forbidden");
    expectError(await t.api("DELETE", `${teams}/${w.teamId}`, { token: w.owner.token }), 409, "team_not_empty");
  });

  it("promo codes: uncovered 404 > 400 beats promo_code_taken and max_redemptions_below_used", async () => {
    const promos = `${w.event}/promo-codes`;
    const body = { code: "PREC-10", discount_type: "percent", discount_value: 10, max_redemptions: 5 };
    expectError(await t.api("POST", promos, { token: w.outsider.token, body: { code: 5 } }), 404, "not_found");
    expectError(await t.api("POST", promos, { token: w.fenced.token, body: { code: 5 } }), 404, "not_found");
    const created = await t.api("POST", promos, { token: w.staff.token, body });
    expect(created.status).toBe(201);
    expectError(await t.api("POST", promos, { token: w.staff.token, body: { ...body, discount_value: 101 } }), 400, "validation_error");
    expectError(await t.api("POST", promos, { token: w.staff.token, body: { ...body, code: "prec-10" } }), 409, "promo_code_taken");
    const one = `${promos}/${created.body.promo_code.id}`;
    expectError(await t.api("PATCH", `${promos}/${MISSING}`, { token: w.staff.token, body: { code: "X" } }), 404, "not_found");
    expectError(await t.api("PATCH", one, { token: w.fenced.token, body: { code: "X" } }), 404, "not_found");
    const redeemed = await t.api("POST", `/api/events/${w.eventId}/orders`, {
      token: w.outsider.token, headers: { "idempotency-key": "promo-prec" },
      body: { items: [{ ticket_type_id: w.tt.id, quantity: 1 }], promo_code: "PREC-10" },
    });
    expect(redeemed.status).toBe(201);
    // max_redemptions 0 is invalid input (min 1): 400 even though it is also below the 1 redemption.
    expectError(await t.api("PATCH", one, { token: w.staff.token, body: { max_redemptions: 0 } }), 400, "validation_error");
    expectError(await t.api("PATCH", one, { token: w.staff.token, body: { max_redemptions: 1, discount_value: 5 } }), 400, "validation_error");
  });

  it("transfers: stranger and org owner 404 > holder 400 > ticket_checked_in 409", async () => {
    const [checked, open] = w.paid.tickets;
    await t.api("POST", `${w.event}/check-in`, { token: w.owner.token, body: { code: checked.code } }); // idempotent with the check-in test
    const path = (id: string) => `/api/tickets/${id}/transfer`;
    expectError(await t.api("POST", path(open.id), { token: w.outsider.token, body: { to_email: "nope" } }), 404, "not_found");
    expectError(await t.api("POST", path(open.id), { token: w.owner.token, body: { to_email: "nope" } }), 404, "not_found");
    expectError(await t.api("POST", path(checked.id), { token: w.buyer.token, body: { to_email: "nope" } }), 400, "validation_error");
    expectError(await t.api("POST", path(checked.id), { token: w.buyer.token, body: { to_email: uniqueEmail() } }), 409, "ticket_checked_in");
  });

  it("seats: draft/unknown ticket type 404 before bad query 400; bad body on a taken seat is 400 not seat_unavailable", async () => {
    const draft = await createEvent(t, w.owner.token, w.orgId, [{}], false);
    expectError(await t.api("GET", `/api/events/${draft.eventId}/ticket-types/${draft.ticketTypes[0].id}/seats?limit=x`), 404, "not_found");
    expectError(await t.api("GET", `/api/events/${w.eventId}/ticket-types/${MISSING}/seats?limit=x`), 404, "not_found");
    const seated = await t.api("POST", `${w.event}/ticket-types`, { token: w.owner.token, body: { name: "Seated", price_cents: 100, seats: ["A1", "A2"] } });
    expect(seated.status).toBe(201);
    const ttId = seated.body.ticket_type.id;
    expect((await order(t, w.buyer.token, w.eventId, [{ ticket_type_id: ttId, seats: ["A1"] } as any])).status).toBe(201);
    expectError(await order(t, w.outsider.token, w.eventId, [{ ticket_type_id: ttId, seats: ["A1"], quantity: 1 } as any]), 400, "validation_error");
    expectError(await order(t, w.outsider.token, w.eventId, [{ ticket_type_id: ttId, seats: ["A1"] } as any]), 409, "seat_unavailable");
  });

  it("waitlist: unknown and draft events 404 before 400", async () => {
    const draft = await createEvent(t, w.owner.token, w.orgId, [{}], false);
    expectError(await t.api("POST", `/api/events/${MISSING}/ticket-types/${w.tt.id}/waitlist`, { token: w.buyer.token, body: { x: 1 } }), 404, "not_found");
    expectError(await t.api("POST", `/api/events/${draft.eventId}/ticket-types/${draft.ticketTypes[0].id}/waitlist`, { token: w.buyer.token, body: { x: 1 } }), 404, "not_found");
    expectError(await t.api("POST", `/api/events/${w.eventId}/ticket-types/${w.tt.id}/waitlist`, { token: w.buyer.token, body: { x: 1 } }), 400, "validation_error");
  });
});

describe("malformed input never yields a 5xx", () => {
  let w: Awaited<ReturnType<typeof world>>;
  let routes: [string, string][];
  beforeAll(async () => {
    w = await world();
    const pending = await order(t, w.buyer.token, w.eventId, [{ ticket_type_id: w.tt.id, quantity: 1 }]);
    const promo = await t.api("POST", `${w.event}/promo-codes`, { token: w.owner.token, body: { code: "FUZZ-1", discount_type: "amount", discount_value: 1 } });
    expect([pending.status, promo.status]).toEqual([201, 201]);
    const o = `/api/orders/${pending.body.order.id}`;
    routes = [
      ["POST", "/api/auth/register"], ["POST", "/api/auth/login"], ["POST", "/api/auth/logout"],
      ["POST", "/api/orgs"], ["POST", `${w.org}/members`], ["PATCH", `${w.org}/members/${w.staff.user.id}`],
      ["POST", `${w.org}/events`], ["PATCH", w.event], ["POST", `${w.event}/publish`],
      ["POST", `${w.event}/ticket-types`], ["PATCH", `${w.event}/ticket-types/${w.tt.id}`],
      ["POST", `/api/events/${w.eventId}/orders`], ["POST", `${o}/pay`], ["POST", `${o}/cancel`],
      ["POST", `${w.org}/orders/${w.paid.order.id}/refunds`], ["POST", `${w.event}/check-in`],
      ["POST", `${w.event}/attendees/import`], ["PUT", `${w.event}/cover`], ["POST", `${w.org}/webhooks`],
      ["POST", `${w.org}/teams`], ["PATCH", `${w.org}/teams/${w.teamId}`], ["POST", `${w.org}/teams/${w.teamId}/members`],
      ["POST", `${w.event}/promo-codes`], ["PATCH", `${w.event}/promo-codes/${promo.body.promo_code.id}`],
      ["POST", `/api/tickets/${w.paid.tickets[1].id}/transfer`],
      ["POST", `/api/events/${w.eventId}/ticket-types/${w.tt.id}/waitlist`],
    ];
  });

  it.each(["", " \t\n"])("empty JSON PATCH body %j is 400 on every PATCH route", async (body) => {
    const failures: string[] = [];
    for (const [method, path] of routes.filter(([method]) => method === "PATCH")) {
      const res = await t.api(method, path, {
        token: w.owner.token, body, headers: { "content-type": "application/json" },
      });
      if (res.status !== 400 || res.body?.error?.code !== "validation_error") {
        failures.push(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("empty JSON PATCH body still resolves 401, 404 and 403 first; explicit {} remains valid", async () => {
    const opts = { body: "", headers: { "content-type": "application/json" } };
    expectError(await t.api("PATCH", w.event, opts), 401, "unauthenticated");
    expectError(await t.api("PATCH", `${w.org}/events/${MISSING}`, { ...opts, token: w.owner.token }), 404, "not_found");
    expectError(await t.api("PATCH", `${w.org}/teams/${w.teamId}`, { ...opts, token: w.staff.token }), 403, "forbidden");
    expect((await t.api("PATCH", w.event, { token: w.owner.token, body: {} })).status).toBe(200);
  });

  it.each(["", " \t\n"])("body-less POST routes still accept empty JSON body %j", async (body) => {
    const owner = await register(t);
    const orgId = await createOrg(t, owner.token);
    const { eventId, ticketTypes: [tt] } = await createEvent(t, owner.token, orgId, [{ quantity: 1 }], false);
    const event = `/api/orgs/${orgId}/events/${eventId}`;
    const opts = { token: owner.token, body, headers: { "content-type": "application/json" } };
    expect((await t.api("POST", `${event}/publish`, opts)).status).toBe(200);
    const pending = await order(t, owner.token, eventId, [{ ticket_type_id: tt.id, quantity: 1 }]);
    expect(pending.status).toBe(201);
    expect((await t.api("POST", `/api/events/${eventId}/ticket-types/${tt.id}/waitlist`, opts)).status).toBe(201);
    expect((await t.api("POST", `/api/orders/${pending.body.order.id}/cancel`, opts)).status).toBe(200);
    expect((await t.api("POST", `${event}/cancel`, opts)).status).toBe(200);
    expect((await t.api("POST", "/api/auth/logout", opts)).status).toBe(204);
  });

  const big = "x".repeat(1_048_576);
  const payloads: [string, unknown][] = [
    ["invalid JSON", "{\"a\":"], ["JSON array", "[1,2]"], ["JSON string", "\"str\""], ["JSON null", "null"], ["JSON number", "42"],
    ["wrong types", { email: 1, name: [], title: {}, items: "x", code: true, url: 0, to_email: [], ticket_ids: "a", role: 1, card_number: 4242 }],
    ["1MB string", { name: big }], ["1,000,000-char string", { name: big.slice(0, 1_000_000) }],
    ["unexpected fields", { constructor: { prototype: { admin: true } }, zzz: 1 }],
    ["unicode + NUL", { name: "\u0000\uD800‮🎟️", title: "\u0000", email: "a\u0000@b.co", code: "\u0000", to_email: "é@\u0000.com" }],
    ["numbers as strings", { price_cents: "100", quantity: "1", max_per_order: "1", discount_value: "5", items: [{ ticket_type_id: "x", quantity: "1" }] }],
    ["huge integers", { price_cents: 1e20, quantity: 1e20, max_per_order: 1e20, discount_value: 1e20, max_redemptions: 1e20, fee_cents: 1e20, tax_rate_bps: 1e20, items: [{ ticket_type_id: "x", quantity: 1e20 }] }],
    ["negative values", { price_cents: -1, quantity: -1, max_per_order: -1, discount_value: -1, max_redemptions: -1, fee_cents: -1, tax_rate_bps: -1, items: [{ ticket_type_id: "x", quantity: -1 }] }],
  ];

  for (const [label, body] of payloads) {
    it(`${label}: every write route answers 4xx with the error envelope`, async () => {
      const failures: string[] = [];
      for (const [method, path] of routes) {
        const res = await t.api(method, path, { token: w.owner.token, body, headers: { "idempotency-key": `fuzz-${label.replace(/\W/g, "")}` } });
        const shaped = typeof res.body?.error?.code === "string" && typeof res.body?.error?.message === "string";
        if (res.status >= 500 || res.status < 400 || !shaped) failures.push(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
      }
      expect(failures).toEqual([]);
    });
  }

  it("non-ASCII, oversized and empty Idempotency-Key headers are 400, not 5xx", async () => {
    const items = [{ ticket_type_id: w.tt.id, quantity: 1 }];
    for (const key of ["clé-ünïcode", "x".repeat(256), ""]) {
      expectError(await order(t, w.buyer.token, w.eventId, items, key), 400, "validation_error", JSON.stringify(key.slice(0, 20)));
    }
    const refund = await t.api("POST", `${w.org}/orders/${w.paid.order.id}/refunds`, {
      token: w.owner.token, body: { ticket_ids: [w.paid.tickets[1].id] }, headers: { "idempotency-key": "rêfund" },
    });
    expectError(refund, 400, "validation_error");
  });

  it("path ids with traversal, NUL and encoded junk are 404 (or 400), never 5xx", async () => {
    const ids = ["..%2F..%2Fapi%2Fme", "%2e%2e", "%00", "a%00b", "%E2%80%AE", "%F0%9F%8E%9F", "'%20OR%201=1--", "x".repeat(5000), "%C0%AF"];
    const templates: ((id: string) => [string, string])[] = [
      (id) => ["GET", `/api/orgs/${id}`], (id) => ["GET", `/api/events/${id}`],
      (id) => ["GET", `/api/orders/${id}`], (id) => ["GET", `/api/tickets/${id}`],
      (id) => ["POST", `/api/tickets/${id}/transfer`], (id) => ["GET", `/api/events/${id}/cover`],
      (id) => ["GET", `/api/events/${w.eventId}/ticket-types/${id}/seats`],
      (id) => ["PATCH", `${w.event}/promo-codes/${id}`], (id) => ["PATCH", `${w.org}/teams/${id}`],
      (id) => ["DELETE", `${w.org}/teams/${w.teamId}/members/${id}`], (id) => ["DELETE", `${w.org}/webhooks/${id}`],
      (id) => ["POST", `${w.org}/orders/${id}/refunds`], (id) => ["POST", `/api/orgs/${w.orgId}/events/${id}/check-in`],
    ];
    const failures: string[] = [];
    for (const id of ids) {
      for (const tpl of templates) {
        const [method, path] = tpl(id);
        const res = await t.api(method, path, { token: w.owner.token, body: method === "GET" || method === "DELETE" ? undefined : {}, headers: { "idempotency-key": "path-fuzz" } });
        const ok = (res.status === 404 || res.status === 400) && typeof res.body?.error?.code === "string";
        if (!ok) failures.push(`${method} ${path.slice(0, 120)} -> ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("wrong content-type on write routes is 4xx with the envelope", async () => {
    const failures: string[] = [];
    // Routes whose spec body is "(none)" may legitimately accept an empty body (and logout would kill the token).
    const bodyless = /\/(logout|publish|cancel|waitlist)$/;
    for (const [method, path] of routes.filter(([, p]) => !bodyless.test(p))) {
      for (const [type, payload] of [["text/plain", "a=1"], ["application/x-www-form-urlencoded", "a=1"], ["application/xml", "<a/>"]]) {
        const res = await fetch(t.url + path, { method, headers: { "content-type": type, authorization: `Bearer ${w.owner.token}`, "idempotency-key": "ct-fuzz" }, body: payload });
        const text = await res.text();
        let body: any = null;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        if (res.status >= 500 || res.status < 400 || typeof body?.error?.code !== "string") failures.push(`${method} ${path} ${type} -> ${res.status} ${text.slice(0, 160)}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
