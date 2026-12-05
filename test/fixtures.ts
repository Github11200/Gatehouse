import { randomBytes } from "node:crypto";
import { register, type TestApp } from "./helpers.js";

// API-driven fixtures shared by every integration test. Extend, don't change signatures.

export const CARD_OK = "4242424242424242";
export const CARD_DECLINED = "4000000000000002";

export interface TicketTypeInput { name?: string; price_cents?: number; quantity?: number; max_per_order?: number; sales_start?: string; sales_end?: string }

export async function createOrg(t: TestApp, token: string): Promise<string> {
  const slug = `org-${randomBytes(5).toString("hex")}`;
  const r = await t.api("POST", "/api/orgs", { token, body: { name: "Test Org", slug } });
  if (r.status !== 201) throw new Error(`createOrg ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.org.id;
}

export async function createEvent(t: TestApp, token: string, orgId: string, ticketTypes: TicketTypeInput[] = [{}], publish = true) {
  const ev = await t.api("POST", `/api/orgs/${orgId}/events`, {
    token,
    body: { title: "Show", description: "", timezone: "America/Toronto", starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T22:00" },
  });
  if (ev.status !== 201) throw new Error(`createEvent ${ev.status} ${JSON.stringify(ev.body)}`);
  const eventId: string = ev.body.event.id;
  const types: any[] = [];
  for (const [i, tt] of ticketTypes.entries()) {
    const r = await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/ticket-types`, {
      token,
      body: { name: `GA ${i}`, price_cents: 2500, quantity: 100, max_per_order: 10, ...tt },
    });
    if (r.status !== 201) throw new Error(`createTicketType ${r.status} ${JSON.stringify(r.body)}`);
    types.push(r.body.ticket_type);
  }
  if (publish) {
    const p = await t.api("POST", `/api/orgs/${orgId}/events/${eventId}/publish`, { token });
    if (p.status !== 200) throw new Error(`publish ${p.status} ${JSON.stringify(p.body)}`);
  }
  return { eventId, ticketTypes: types };
}

// Owner + org + published event with the given ticket types.
export async function setupEvent(t: TestApp, ticketTypes: TicketTypeInput[] = [{}]) {
  const owner = await register(t, "Owner");
  const orgId = await createOrg(t, owner.token);
  const { eventId, ticketTypes: types } = await createEvent(t, owner.token, orgId, ticketTypes);
  return { owner, orgId, eventId, ticketTypes: types };
}

export async function addMember(t: TestApp, ownerToken: string, orgId: string, role: "owner" | "staff") {
  const m = await register(t, role);
  const r = await t.api("POST", `/api/orgs/${orgId}/members`, { token: ownerToken, body: { email: m.email, role } });
  if (r.status !== 201) throw new Error(`addMember ${r.status} ${JSON.stringify(r.body)}`);
  return m;
}

export const order = (t: TestApp, token: string, eventId: string, items: { ticket_type_id: string; quantity: number }[], key = randomBytes(8).toString("hex")) =>
  t.api("POST", `/api/events/${eventId}/orders`, { token, body: { items }, headers: { "idempotency-key": key } });

// Creates and pays an order; returns {order, tickets} (tickets include codes).
export async function buyTickets(t: TestApp, token: string, eventId: string, ticketTypeId: string, quantity = 1) {
  const o = await order(t, token, eventId, [{ ticket_type_id: ticketTypeId, quantity }]);
  if (o.status !== 201) throw new Error(`order ${o.status} ${JSON.stringify(o.body)}`);
  if (o.body.order.status === "paid") return o.body;
  const p = await t.api("POST", `/api/orders/${o.body.order.id}/pay`, { token, body: { card_number: CARD_OK } });
  if (p.status !== 200) throw new Error(`pay ${p.status} ${JSON.stringify(p.body)}`);
  return p.body;
}

// Org owned by ownerToken with one published event carrying the given ticket types.
export async function createOrgWithPublishedEvent(t: TestApp, ownerToken: string, ticketTypes: TicketTypeInput[] = [{}]) {
  const orgId = await createOrg(t, ownerToken);
  const { eventId, ticketTypes: types } = await createEvent(t, ownerToken, orgId, ticketTypes);
  return { orgId, eventId, ticketTypes: types };
}

export const pay = (t: TestApp, token: string, orderId: string, card_number: unknown = CARD_OK) =>
  t.api("POST", `/api/orders/${orderId}/pay`, { token, body: { card_number } });
