import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createPool } from "../src/db/pool.js";
import { addMember, createEvent, createOrg, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

const path = (orgId: string, eventId: string) => `/api/orgs/${orgId}/events/${eventId}/promo-codes`;
const create = (orgId: string, eventId: string, token: string, body: Record<string, unknown>) =>
  t.api("POST", path(orgId, eventId), { token, body });
const redeem = (eventId: string, token: string, ticketTypeId: string, code?: string, key = randomBytes(8).toString("hex")) =>
  t.api("POST", `/api/events/${eventId}/orders`, {
    token, headers: { "idempotency-key": key },
    body: { items: [{ ticket_type_id: ticketTypeId, quantity: 1 }], ...(code === undefined ? {} : { promo_code: code }) },
  });

describe("promo codes (HTTP)", () => {
  it("accepts redemption caps above the 32-bit integer limit", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const made = await create(orgId, eventId, owner.token, {
      code: "BIG-CAP", discount_type: "amount", discount_value: 100,
      max_redemptions: 2_147_483_648,
    });
    expect(made.status).toBe(201);
    expect(made.body.promo_code.max_redemptions).toBe(2_147_483_648);
  });

  it("creates, lists, paginates, edits, validates, and scopes codes to the event", async () => {
    const { owner, orgId, eventId, ticketTypes } = await setupEvent(t);
    const staff = await addMember(t, owner.token, orgId, "staff");
    const other = await register(t);
    const base = { code: "winter-25", discount_type: "percent", discount_value: 25, ticket_type_ids: [ticketTypes[0].id] };
    const made = await create(orgId, eventId, staff.token, base);
    expect(made.status).toBe(201);
    expect(made.body.promo_code).toMatchObject({ code: "WINTER-25", redemptions: 0, active: true, ticket_type_ids: base.ticket_type_ids });
    const id = made.body.promo_code.id;
    expect((await create(orgId, eventId, owner.token, { ...base, code: "WINTER-25" })).body.error.code).toBe("promo_code_taken");
    expect((await create(orgId, eventId, owner.token, { ...base, discount_value: 101 })).status).toBe(400);
    expect((await create(orgId, eventId, owner.token, { ...base, code: "!!!" })).status).toBe(400);
    const second = await create(orgId, eventId, owner.token, { code: "SECOND", discount_type: "amount", discount_value: 100 });
    expect(second.status).toBe(201);
    const firstPage = await t.api("GET", `${path(orgId, eventId)}?limit=1`, { token: owner.token });
    expect(firstPage.body.items).toHaveLength(1);
    expect(firstPage.body.items[0].code).toBe("WINTER-25");
    const nextPage = await t.api("GET", `${path(orgId, eventId)}?limit=1&cursor=${firstPage.body.next_cursor}`, { token: owner.token });
    expect(nextPage.body.items.map((p: any) => p.code)).toEqual(["SECOND"]);
    expect((await t.api("GET", path(orgId, eventId), { token: other.token })).status).toBe(404);
    const edited = await t.api("PATCH", `${path(orgId, eventId)}/${id}`, { token: staff.token, body: { max_redemptions: 3, active: false } });
    expect(edited.body.promo_code).toMatchObject({ max_redemptions: 3, active: false });
    expect((await t.api("PATCH", `${path(orgId, eventId)}/${id}`, { token: owner.token, body: { discount_value: 1 } })).status).toBe(400);
    const otherEvent = await createEvent(t, owner.token, orgId);
    const wrongType = await create(orgId, otherEvent.eventId, owner.token, { ...base, code: "DIFFERENT" });
    expect(wrongType.status).toBe(400);
    const foreign = await t.api("PATCH", `${path(orgId, otherEvent.eventId)}/${id}`, {
      token: owner.token, body: { discount_value: 1 },
    });
    expect(foreign.status).toBe(404);
    const offset = await create(orgId, eventId, owner.token, {
      code: "OFFSET", discount_type: "amount", discount_value: Number.MAX_SAFE_INTEGER,
      starts_at: "2030-01-01T00:00:00+01:00", ends_at: "2030-02-01T00:00:00Z",
    });
    expect(offset.status).toBe(201);
    expect(offset.body.promo_code.starts_at).toBe("2029-12-31T23:00:00.000Z");
    expect((await create(orgId, eventId, owner.token, {
      code: "BADTIME", discount_type: "amount", discount_value: 1, ends_at: "2030-02-01T00:00:00",
    })).status).toBe(400);
    expect((await create(orgId, eventId, owner.token, { ...base, code: "ZERO", max_redemptions: 0 })).status).toBe(400);
    expect((await create(orgId, eventId, owner.token, { ...base, code: "BADWINDOW",
      starts_at: "2030-02-01T00:00:00Z", ends_at: "2030-01-01T00:00:00Z",
    })).status).toBe(400);
    expect((await t.api("DELETE", `${path(orgId, eventId)}/${id}`, { token: owner.token })).status).toBe(404);
    expect((await t.api("PATCH", `${path(orgId, eventId)}/${id}`, {
      token: staff.token, body: { ends_at: "2030-02-01T00:00:00Z" },
    })).body.promo_code.ends_at).toBe("2030-02-01T00:00:00.000Z");
  });

  it("only allows staff to manage promo codes for events their team covers", async () => {
    const { owner, orgId, eventId } = await setupEvent(t);
    const staff = await addMember(t, owner.token, orgId, "staff");
    const org = `/api/orgs/${orgId}`;
    const teamIds: string[] = [];
    for (const name of ["Covered", "Other"]) {
      const team = await t.api("POST", `${org}/teams`, { token: owner.token, body: { name } });
      expect(team.status).toBe(201);
      teamIds.push(team.body.team.id);
    }
    expect((await t.api("POST", `${org}/teams/${teamIds[0]}/members`, {
      token: owner.token, body: { user_id: staff.user.id, role: "member" },
    })).status).toBe(201);
    const body = { code: "TEAM", discount_type: "amount", discount_value: 100 };
    const made = await create(orgId, eventId, owner.token, body);
    expect(made.status).toBe(201);
    for (const [index, teamId] of teamIds.entries()) {
      expect((await t.api("PATCH", `${org}/events/${eventId}`, { token: owner.token, body: { team_id: teamId } })).status).toBe(200);
      expect((await create(orgId, eventId, staff.token, { ...body, code: "OTHER" })).status).toBe(index === 0 ? 201 : 404);
      expect((await t.api("GET", path(orgId, eventId), { token: staff.token })).status).toBe(index === 0 ? 200 : 404);
      expect((await t.api("PATCH", `${path(orgId, eventId)}/${made.body.promo_code.id}`, {
        token: staff.token, body: { active: false },
      })).status).toBe(index === 0 ? 200 : 404);
    }
  });

  it("redeems once per pending/paid order, releases pending cancellation, and preserves idempotency", async () => {
    const { owner, orgId, eventId, ticketTypes } = await setupEvent(t, [{ price_cents: 1000 }]);
    const buyer = await register(t);
    const made = await create(orgId, eventId, owner.token, { code: "SAVE-10", discount_type: "percent", discount_value: 10, max_redemptions: 1 });
    expect(made.status).toBe(201);
    const key = randomBytes(8).toString("hex");
    const first = await redeem(eventId, buyer.token, ticketTypes[0].id, "save-10", key);
    expect(first.status).toBe(201);
    expect(first.body.order).toMatchObject({ subtotal_cents: 1000, discount_cents: 100, total_cents: 900 });
    const replay = await redeem(eventId, buyer.token, ticketTypes[0].id, "save-10", key);
    expect(replay.status).toBe(201);
    expect(replay.body.order.id).toBe(first.body.order.id);
    expect((await redeem(eventId, buyer.token, ticketTypes[0].id, undefined, key)).body.error.code).toBe("idempotency_conflict");
    expect((await redeem(eventId, buyer.token, ticketTypes[0].id, "OTHER", key)).body.error.code).toBe("idempotency_conflict");
    expect((await redeem(eventId, buyer.token, ticketTypes[0].id, "save-10")).body.error.code).toBe("promo_code_already_used");
    const secondBuyer = await register(t);
    expect((await redeem(eventId, secondBuyer.token, ticketTypes[0].id, "SAVE-10")).body.error.code).toBe("promo_code_exhausted");
    const count = await t.api("GET", path(orgId, eventId), { token: owner.token });
    expect(count.body.items[0].redemptions).toBe(1);
    expect((await t.api("PATCH", `${path(orgId, eventId)}/${made.body.promo_code.id}`, { token: owner.token, body: { max_redemptions: null } })).status).toBe(200);
    const cancelled = await t.api("POST", `/api/orders/${first.body.order.id}/cancel`, { token: buyer.token });
    expect(cancelled.status).toBe(200);
    const after = await t.api("GET", path(orgId, eventId), { token: owner.token });
    expect(after.body.items[0].redemptions).toBe(0);
    expect((await redeem(eventId, buyer.token, ticketTypes[0].id, "SAVE-10")).status).toBe(201);
  });

  it("serializes concurrent buyers against the last redemption", async () => {
    const { owner, orgId, eventId, ticketTypes } = await setupEvent(t);
    const a = await register(t), b = await register(t);
    await create(orgId, eventId, owner.token, { code: "SINGLE", discount_type: "amount", discount_value: 100, max_redemptions: 1 });
    const responses = await Promise.all([a, b].map((u) => redeem(eventId, u.token, ticketTypes[0].id, "single")));
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(responses.find((r) => r.status === 409)?.body.error.code).toBe("promo_code_exhausted");
    expect((await t.api("GET", path(orgId, eventId), { token: owner.token })).body.items[0].redemptions).toBe(1);
  });

  it("releases an expired redemption so the same buyer can use its code again", async () => {
    const { owner, orgId, eventId, ticketTypes: [type] } = await setupEvent(t);
    const buyer = await register(t);
    expect((await create(orgId, eventId, owner.token, {
      code: "REUSE", discount_type: "amount", discount_value: 100, max_redemptions: 1,
    })).status).toBe(201);
    const first = await redeem(eventId, buyer.token, type.id, "REUSE");
    expect(first.status).toBe(201);
    const db = createPool(t.config.databaseUrl);
    try {
      await db.query("UPDATE orders SET expires_at = clock_timestamp() WHERE id = $1", [first.body.order.id]);
    } finally {
      await db.end();
    }
    expect((await t.api("GET", path(orgId, eventId), { token: owner.token })).body.items[0].redemptions).toBe(0);
    expect((await redeem(eventId, buyer.token, type.id, "REUSE")).status).toBe(201);
    await expect.poll(async () => (await t.api("GET", path(orgId, eventId), { token: owner.token })).body.items[0].redemptions)
      .toBe(1);
  });

  it("lets a buyer reuse an uncapped code after their order expires, and counts right once it is capped", async () => {
    const { owner, orgId, eventId, ticketTypes: [type] } = await setupEvent(t);
    const a = await register(t), b = await register(t), c = await register(t);
    const promo = await create(orgId, eventId, owner.token, { code: "OPEN", discount_type: "amount", discount_value: 100 });
    expect(promo.status).toBe(201);
    const first = await redeem(eventId, a.token, type.id, "OPEN");
    expect(first.status).toBe(201);
    expect((await redeem(eventId, b.token, type.id, "OPEN")).status).toBe(201);
    const db = createPool(t.config.databaseUrl);
    try {
      await db.query("UPDATE orders SET expires_at = clock_timestamp() WHERE id = $1", [first.body.order.id]);
    } finally {
      await db.end();
    }
    expect((await redeem(eventId, a.token, type.id, "OPEN")).status).toBe(201);
    const again = await redeem(eventId, b.token, type.id, "OPEN");
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("promo_code_already_used");
    const capped = await t.api("PATCH", `${path(orgId, eventId)}/${promo.body.promo_code.id}`, { token: owner.token, body: { max_redemptions: 2 } });
    expect(capped.status).toBe(200);
    expect(capped.body.promo_code.redemptions).toBe(2);
    const full = await redeem(eventId, c.token, type.id, "OPEN");
    expect(full.status).toBe(409);
    expect(full.body.error.code).toBe("promo_code_exhausted");
  });

  it("rejects ineligible and out-of-window codes, and cannot lower the cap below usage", async () => {
    const { owner, orgId, eventId, ticketTypes } = await setupEvent(t, [{}, {}]);
    const a = await register(t), b = await register(t);
    const restricted = await create(orgId, eventId, owner.token, {
      code: "RESTRICTED", discount_type: "amount", discount_value: 100,
      ticket_type_ids: [ticketTypes[0].id], max_redemptions: 2,
    });
    const future = await create(orgId, eventId, owner.token, {
      code: "FUTURE", discount_type: "percent", discount_value: 10,
      starts_at: "2099-01-01T00:00:00Z",
    });
    expect(future.status).toBe(201);
    expect((await create(orgId, eventId, owner.token, { code: "INACTIVE", discount_type: "amount", discount_value: 100, active: false })).status).toBe(201);
    for (const code of ["UNKNOWN", "INACTIVE", "FUTURE", "RESTRICTED"]) {
      expect(await redeem(eventId, a.token, ticketTypes[1].id, code)).toMatchObject({
        status: 400, body: { error: { code: "invalid_promo_code", message: "Invalid promo code" } },
      });
    }
    const concurrent = await Promise.all([0, 1].map(() => redeem(eventId, a.token, ticketTypes[0].id, "RESTRICTED")));
    expect(concurrent.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(concurrent.find((r) => r.status === 409)?.body.error.code).toBe("promo_code_already_used");
    expect((await redeem(eventId, b.token, ticketTypes[0].id, "RESTRICTED")).status).toBe(201);
    const lowered = await t.api("PATCH", `${path(orgId, eventId)}/${restricted.body.promo_code.id}`, {
      token: owner.token, body: { max_redemptions: 1 },
    });
    expect(lowered.status).toBe(409);
    expect(lowered.body.error.code).toBe("max_redemptions_below_used");
  });

  it("replays orders without a promo, but treats adding a code as a different idempotent request", async () => {
    const { owner, orgId, eventId, ticketTypes } = await setupEvent(t);
    const key = randomBytes(8).toString("hex");
    const first = await redeem(eventId, owner.token, ticketTypes[0].id, undefined, key);
    const replay = await redeem(eventId, owner.token, ticketTypes[0].id, undefined, key);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.order.id).toBe(first.body.order.id);
    await create(orgId, eventId, owner.token, { code: "NEWCODE", discount_type: "amount", discount_value: 100 });
    const changed = await redeem(eventId, owner.token, ticketTypes[0].id, "NEWCODE", key);
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe("idempotency_conflict");
    expect((await t.api("GET", path(orgId, eventId), { token: owner.token })).body.items[0].redemptions).toBe(0);
  });

  it("releases pending redemptions on event cancellation, but never releases a paid/refunded one", async () => {
    const { owner, orgId, eventId, ticketTypes } = await setupEvent(t);
    const buyer = await register(t);
    await create(orgId, eventId, owner.token, { code: "CANCELLED", discount_type: "amount", discount_value: 100 });
    const pending = await redeem(eventId, buyer.token, ticketTypes[0].id, "CANCELLED");
    expect(pending.status).toBe(201);
    expect((await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/cancel`, { token: owner.token })).status).toBe(200);
    expect((await t.api("GET", path(orgId, eventId), { token: owner.token })).body.items[0].redemptions).toBe(0);

    const next = await createEvent(t, owner.token, orgId);
    await create(orgId, next.eventId, owner.token, { code: "REFUNDED", discount_type: "amount", discount_value: 100 });
    const ordered = await redeem(next.eventId, buyer.token, next.ticketTypes[0].id, "REFUNDED");
    expect(ordered.status).toBe(201);
    const paid = await t.api("POST", `/api/orders/${ordered.body.order.id}/pay`, { token: buyer.token, body: { card_number: "4242424242424242" } });
    expect(paid.status).toBe(200);
    const refund = await t.api("POST", `/api/orgs/${orgId}/orders/${ordered.body.order.id}/refunds`, {
      token: owner.token, headers: { "idempotency-key": randomBytes(8).toString("hex") },
      body: { ticket_ids: paid.body.tickets.map((ticket: any) => ticket.id) },
    });
    expect(refund.status).toBe(201);
    expect((await t.api("GET", path(orgId, next.eventId), { token: owner.token })).body.items[0].redemptions).toBe(1);
    expect((await redeem(next.eventId, buyer.token, next.ticketTypes[0].id, "REFUNDED")).body.error.code).toBe("promo_code_already_used");
  });
});
