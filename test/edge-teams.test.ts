import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, buyTickets, createEvent, createOrg } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

// Addendum A edge cases not already covered by teams*.test.ts.
// World: Toronto > {Music > Jazz, Sports}, plus one teamless event.

let t: TestApp;
beforeAll(async () => { t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: "127.0.0.1" }); });
afterAll(async () => { await t?.close(); });

type Person = Awaited<ReturnType<typeof register>>;
const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR9sAAAAASUVORK5CYII=", "base64"));
const eventInput = { title: "Show", description: "", timezone: "UTC", starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T22:00" };

async function multipart(method: string, path: string, token: string, bytes: Uint8Array<ArrayBuffer>, name: string, type: string) {
  const body = new FormData();
  body.set("file", new Blob([bytes], { type }), name);
  const res = await fetch(`${t.url}${path}`, { method, body, headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function world() {
  const owner = await register(t, "Owner");
  const orgId = await createOrg(t, owner.token);
  const base = `/api/orgs/${orgId}`;
  const team = async (name: string, parent_team_id?: string, token = owner.token) => {
    const r = await t.api("POST", `${base}/teams`, { token, body: { name, ...(parent_team_id ? { parent_team_id } : {}) } });
    expect(r.status).toBe(201);
    return r.body.team.id as string;
  };
  const join = (teamId: string, person: Person, role: "lead" | "member", token = owner.token) =>
    t.api("POST", `${base}/teams/${teamId}/members`, { token, body: { user_id: person.user.id, role } });
  const joinOk = async (teamId: string, person: Person, role: "lead" | "member") => expect((await join(teamId, person, role)).status).toBe(201);
  const leave = (teamId: string, person: Person, token = owner.token) =>
    t.api("DELETE", `${base}/teams/${teamId}/members/${person.user.id}`, { token });
  const staff = () => addMember(t, owner.token, orgId, "staff");

  const toronto = await team("Toronto");
  const music = await team("Music", toronto);
  const sports = await team("Sports", toronto);
  const jazz = await team("Jazz", music);
  const member = await staff();
  const lead = await staff();
  const torontoLead = await staff();
  const free = await staff();
  await joinOk(music, member, "member");
  await joinOk(music, lead, "lead");
  await joinOk(toronto, torontoLead, "lead");

  const event = async (teamId: string | null) => {
    const e = await createEvent(t, owner.token, orgId);
    if (teamId) expect((await t.api("PATCH", `${base}/events/${e.eventId}`, { token: owner.token, body: { team_id: teamId } })).status).toBe(200);
    return { id: e.eventId, tt: e.ticketTypes[0].id as string, path: `${base}/events/${e.eventId}` };
  };
  const events = {
    toronto: await event(toronto), music: await event(music), sports: await event(sports),
    jazz: await event(jazz), none: await event(null),
  };
  const buy = (e: { id: string; tt: string }, token = owner.token) => buyTickets(t, token, e.id, e.tt);
  const refund = (purchase: { order: { id: string }; tickets: { id: string }[] }, token: string) =>
    t.api("POST", `${base}/orders/${purchase.order.id}/refunds`, {
      token, body: { ticket_ids: [purchase.tickets[0].id] }, headers: { "idempotency-key": randomUUID() },
    });
  const allPages = async (path: string, token: string) => {
    const items: any[] = [];
    let cursor: string | null = null;
    do {
      const r = await t.api("GET", `${path}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { token });
      expect(r.status).toBe(200);
      items.push(...r.body.items);
      cursor = r.body.next_cursor;
    } while (cursor);
    return items;
  };
  return {
    owner, orgId, base, team, join, leave, staff, toronto, music, sports, jazz,
    member, lead, torontoLead, free, events, buy, refund, allPages,
  };
}
type World = Awaited<ReturnType<typeof world>>;

// Every organizer route that takes an event or something inside it.
async function hiddenEventRoutes(w: World, e: World["events"]["toronto"], token: string) {
  const purchase = await w.buy(e);
  const promo = await t.api("POST", `${e.path}/promo-codes`, {
    token: w.owner.token, body: { code: `P${randomUUID().slice(0, 8)}`, discount_type: "amount", discount_value: 100 },
  });
  expect(promo.status).toBe(201);
  const results: Record<string, number> = {};
  const call = async (label: string, method: string, path: string, body?: unknown) => {
    results[label] = (await t.api(method, path, { token, body })).status;
  };
  await call("GET event", "GET", e.path);
  await call("PATCH event", "PATCH", e.path, { title: "Hijacked" });
  await call("publish", "POST", `${e.path}/publish`);
  await call("create ticket type", "POST", `${e.path}/ticket-types`, { name: "X", price_cents: 100, quantity: 1 });
  await call("create seated ticket type", "POST", `${e.path}/ticket-types`, { name: "Seated", price_cents: 100, seats: ["A1", "A2"] });
  await call("PATCH ticket type", "PATCH", `${e.path}/ticket-types/${e.tt}`, { quantity: 500 });
  await call("attendees", "GET", `${e.path}/attendees`);
  await call("attendees.csv", "GET", `${e.path}/attendees.csv`);
  await call("check-in", "POST", `${e.path}/check-in`, { code: purchase.tickets[0].code });
  await call("list promo codes", "GET", `${e.path}/promo-codes`);
  await call("create promo code", "POST", `${e.path}/promo-codes`, { code: "STAFFX", discount_type: "amount", discount_value: 100 });
  await call("PATCH promo code", "PATCH", `${e.path}/promo-codes/${promo.body.promo_code.id}`, { active: false });
  await call("GET order", "GET", `/api/orders/${purchase.order.id}`);
  await call("refund", "POST", `${w.base}/orders/${purchase.order.id}/refunds`, { ticket_ids: [purchase.tickets[0].id] });
  results["import"] = (await multipart("POST", `${e.path}/attendees/import`, token,
    Uint8Array.from(Buffer.from("email,name,ticket_type\nx@example.com,X,GA 0\n")), "a.csv", "text/csv")).status;
  results["cover"] = (await multipart("PUT", `${e.path}/cover`, token, png, "c.png", "image/png")).status;
  await call("cancel event", "POST", `${e.path}/cancel`);

  // Nothing changed behind the 404s.
  const after = await t.api("GET", e.path, { token: w.owner.token });
  expect(after.body.event).toMatchObject({ title: "Show", status: "published", cover_url: null });
  const order = await t.api("GET", `/api/orders/${purchase.order.id}`, { token: w.owner.token });
  expect(order.body.tickets[0].status).toBe("valid");
  const codes = (await t.api("GET", `${e.path}/promo-codes?limit=100`, { token: w.owner.token })).body.items;
  expect(codes.map((c: { code: string }) => c.code)).not.toContain("STAFFX");
  expect(codes.find((c: { id: string }) => c.id === promo.body.promo_code.id).active).toBe(true);
  return results;
}

describe("access never flows up or sideways", () => {
  let w: World;
  beforeAll(async () => { w = await world(); });

  it("Music member gets 404 on every organizer route of a Toronto (ancestor) event", async () => {
    const results = await hiddenEventRoutes(w, w.events.toronto, w.member.token);
    expect(Object.entries(results).filter(([, s]) => s !== 404)).toEqual([]);
  });

  it("Music member gets 404 on every organizer route of a Toronto > Sports (sibling) event", async () => {
    const results = await hiddenEventRoutes(w, w.events.sports, w.member.token);
    expect(Object.entries(results).filter(([, s]) => s !== 404)).toEqual([]);
  });

  it("Music lead also gets 404 (not 403) on ancestor and sibling events, including refunds", async () => {
    for (const e of [w.events.toronto, w.events.sports]) {
      const results = await hiddenEventRoutes(w, e, w.lead.token);
      expect(Object.entries(results).filter(([, s]) => s !== 404)).toEqual([]);
    }
  });

  it("Music member covers Music, Music > Jazz and teamless events", async () => {
    for (const e of [w.events.music, w.events.jazz, w.events.none]) {
      expect((await t.api("GET", e.path, { token: w.member.token })).status).toBe(200);
      expect((await t.api("GET", `${e.path}/attendees`, { token: w.member.token })).status).toBe(200);
    }
  });

  it("Music member's event list and org order list exclude ancestor and sibling events", async () => {
    const own = await Promise.all(Object.values(w.events).map((e) => w.buy(e)));
    const eventIds = (await w.allPages(`${w.base}/events`, w.member.token)).map((e) => e.id).sort();
    expect(eventIds).toEqual([w.events.music.id, w.events.jazz.id, w.events.none.id].sort());
    const orderIds = new Set((await w.allPages(`${w.base}/orders`, w.member.token)).map((o) => o.id));
    const [toronto, music, sports, jazz, none] = own.map((p) => p.order.id);
    for (const id of [music, jazz, none]) expect(orderIds.has(id)).toBe(true);
    for (const id of [toronto, sports]) expect(orderIds.has(id)).toBe(false);
  });

  it("Music member cannot create an event assigned to the Toronto ancestor team, but can assign Jazz", async () => {
    const up = await t.api("POST", `${w.base}/events`, { token: w.member.token, body: { ...eventInput, team_id: w.toronto } });
    expect(up.status).toBe(403);
    const down = await t.api("POST", `${w.base}/events`, { token: w.member.token, body: { ...eventInput, team_id: w.jazz } });
    expect(down).toMatchObject({ status: 201, body: { event: { team_id: w.jazz } } });
  });

  it("any org member can list teams and the members of teams they are not in", async () => {
    expect((await t.api("GET", `${w.base}/teams`, { token: w.member.token })).body.items).toHaveLength(4);
    const sports = await t.api("GET", `${w.base}/teams/${w.sports}/members`, { token: w.member.token });
    expect(sports).toMatchObject({ status: 200, body: { items: [] } });
    const stranger = await register(t);
    expect((await t.api("GET", `${w.base}/teams/${w.sports}/members`, { token: stranger.token })).status).toBe(404);
  });
});

describe("staff in no team", () => {
  let w: World;
  beforeAll(async () => { w = await world(); });

  it("see every event, attendee list and order in the org", async () => {
    const own = await Promise.all(Object.values(w.events).map((e) => w.buy(e)));
    for (const e of Object.values(w.events)) {
      expect((await t.api("GET", e.path, { token: w.free.token })).status).toBe(200);
      expect((await t.api("GET", `${e.path}/attendees`, { token: w.free.token })).status).toBe(200);
    }
    expect((await w.allPages(`${w.base}/events`, w.free.token)).length).toBe(5);
    const orderIds = new Set((await w.allPages(`${w.base}/orders`, w.free.token)).map((o) => o.id));
    for (const p of own) expect(orderIds.has(p.order.id)).toBe(true);
  });

  it("can check in tickets for an event owned by a team", async () => {
    const p = await w.buy(w.events.jazz);
    const scan = await t.api("POST", `${w.events.jazz.path}/check-in`, { token: w.free.token, body: { code: p.tickets[0].code } });
    expect(scan).toMatchObject({ status: 200, body: { ticket: { status: "checked_in" } } });
  });

  it("cannot refund, view the ledger or move an event between teams", async () => {
    const p = await w.buy(w.events.music);
    expect((await w.refund(p, w.free.token)).status).toBe(403);
    expect((await t.api("GET", `${w.base}/ledger`, { token: w.free.token })).status).toBe(403);
    const move = await t.api("PATCH", w.events.music.path, { token: w.free.token, body: { team_id: w.sports } });
    expect(move.status).toBe(403);
    expect((await t.api("GET", w.events.music.path, { token: w.owner.token })).body.event.team_id).toBe(w.music);
  });
});

describe("lead-only privileges", () => {
  let w: World;
  beforeAll(async () => { w = await world(); });

  it("a team member (not lead) cannot refund, view the ledger or create webhooks, even for covered events", async () => {
    const p = await w.buy(w.events.music);
    expect((await w.refund(p, w.member.token)).status).toBe(403);
    expect((await t.api("GET", `${w.base}/ledger`, { token: w.member.token })).status).toBe(403);
    const hook = await t.api("POST", `${w.base}/webhooks`, { token: w.member.token, body: { url: "http://127.0.0.1/hook", events: ["order.paid"] } });
    expect(hook.status).toBe(403);
  });

  it("Music lead refunds Music and Jazz orders, gets 403 on teamless ones", async () => {
    expect((await w.refund(await w.buy(w.events.music), w.lead.token)).status).toBe(201);
    expect((await w.refund(await w.buy(w.events.jazz), w.lead.token)).status).toBe(201);
    expect((await w.refund(await w.buy(w.events.none), w.lead.token)).status).toBe(403);
  });

  it("Toronto lead leads the whole subtree and can refund a Jazz order", async () => {
    expect((await w.refund(await w.buy(w.events.jazz), w.torontoLead.token)).status).toBe(201);
    expect((await w.refund(await w.buy(w.events.sports), w.torontoLead.token)).status).toBe(201);
  });

  it("Music lead's ledger and summary exclude Toronto, Sports and teamless entries", async () => {
    const lw = await world();
    const music = await lw.buy(lw.events.music);
    const jazz = await lw.buy(lw.events.jazz);
    const others = [await lw.buy(lw.events.toronto), await lw.buy(lw.events.sports), await lw.buy(lw.events.none)];
    expect((await lw.refund(jazz, lw.owner.token)).status).toBe(201);
    const ledger = await t.api("GET", `${lw.base}/ledger?limit=100`, { token: lw.lead.token });
    expect(ledger.status).toBe(200);
    const orderIds = ledger.body.items.map((e: { order_id: string }) => e.order_id);
    expect(new Set(orderIds)).toEqual(new Set([music.order.id, jazz.order.id]));
    for (const o of others) expect(orderIds).not.toContain(o.order.id);
    expect(ledger.body.summary).toEqual({ gross_cents: 5000, refunded_cents: 2500, net_cents: 2500, fees_cents: 0, tax_cents: 0 });
    const toronto = await t.api("GET", `${lw.base}/ledger?limit=100`, { token: lw.torontoLead.token });
    expect(toronto.body.summary.gross_cents).toBe(10000);
    expect(toronto.body.items.map((e: { order_id: string }) => e.order_id)).not.toContain(others[2].order.id);
  });

  it("a lead removed from their last team loses refunds and the ledger", async () => {
    const lw = await world();
    expect((await lw.leave(lw.music, lw.lead)).status).toBe(204);
    expect((await lw.refund(await lw.buy(lw.events.music), lw.lead.token)).status).toBe(403);
    expect((await t.api("GET", `${lw.base}/ledger`, { token: lw.lead.token })).status).toBe(403);
  });
});

describe("managing teams as a lead", () => {
  let w: World;
  beforeAll(async () => { w = await world(); });

  it("Music lead creates child teams under Music and Jazz only", async () => {
    const underMusic = await t.api("POST", `${w.base}/teams`, { token: w.lead.token, body: { name: "Pop", parent_team_id: w.music } });
    expect(underMusic).toMatchObject({ status: 201, body: { team: { parent_team_id: w.music } } });
    expect((await t.api("POST", `${w.base}/teams`, { token: w.lead.token, body: { name: "Bebop", parent_team_id: w.jazz } })).status).toBe(201);
    for (const parent of [w.toronto, w.sports]) {
      expect((await t.api("POST", `${w.base}/teams`, { token: w.lead.token, body: { name: "No", parent_team_id: parent } })).status).toBe(403);
    }
  });

  it("a team member (not lead) cannot create a child team under their own team", async () => {
    const r = await t.api("POST", `${w.base}/teams`, { token: w.member.token, body: { name: "No", parent_team_id: w.music } });
    expect(r.status).toBe(403);
  });

  it("a lead cannot rename, move or delete teams in their own subtree", async () => {
    expect((await t.api("PATCH", `${w.base}/teams/${w.jazz}`, { token: w.lead.token, body: { name: "Renamed" } })).status).toBe(403);
    expect((await t.api("PATCH", `${w.base}/teams/${w.jazz}`, { token: w.lead.token, body: { parent_team_id: null } })).status).toBe(403);
    const leaf = await w.team("Leaf", w.music);
    expect((await t.api("DELETE", `${w.base}/teams/${leaf}`, { token: w.lead.token })).status).toBe(403);
  });

  it("Music lead cannot add a user who is only in the Toronto ancestor team", async () => {
    const person = await w.staff();
    expect((await w.join(w.toronto, person, "member")).status).toBe(201);
    expect((await w.join(w.music, person, "member", w.lead.token)).status).toBe(403);
    expect((await w.join(w.jazz, person, "member", w.lead.token)).status).toBe(403);
  });

  it("Music lead can add a Jazz member to Music, even as lead", async () => {
    const person = await w.staff();
    expect((await w.join(w.jazz, person, "member")).status).toBe(201);
    const added = await w.join(w.music, person, "lead", w.lead.token);
    expect(added).toMatchObject({ status: 201, body: { team_id: w.music, role: "lead" } });
  });

  it("a lead adding a user who is not an org member gets 404", async () => {
    const outsider = await register(t);
    expect((await w.join(w.music, outsider, "member", w.lead.token)).status).toBe(404);
  });

  it("a lead cannot remove a user from their last team; the owner can", async () => {
    const person = await w.staff();
    expect((await w.join(w.jazz, person, "member")).status).toBe(201);
    expect((await w.leave(w.jazz, person, w.lead.token)).status).toBe(403);
    const members = await t.api("GET", `${w.base}/teams/${w.jazz}/members`, { token: w.owner.token });
    expect(members.body.items.map((m: { user: { id: string } }) => m.user.id)).toContain(person.user.id);
    expect((await w.leave(w.jazz, person)).status).toBe(204);
  });

  it("a lead cannot remove themselves from their last team", async () => {
    const solo = await w.staff();
    const team = await w.team("Solo", w.music);
    expect((await w.join(team, solo, "lead")).status).toBe(201);
    expect((await w.leave(team, solo, solo.token)).status).toBe(403);
    const members = await t.api("GET", `${w.base}/teams/${team}/members`, { token: w.owner.token });
    expect(members.body.items).toEqual([expect.objectContaining({ user: expect.objectContaining({ id: solo.user.id }), role: "lead" })]);
  });

  it("Music lead cannot manage Sports members", async () => {
    const person = await w.staff();
    expect((await w.join(w.sports, person, "member")).status).toBe(201);
    expect((await w.join(w.music, person, "member")).status).toBe(201);
    expect((await w.leave(w.sports, person, w.lead.token)).status).toBe(403);
  });
});

describe("team tree constraints", () => {
  let w: World;
  beforeAll(async () => { w = await world(); });

  const chain = async (depth: number, root?: string) => {
    const ids: string[] = [];
    for (let i = 0; i < depth; i++) ids.push(await w.team(`L${i + 1}`, i === 0 ? root : ids[i - 1]));
    return ids;
  };

  it("level 5 is allowed, level 6 is 400 team_too_deep and nothing is created", async () => {
    const ids = await chain(5);
    const before = (await w.allPages(`${w.base}/teams`, w.owner.token)).length;
    const r = await t.api("POST", `${w.base}/teams`, { token: w.owner.token, body: { name: "L6", parent_team_id: ids[4] } });
    expect(r).toMatchObject({ status: 400, body: { error: { code: "team_too_deep" } } });
    expect((await w.allPages(`${w.base}/teams`, w.owner.token)).length).toBe(before);
  });

  it("moving a 2-level subtree so its leaf lands at level 5 is ok; one level deeper is team_too_deep", async () => {
    const target = await chain(4);
    const [top] = await chain(2);
    const ok = await t.api("PATCH", `${w.base}/teams/${top}`, { token: w.owner.token, body: { parent_team_id: target[2] } });
    expect(ok).toMatchObject({ status: 200, body: { team: { parent_team_id: target[2] } } });
    const deep = await t.api("PATCH", `${w.base}/teams/${top}`, { token: w.owner.token, body: { parent_team_id: target[3] } });
    expect(deep).toMatchObject({ status: 400, body: { error: { code: "team_too_deep" } } });
    const teams = await w.allPages(`${w.base}/teams`, w.owner.token);
    expect(teams.find((x) => x.id === top).parent_team_id).toBe(target[2]);
  });

  it("moving a team under its own grandchild is team_cycle even when combined with a rename", async () => {
    const r = await t.api("PATCH", `${w.base}/teams/${w.toronto}`, { token: w.owner.token, body: { name: "X", parent_team_id: w.jazz } });
    expect(r).toMatchObject({ status: 400, body: { error: { code: "team_cycle" } } });
    const teams = await w.allPages(`${w.base}/teams`, w.owner.token);
    expect(teams.find((x) => x.id === w.toronto)).toMatchObject({ name: "Toronto", parent_team_id: null });
  });

  it("moving a team under an unknown or foreign-org team is 404", async () => {
    const other = await world();
    for (const parent of [`team_${randomUUID()}`, other.toronto]) {
      const r = await t.api("PATCH", `${w.base}/teams/${w.jazz}`, { token: w.owner.token, body: { parent_team_id: parent } });
      expect(r.status).toBe(404);
    }
  });

  it("deleting a leaf team with only members returns 204 and the former member regains full access", async () => {
    const person = await w.staff();
    const leaf = await w.team("Temp", w.sports);
    expect((await w.join(leaf, person, "member")).status).toBe(201);
    expect((await t.api("GET", w.events.music.path, { token: person.token })).status).toBe(404);
    expect((await t.api("DELETE", `${w.base}/teams/${leaf}`, { token: w.owner.token })).status).toBe(204);
    expect((await t.api("GET", w.events.music.path, { token: person.token })).status).toBe(200);
  });

  it("a team that only holds a cancelled event is still not empty", async () => {
    const leaf = await w.team("Cancelled", w.sports);
    const e = await t.api("POST", `${w.base}/events`, { token: w.owner.token, body: { ...eventInput, team_id: leaf } });
    expect(e.status).toBe(201);
    expect((await t.api("POST", `${w.base}/events/${e.body.event.id}/cancel`, { token: w.owner.token })).status).toBe(200);
    expect(await t.api("DELETE", `${w.base}/teams/${leaf}`, { token: w.owner.token }))
      .toMatchObject({ status: 409, body: { error: { code: "team_not_empty" } } });
  });
});

describe("moving events between teams", () => {
  let w: World;
  beforeAll(async () => { w = await world(); });

  it("Toronto lead moves a Music event to Sports (leads both through the ancestor)", async () => {
    const r = await t.api("PATCH", w.events.music.path, { token: w.torontoLead.token, body: { team_id: w.sports } });
    expect(r).toMatchObject({ status: 200, body: { event: { team_id: w.sports } } });
    expect((await t.api("PATCH", w.events.music.path, { token: w.owner.token, body: { team_id: w.music } })).status).toBe(200);
  });

  it("Music lead cannot move a Music event up to Toronto; the event is unchanged", async () => {
    const r = await t.api("PATCH", w.events.music.path, { token: w.lead.token, body: { team_id: w.toronto } });
    expect(r.status).toBe(403);
    expect((await t.api("GET", w.events.music.path, { token: w.owner.token })).body.event.team_id).toBe(w.music);
  });

  it("Music lead can move a Music event down to Jazz and back", async () => {
    expect((await t.api("PATCH", w.events.music.path, { token: w.lead.token, body: { team_id: w.jazz } })).status).toBe(200);
    expect((await t.api("PATCH", w.events.music.path, { token: w.lead.token, body: { team_id: w.music } })).status).toBe(200);
  });

  it("a lead moving a led event to another org's team gets 404", async () => {
    const other = await world();
    const r = await t.api("PATCH", w.events.music.path, { token: w.lead.token, body: { team_id: other.music } });
    expect(r.status).toBe(404);
  });

  it("a lead can edit other fields of a led event without touching team_id", async () => {
    const r = await t.api("PATCH", w.events.jazz.path, { token: w.lead.token, body: { title: "Edited", team_id: w.jazz } });
    expect(r).toMatchObject({ status: 200, body: { event: { title: "Edited", team_id: w.jazz } } });
  });
});

describe("org membership and teams", () => {
  it("removing a user from the org clears their teams; re-added as staff they cover every event", async () => {
    const w = await world();
    expect((await t.api("GET", w.events.toronto.path, { token: w.member.token })).status).toBe(404);
    expect((await t.api("DELETE", `${w.base}/members/${w.member.user.id}`, { token: w.owner.token })).status).toBe(204);
    expect((await t.api("GET", w.events.music.path, { token: w.member.token })).status).toBe(404);
    expect((await t.api("POST", `${w.base}/members`, { token: w.owner.token, body: { email: w.member.email, role: "staff" } })).status).toBe(201);
    const members = await t.api("GET", `${w.base}/teams/${w.music}/members`, { token: w.owner.token });
    expect(members.body.items.map((m: { user: { id: string } }) => m.user.id)).not.toContain(w.member.user.id);
    expect((await t.api("GET", w.events.toronto.path, { token: w.member.token })).status).toBe(200);
  });

  it("removing a lead from the org leaves their webhook in place but they lose access", async () => {
    const w = await world();
    const hook = await t.api("POST", `${w.base}/webhooks`, { token: w.lead.token, body: { url: "http://127.0.0.1/hook", events: ["order.paid"] } });
    expect(hook.status).toBe(201);
    expect((await t.api("DELETE", `${w.base}/members/${w.lead.user.id}`, { token: w.owner.token })).status).toBe(204);
    expect((await t.api("GET", `${w.base}/webhooks`, { token: w.lead.token })).status).toBe(404);
  });
});

describe("promo codes are filtered by team cover", () => {
  it("Music lead can manage promo codes on a Jazz event; Music member can list them", async () => {
    const w = await world();
    const made = await t.api("POST", `${w.events.jazz.path}/promo-codes`, {
      token: w.lead.token, body: { code: "JAZZ10", discount_type: "percent", discount_value: 10 },
    });
    expect(made.status).toBe(201);
    expect((await t.api("GET", `${w.events.jazz.path}/promo-codes`, { token: w.member.token })).body.items).toHaveLength(1);
    expect((await t.api("GET", `${w.events.jazz.path}/promo-codes`, { token: w.free.token })).body.items).toHaveLength(1);
  });

  it("promo codes on hidden events still work for buyers (public route unaffected)", async () => {
    const w = await world();
    expect((await t.api("POST", `${w.events.sports.path}/promo-codes`, {
      token: w.owner.token, body: { code: "SPORT5", discount_type: "amount", discount_value: 500 },
    })).status).toBe(201);
    const r = await t.api("POST", `/api/events/${w.events.sports.id}/orders`, {
      token: w.member.token, body: { items: [{ ticket_type_id: w.events.sports.tt, quantity: 1 }], promo_code: "sport5" },
      headers: { "idempotency-key": randomUUID() },
    });
    expect(r).toMatchObject({ status: 201, body: { order: { discount_cents: 500 } } });
    expect((await t.api("GET", `/api/orders/${r.body.order.id}`, { token: w.member.token })).status).toBe(200);
  });
});
