import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { addMember, buyTickets, createEvent, createOrg, setupEvent } from "./fixtures.js";
import { startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: "127.0.0.1" }); });
afterAll(async () => { await t?.close(); });

it("limits refunds and the complete ledger summary to led events", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const lead = await addMember(t, owner.token, orgId, "staff");
  const staff = await addMember(t, owner.token, orgId, "staff");
  const team = await t.api("POST", `/api/orgs/${orgId}/teams`, { token: owner.token, body: { name: "Music" } });
  expect(team.status).toBe(201);
  const teamId = team.body.team.id;
  const child = await t.api("POST", `/api/orgs/${orgId}/teams`, {
    token: owner.token, body: { name: "Jazz", parent_team_id: teamId },
  });
  const sibling = await t.api("POST", `/api/orgs/${orgId}/teams`, {
    token: owner.token, body: { name: "Sports" },
  });
  const memberTeam = await t.api("POST", `/api/orgs/${orgId}/teams`, {
    token: owner.token, body: { name: "Theatre" },
  });
  expect([child.status, sibling.status, memberTeam.status]).toEqual([201, 201, 201]);
  expect((await t.api("POST", `/api/orgs/${orgId}/teams/${teamId}/members`, {
    token: owner.token, body: { user_id: lead.user.id, role: "lead" },
  })).status).toBe(201);
  expect((await t.api("POST", `/api/orgs/${orgId}/teams/${memberTeam.body.team.id}/members`, {
    token: owner.token, body: { user_id: lead.user.id, role: "member" },
  })).status).toBe(201);
  expect((await t.api("PATCH", `/api/orgs/${orgId}/events/${eventId}`, {
    token: owner.token, body: { team_id: child.body.team.id },
  })).status).toBe(200);
  const other = await createEvent(t, owner.token, orgId);
  const siblingEvent = await createEvent(t, owner.token, orgId);
  const memberEvent = await createEvent(t, owner.token, orgId);
  for (const [id, teamId] of [[siblingEvent.eventId, sibling.body.team.id], [memberEvent.eventId, memberTeam.body.team.id]]) {
    expect((await t.api("PATCH", `/api/orgs/${orgId}/events/${id}`, {
      token: owner.token, body: { team_id: teamId },
    })).status).toBe(200);
  }
  const led = await buyTickets(t, owner.token, eventId, tt.id);
  const unassigned = await buyTickets(t, owner.token, other.eventId, other.ticketTypes[0].id);
  const siblingOrder = await buyTickets(t, owner.token, siblingEvent.eventId, siblingEvent.ticketTypes[0].id);
  const memberOrder = await buyTickets(t, owner.token, memberEvent.eventId, memberEvent.ticketTypes[0].id);
  const refund = (orderId: string, ticketId: string, token = lead.token) => t.api("POST", `/api/orgs/${orgId}/orders/${orderId}/refunds`, {
    token, body: { ticket_ids: [ticketId] }, headers: { "idempotency-key": randomUUID() },
  });
  expect((await refund(unassigned.order.id, unassigned.tickets[0].id)).status).toBe(403);
  expect((await refund(unassigned.order.id, unassigned.tickets[0].id, staff.token)).status).toBe(403);
  expect((await refund(siblingOrder.order.id, siblingOrder.tickets[0].id, staff.token)).status).toBe(403);
  expect((await refund(siblingOrder.order.id, siblingOrder.tickets[0].id)).status).toBe(404);
  expect((await refund(memberOrder.order.id, memberOrder.tickets[0].id)).status).toBe(403);
  const foreignOrg = await createOrg(t, owner.token);
  expect((await t.api("POST", `/api/orgs/${foreignOrg}/orders/${led.order.id}/refunds`, {
    token: owner.token, body: { ticket_ids: [led.tickets[0].id] }, headers: { "idempotency-key": randomUUID() },
  })).status).toBe(404);
  expect((await refund(led.order.id, led.tickets[0].id)).status).toBe(201);
  expect((await refund(siblingOrder.order.id, siblingOrder.tickets[0].id, owner.token)).status).toBe(201);
  const ledger = await t.api("GET", `/api/orgs/${orgId}/ledger?limit=1`, { token: lead.token });
  expect(ledger.status).toBe(200);
  expect(ledger.body.items).toHaveLength(1);
  expect(ledger.body.summary).toEqual({ gross_cents: 2500, refunded_cents: 2500, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  const ownerLedger = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: owner.token });
  expect(ownerLedger.body.summary.gross_cents).toBe(10000);
  const db = new pg.Client({ connectionString: t.config.databaseUrl });
  await db.connect();
  try {
    await db.query("INSERT INTO ledger_entries (id, org_id, order_id, type, amount_cents) VALUES ($1, $2, NULL, 'payment', 123)", [randomUUID(), orgId]);
  } finally {
    await db.end();
  }
  const withLegacy = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: owner.token });
  expect(withLegacy.body.summary.gross_cents).toBe(10000);
  expect(withLegacy.body.items).toHaveLength(7);
  const leadLedger = await t.api("GET", `/api/orgs/${orgId}/ledger`, { token: lead.token });
  expect(leadLedger.body.summary.gross_cents).toBe(2500);
  expect(leadLedger.body.items).toHaveLength(2);
  const ledEntries = withLegacy.body.items.filter((entry: { order_id: string | null }) => entry.order_id === led.order.id);
  const unledEntries = withLegacy.body.items.filter((entry: { order_id: string | null }) => entry.order_id !== led.order.id);
  const leadEntryIds = leadLedger.body.items.map((entry: { id: string }) => entry.id);
  const leadOrderIds = leadLedger.body.items.map((entry: { order_id: string }) => entry.order_id);
  expect(leadEntryIds).toEqual(ledEntries.map((entry: { id: string }) => entry.id));
  expect(leadOrderIds).toEqual([led.order.id, led.order.id]);
  for (const entry of unledEntries) expect(leadEntryIds).not.toContain(entry.id);
  for (const orderId of [unassigned.order.id, siblingOrder.order.id, memberOrder.order.id]) {
    expect(leadOrderIds).not.toContain(orderId);
  }
});

it("lets leads manage only their own hooks and delivers only while they lead the event", async () => {
  const { owner, orgId, eventId, ticketTypes: [tt] } = await setupEvent(t);
  const lead = await addMember(t, owner.token, orgId, "staff");
  const anotherLead = await addMember(t, owner.token, orgId, "staff");
  const team = await t.api("POST", `/api/orgs/${orgId}/teams`, { token: owner.token, body: { name: "Music" } });
  expect(team.status).toBe(201);
  expect((await t.api("POST", `/api/orgs/${orgId}/teams/${team.body.team.id}/members`, {
    token: owner.token, body: { user_id: lead.user.id, role: "lead" },
  })).status).toBe(201);
  expect((await t.api("POST", `/api/orgs/${orgId}/teams/${team.body.team.id}/members`, {
    token: owner.token, body: { user_id: anotherLead.user.id, role: "lead" },
  })).status).toBe(201);
  const unrelatedTeam = await t.api("POST", `/api/orgs/${orgId}/teams`, {
    token: owner.token, body: { name: "Sports" },
  });
  expect(unrelatedTeam.status).toBe(201);
  const unteamed = await createEvent(t, owner.token, orgId);
  const unrelated = await createEvent(t, owner.token, orgId);
  expect((await t.api("PATCH", `/api/orgs/${orgId}/events/${unrelated.eventId}`, {
    token: owner.token, body: { team_id: unrelatedTeam.body.team.id },
  })).status).toBe(200);
  expect((await t.api("PATCH", `/api/orgs/${orgId}/events/${eventId}`, {
    token: owner.token, body: { team_id: team.body.team.id },
  })).status).toBe(200);
  const path = `/api/orgs/${orgId}/webhooks`;
  const body = { url: "http://127.0.0.1/receiver", events: ["order.paid"] };
  const ownerHook = await t.api("POST", path, { token: owner.token, body });
  const leadHook = await t.api("POST", path, { token: lead.token, body });
  const anotherHook = await t.api("POST", path, { token: anotherLead.token, body });
  expect(leadHook.status).toBe(201);
  expect(anotherHook.status).toBe(201);
  const foreignOrg = await createOrg(t, owner.token);
  const foreignPath = `/api/orgs/${foreignOrg}/webhooks/${ownerHook.body.webhook.id}`;
  expect((await t.api("GET", `${foreignPath}/deliveries`, { token: owner.token })).status).toBe(404);
  expect((await t.api("DELETE", foreignPath, { token: owner.token })).status).toBe(404);
  const list = await t.api("GET", path, { token: lead.token });
  expect(list.body.items.map((hook: { id: string }) => hook.id)).toEqual([leadHook.body.webhook.id]);
  expect((await t.api("GET", `${path}/${ownerHook.body.webhook.id}/deliveries`, { token: lead.token })).status).toBe(404);
  expect((await t.api("GET", `${path}/${anotherHook.body.webhook.id}/deliveries`, { token: lead.token })).status).toBe(404);
  expect((await t.api("GET", `${path}/${leadHook.body.webhook.id}/deliveries`, { token: lead.token })).status).toBe(200);
  expect((await t.api("GET", path, { token: owner.token })).body.items).toHaveLength(3);
  expect((await t.api("DELETE", `${path}/${ownerHook.body.webhook.id}`, { token: lead.token })).status).toBe(404);
  expect((await t.api("DELETE", `${path}/${anotherHook.body.webhook.id}`, { token: lead.token })).status).toBe(404);
  const countEvents = async () => {
    const result = await t.api("GET", `${path}/${leadHook.body.webhook.id}/deliveries`, { token: owner.token });
    return new Set(result.body.items.map((item: { event_id: string }) => item.event_id)).size;
  };
  await buyTickets(t, owner.token, eventId, tt.id);
  await expect.poll(countEvents, { timeout: 4000 }).toBe(1);
  await buyTickets(t, owner.token, unteamed.eventId, unteamed.ticketTypes[0].id);
  await buyTickets(t, owner.token, unrelated.eventId, unrelated.ticketTypes[0].id);
  const countOwnerEvents = async () => {
    const result = await t.api("GET", `${path}/${ownerHook.body.webhook.id}/deliveries`, { token: owner.token });
    return new Set(result.body.items.map((item: { event_id: string }) => item.event_id)).size;
  };
  await expect.poll(countOwnerEvents, { timeout: 4000 }).toBe(3);
  expect(await countEvents()).toBe(1);
  const membership = `/api/orgs/${orgId}/teams/${team.body.team.id}/members/${lead.user.id}`;
  expect((await t.api("DELETE", membership, { token: owner.token })).status).toBe(204);
  await buyTickets(t, owner.token, eventId, tt.id);
  await expect.poll(countOwnerEvents, { timeout: 4000 }).toBe(4);
  expect(await countEvents()).toBe(1);
  expect((await t.api("POST", `/api/orgs/${orgId}/teams/${team.body.team.id}/members`, {
    token: owner.token, body: { user_id: lead.user.id, role: "lead" },
  })).status).toBe(201);
  await buyTickets(t, owner.token, eventId, tt.id);
  await expect.poll(countEvents, { timeout: 4000 }).toBe(2);
  expect((await t.api("DELETE", `${path}/${leadHook.body.webhook.id}`, { token: lead.token })).status).toBe(204);
});
