import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, createOrg } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

const input = { title: "Show", timezone: "UTC", starts_at_local: "2030-06-01T19:00", ends_at_local: "2030-06-01T22:00" };

describe("team event access", () => {
  it("enforces ancestry, membership transitions, foreign teams and lead move boundaries", async () => {
    const owner = await register(t);
    const orgId = await createOrg(t, owner.token);
    const staff = await addMember(t, owner.token, orgId, "staff");
    const lead = await addMember(t, owner.token, orgId, "staff");
    const base = `/api/orgs/${orgId}`;
    const makeTeam = async (path: string, token: string, name: string, parent_team_id?: string) => {
      const r = await t.api("POST", `${path}/teams`, { token, body: { name, ...(parent_team_id ? { parent_team_id } : {}) } });
      expect(r.status).toBe(201);
      return r.body.team.id as string;
    };
    const root = await makeTeam(base, owner.token, "Root");
    const child = await makeTeam(base, owner.token, "Child", root);
    const sibling = await makeTeam(base, owner.token, "Sibling", root);
    const grandchild = await makeTeam(base, owner.token, "Grandchild", child);
    const otherOrg = await createOrg(t, owner.token);
    const foreign = await makeTeam(`/api/orgs/${otherOrg}`, owner.token, "Foreign");
    const create = (token: string, team_id?: string | null) => t.api("POST", `${base}/events`, {
      token, body: { ...input, ...(team_id === undefined ? {} : { team_id }) },
    });
    const parentEvent = await create(owner.token, root);
    const siblingEvent = await create(owner.token, sibling);
    const childEvent = await create(owner.token, child);
    const descendantEvent = await create(owner.token, grandchild);
    const unassigned = await create(owner.token);
    for (const result of [parentEvent, siblingEvent, childEvent, descendantEvent, unassigned]) expect(result.status).toBe(201);
    const path = (result: typeof childEvent) => `${base}/events/${result.body.event.id}`;
    const teamlessCreated = await create(staff.token, sibling);
    expect(teamlessCreated).toMatchObject({ status: 201, body: { event: { team_id: sibling } } });
    expect(await t.api("PATCH", path(siblingEvent), { token: staff.token, body: { title: "Edited by staff" } }))
      .toMatchObject({ status: 200, body: { event: { team_id: sibling, title: "Edited by staff" } } });
    expect((await t.api("POST", `${path(siblingEvent)}/ticket-types`, {
      token: staff.token, body: { name: "Staff GA", price_cents: 0, quantity: 1 },
    })).status).toBe(201);
    expect(await t.api("POST", `${path(siblingEvent)}/publish`, { token: staff.token }))
      .toMatchObject({ status: 200, body: { event: { team_id: sibling, status: "published" } } });
    expect((await create(owner.token, foreign)).status).toBe(404);
    expect((await t.api("PATCH", path(childEvent), { token: owner.token, body: { team_id: foreign } })).status).toBe(404);

    const add = (teamId: string, userId: string, role: "lead" | "member") =>
      t.api("POST", `${base}/teams/${teamId}/members`, { token: owner.token, body: { user_id: userId, role } });
    expect((await add(child, staff.user.id, "member")).status).toBe(201);
    expect((await add(child, lead.user.id, "lead")).status).toBe(201);
    expect((await add(sibling, lead.user.id, "member")).status).toBe(201);
    expect((await add(child, owner.user.id, "member")).status).toBe(201);
    for (const event of [childEvent, descendantEvent, unassigned]) {
      expect((await t.api("GET", path(event), { token: staff.token })).status).toBe(200);
    }
    expect(await t.api("GET", path(childEvent), { token: staff.token }))
      .toMatchObject({ status: 200, body: { event: { team_id: child } } });
    expect(await t.api("GET", path(unassigned), { token: staff.token }))
      .toMatchObject({ status: 200, body: { event: { team_id: null } } });
    for (const event of [parentEvent, siblingEvent]) {
      expect((await t.api("GET", path(event), { token: staff.token })).status).toBe(404);
      expect((await t.api("GET", path(event), { token: owner.token })).status).toBe(200);
    }
    const list = await t.api("GET", `${base}/events`, { token: staff.token });
    expect(list.body.items).toContainEqual(expect.objectContaining({ id: childEvent.body.event.id, team_id: child }));
    expect(list.body.items).toContainEqual(expect.objectContaining({ id: unassigned.body.event.id, team_id: null }));
    const ids = list.body.items.map((event: { id: string }) => event.id);
    expect(ids).toContain(descendantEvent.body.event.id);
    expect(ids).not.toContain(parentEvent.body.event.id);
    expect(ids).not.toContain(siblingEvent.body.event.id);
    expect((await t.api("GET", path(siblingEvent), { token: lead.token })).status).toBe(200);
    expect((await t.api("PATCH", path(childEvent), { token: lead.token, body: { team_id: sibling } })).status).toBe(403);
    expect((await t.api("PATCH", path(unassigned), { token: lead.token, body: { team_id: child } })).status).toBe(403);

    const type = await t.api("POST", `${path(siblingEvent)}/ticket-types`, {
      token: owner.token, body: { name: "GA", price_cents: 0, quantity: 1 },
    });
    expect(type.status).toBe(201);
    expect((await t.api("POST", `${path(siblingEvent)}/ticket-types`, {
      token: staff.token, body: { name: "GA", price_cents: 0, quantity: 1 },
    })).status).toBe(404);
    expect((await t.api("PATCH", `${path(siblingEvent)}/ticket-types/${type.body.ticket_type.id}`, {
      token: staff.token, body: { quantity: 2 },
    })).status).toBe(404);
    expect((await t.api("DELETE", `${base}/teams/${child}/members/${staff.user.id}`, { token: owner.token })).status).toBe(204);
    for (const event of [parentEvent, siblingEvent]) {
      expect((await t.api("GET", path(event), { token: staff.token })).status).toBe(200);
    }
    expect((await create(staff.token, root)).status).toBe(201);
  });

  it("assigns, filters and moves events without exposing hidden ones", async () => {
    const owner = await register(t);
    const orgId = await createOrg(t, owner.token);
    const staff = await addMember(t, owner.token, orgId, "staff");
    const lead = await addMember(t, owner.token, orgId, "staff");
    const base = `/api/orgs/${orgId}`;
    const team = async (name: string, parent_team_id?: string) => {
      const r = await t.api("POST", `${base}/teams`, { token: owner.token, body: { name, ...(parent_team_id ? { parent_team_id } : {}) } });
      expect(r.status).toBe(201);
      return r.body.team.id as string;
    };
    const root = await team("Root");
    const child = await team("Child", root);
    const sibling = await team("Other");
    for (const [person, role] of [[staff, "member"], [lead, "lead"]] as const) {
      expect((await t.api("POST", `${base}/teams/${root}/members`, { token: owner.token, body: { user_id: person.user.id, role } })).status).toBe(201);
    }
    const create = (token: string, team_id?: string | null) => t.api("POST", `${base}/events`, { token, body: { ...input, ...(team_id === undefined ? {} : { team_id }) } });
    const unassigned = await create(staff.token);
    const visible = await create(staff.token, child);
    const hidden = await create(owner.token, sibling);
    expect(unassigned).toMatchObject({ status: 201, body: { event: { team_id: null } } });
    expect(visible).toMatchObject({ status: 201, body: { event: { team_id: child } } });
    expect((await create(staff.token, sibling)).status).toBe(403);
    expect((await create(owner.token, "missing-team")).status).toBe(404);
    const visiblePath = `${base}/events/${visible.body.event.id}`;
    const hiddenPath = `${base}/events/${hidden.body.event.id}`;
    const list = await t.api("GET", `${base}/events?limit=1`, { token: staff.token });
    expect(list.body.items[0].id).toBe(unassigned.body.event.id);
    const next = await t.api("GET", `${base}/events?limit=1&cursor=${list.body.next_cursor}`, { token: staff.token });
    expect(next.body.items.map((e: { id: string }) => e.id)).toEqual([visible.body.event.id]);
    expect(next.body.next_cursor).toBeNull();
    for (const [method, path] of [["GET", hiddenPath], ["PATCH", hiddenPath], ["POST", `${hiddenPath}/publish`], ["POST", `${hiddenPath}/cancel`], ["PUT", `${hiddenPath}/cover`]] as const) {
      expect((await t.api(method, path, { token: staff.token, body: method === "GET" ? undefined : {} })).status).toBe(404);
    }
    expect((await t.api("POST", `${visiblePath}/cancel`, { token: lead.token })).status).toBe(403);
    expect((await t.api("PATCH", visiblePath, { token: staff.token, body: { team_id: root } })).status).toBe(403);
    expect((await t.api("PATCH", visiblePath, { token: lead.token, body: { team_id: root } })).status).toBe(200);
    expect((await t.api("PATCH", visiblePath, { token: lead.token, body: { team_id: null } })).status).toBe(403);
    expect((await t.api("PATCH", visiblePath, { token: owner.token, body: { team_id: null } })).body.event.team_id).toBeNull();
    expect((await t.api("PATCH", visiblePath, { token: owner.token, body: { team_id: "missing-team" } })).status).toBe(404);
    expect((await t.api("POST", `${hiddenPath}/ticket-types`, { token: owner.token, body: { name: "GA", price_cents: 0, quantity: 1 } })).status).toBe(201);
    expect((await t.api("POST", `${hiddenPath}/publish`, { token: owner.token })).status).toBe(200);
    expect(await t.api("GET", `/api/events/${hidden.body.event.id}`)).toMatchObject({ status: 200, body: { event: { team_id: sibling } } });
    const publicList = await t.api("GET", "/api/events");
    expect(publicList.body.items).toContainEqual(expect.objectContaining({ id: hidden.body.event.id, team_id: sibling }));
  });
});
