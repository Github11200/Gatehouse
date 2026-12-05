import { afterAll, beforeAll, expect, it } from "vitest";
import { addMember, buyTickets, createEvent, createOrg } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

it("filters nested event access before pagination without restricting buyers", async () => {
  const owner = await register(t);
  const org = await createOrg(t, owner.token);
  const staff = await addMember(t, owner.token, org, "staff");
  const team = async (name: string, parent_team_id?: string) => {
    const r = await t.api("POST", `/api/orgs/${org}/teams`, { token: owner.token, body: { name, ...(parent_team_id && { parent_team_id }) } });
    expect(r.status).toBe(201);
    return r.body.team.id as string;
  };
  const root = await team("Root");
  const child = await team("Child", root);
  const sibling = await team("Sibling");
  expect((await t.api("POST", `/api/orgs/${org}/teams/${root}/members`, {
    token: owner.token, body: { user_id: staff.user.id, role: "member" },
  })).status).toBe(201);
  const hidden = await createEvent(t, owner.token, org);
  const covered = await createEvent(t, owner.token, org);
  const unassigned = await createEvent(t, owner.token, org);
  for (const [eventId, team_id] of [[hidden.eventId, sibling], [covered.eventId, child]]) {
    expect((await t.api("PATCH", `/api/orgs/${org}/events/${eventId}`, { token: owner.token, body: { team_id } })).status).toBe(200);
  }
  const buyer = await register(t);
  const hiddenOrder = await buyTickets(t, buyer.token, hidden.eventId, hidden.ticketTypes[0].id);
  const visibleOrder = await buyTickets(t, buyer.token, covered.eventId, covered.ticketTypes[0].id);
  const ownHidden = await buyTickets(t, staff.token, hidden.eventId, hidden.ticketTypes[0].id);
  const unassignedOrder = await buyTickets(t, buyer.token, unassigned.eventId, unassigned.ticketTypes[0].id);
  const list = await t.api("GET", `/api/orgs/${org}/orders?limit=1`, { token: staff.token });
  expect(list.status).toBe(200);
  expect(list.body.items[0].id).toBe(visibleOrder.order.id);
  expect(list.body.next_cursor).toBeTruthy();
  const next = await t.api("GET", `/api/orgs/${org}/orders?limit=1&cursor=${encodeURIComponent(list.body.next_cursor)}`, { token: staff.token });
  expect(next.status).toBe(200);
  expect(next.body.items.map((o: { id: string }) => o.id)).toEqual([unassignedOrder.order.id]);
  expect(next.body.next_cursor).toBeNull();
  expect((await t.api("GET", `/api/orders/${hiddenOrder.order.id}`, { token: staff.token })).status).toBe(404);
  for (const action of ["pay", "cancel"]) {
    expect((await t.api("POST", `/api/orders/${hiddenOrder.order.id}/${action}`, { token: staff.token, body: {} })).status).toBe(404);
  }
  for (const [person, purchase] of [[staff, ownHidden], [buyer, hiddenOrder]] as const) {
    const detail = await t.api("GET", `/api/orders/${purchase.order.id}`, { token: person.token });
    expect(detail.status).toBe(200);
    expect(detail.body.tickets[0]).toMatchObject({ id: purchase.tickets[0].id, code: purchase.tickets[0].code });
    const tickets = await t.api("GET", "/api/me/tickets", { token: person.token });
    expect(tickets.status).toBe(200);
    expect(tickets.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: purchase.tickets[0].id, code: purchase.tickets[0].code })]));
  }
  const hiddenScan = await t.api("POST", `/api/orgs/${org}/events/${hidden.eventId}/check-in`, { token: staff.token, body: { code: hiddenOrder.tickets[0].code } });
  expect(hiddenScan.status).toBe(404);
  expect(hiddenScan.body.error.message).toContain("Event");
  const coveredScan = await t.api("POST", `/api/orgs/${org}/events/${covered.eventId}/check-in`, { token: staff.token, body: { code: visibleOrder.tickets[0].code } });
  expect(coveredScan.status).toBe(200);
  expect(coveredScan.body.ticket).toMatchObject({ id: visibleOrder.tickets[0].id, status: "checked_in" });
  for (const event of [hidden, covered, unassigned]) {
    const base = `/api/orgs/${org}/events/${event.eventId}`;
    const status = event === hidden ? 404 : 200;
    expect((await t.api("GET", `${base}/attendees`, { token: staff.token })).status).toBe(status);
    expect((await t.api("GET", `${base}/attendees.csv`, { token: staff.token })).status).toBe(status);
    const form = new FormData();
    form.append("file", new Blob(["email,name,ticket_type\n"], { type: "text/csv" }), "attendees.csv");
    const imported = await fetch(t.url + `${base}/attendees/import`, { method: "POST", headers: { authorization: `Bearer ${staff.token}` }, body: form });
    expect(imported.status).toBe(status);
    const scan = await t.api("POST", `${base}/check-in`, { token: staff.token, body: { code: "not-a-ticket" } });
    expect(scan.status).toBe(404);
    expect(scan.body.error.message).toContain(event === hidden ? "Event" : "Ticket");
  }
});
