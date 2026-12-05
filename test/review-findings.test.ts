import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buyTickets, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;

beforeAll(async () => {
  t = await startTestApp();
});
afterAll(async () => {
  await t?.close();
});

it("updates the transferred ticket holder name for registered recipients", async () => {
  const { owner, orgId, eventId, ticketTypes: [ticketType] } = await setupEvent(t);
  const buyer = await register(t, "Original Buyer");
  const recipient = await register(t, "Recipient Name");
  const purchased = await buyTickets(t, buyer.token, eventId, ticketType.id);
  const ticket = purchased.tickets[0]!;

  const moved = await t.api("POST", `/api/tickets/${ticket.id}/transfer`, {
    token: buyer.token,
    body: { to_email: recipient.email },
  });
  expect(moved).toMatchObject({
    status: 200,
    body: { ticket: { holder_email: recipient.email, holder_name: "Recipient Name" } },
  });

  const attendees = await t.api("GET", `/api/orgs/${orgId}/events/${eventId}/attendees?q=${recipient.email}`, {
    token: owner.token,
  });
  expect(attendees.body.items).toMatchObject([
    { id: ticket.id, holder_email: recipient.email, holder_name: "Recipient Name" },
  ]);
  const csv = await t.api("GET", `/api/orgs/${orgId}/events/${eventId}/attendees.csv`, {
    token: owner.token,
  });
  expect(csv.body).toContain(`${ticket.id},${recipient.email},Recipient Name,`);
});

it("resolves org and team resources before validating mutations", async () => {
  const owner = await register(t);
  const org = await t.api("POST", "/api/orgs", {
    token: owner.token,
    body: { name: "Precedence Org", slug: "precedence-org" },
  });
  expect(org.status).toBe(201);
  const orgId = org.body.org.id;
  const members = `/api/orgs/${orgId}/members`;

  expect(await t.api("POST", members, {
    token: owner.token,
    body: { email: `missing-${randomUUID()}@example.com`, role: "invalid" },
  })).toMatchObject({
    status: 404,
    body: { error: { code: "not_found" } },
  });

  const teams = `/api/orgs/${orgId}/teams`;
  expect(await t.api("POST", teams, {
    token: owner.token,
    body: { name: "", parent_team_id: `team_${randomUUID()}` },
  })).toMatchObject({
    status: 404,
    body: { error: { code: "not_found" } },
  });

  const created = await t.api("POST", teams, {
    token: owner.token,
    body: { name: "Precedence Team" },
  });
  expect(created.status).toBe(201);
  expect(await t.api("POST", `${teams}/${created.body.team.id}/members`, {
    token: owner.token,
    body: { user_id: `usr_${randomUUID()}`, role: "invalid" },
  })).toMatchObject({
    status: 404,
    body: { error: { code: "not_found" } },
  });
});
