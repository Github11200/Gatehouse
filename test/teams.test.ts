import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

async function setup(slug: string) {
  const owner = await register(t);
  const org = (await t.api("POST", "/api/orgs", { token: owner.token, body: { name: "Teams", slug } })).body.org;
  const path = `/api/orgs/${org.id}/teams`;
  const create = async (name: string, parent?: string, token = owner.token) => {
    const r = await t.api("POST", path, { token, body: { name, ...(parent ? { parent_team_id: parent } : {}) } });
    expect(r.status).toBe(201);
    return r.body.team.id as string;
  };
  const addOrg = async (person: Awaited<ReturnType<typeof register>>) => {
    expect((await t.api("POST", `/api/orgs/${org.id}/members`, { token: owner.token, body: { email: person.email, role: "staff" } })).status).toBe(201);
  };
  const add = (team: string, person: Awaited<ReturnType<typeof register>>, role = "member", token = owner.token) =>
    t.api("POST", `${path}/${team}/members`, { token, body: { user_id: person.user.id, role } });
  const remove = (team: string, person: Awaited<ReturnType<typeof register>>, token = owner.token) =>
    t.api("DELETE", `${path}/${team}/members/${person.user.id}`, { token });
  return { owner, org, path, create, addOrg, add, remove };
}

describe("team management", () => {
  it("creates and lists teams", async () => {
    const owner = await register(t);
    const org = (await t.api("POST", "/api/orgs", { token: owner.token, body: { name: "Teams", slug: "teams-basic" } })).body.org;
    const path = `/api/orgs/${org.id}/teams`;
    const created = await t.api("POST", path, { token: owner.token, body: { name: "Root" } });
    expect(created).toMatchObject({ status: 201, body: { team: { id: expect.stringMatching(/^team_/), name: "Root", parent_team_id: null } } });
    expect(await t.api("GET", path, { token: owner.token })).toMatchObject({
      status: 200, body: { items: [{ id: created.body.team.id, name: "Root", parent_team_id: null }], next_cursor: null },
    });
  });

  it("paginates teams and members with scoped cursors", async () => {
    const { owner, path, create, addOrg, add } = await setup("teams-pagination");
    const staff = await register(t);
    await addOrg(staff);
    const a = await create("A");
    const b = await create("B", a);
    expect((await add(a, owner, "lead")).status).toBe(201);
    expect((await add(a, staff)).status).toBe(201);
    const first = await t.api("GET", `${path}?limit=1`, { token: staff.token });
    expect(first.body).toMatchObject({ items: [{ id: a, name: "A", parent_team_id: null }], next_cursor: expect.any(String) });
    const next = await t.api("GET", `${path}?limit=1&cursor=${first.body.next_cursor}`, { token: staff.token });
    expect(next.body).toEqual({ items: [{ id: b, name: "B", parent_team_id: a }], next_cursor: null });
    const members = await t.api("GET", `${path}/${a}/members?limit=1`, { token: staff.token });
    expect(members.body).toMatchObject({ items: [{ user: owner.user, role: "lead" }], next_cursor: expect.any(String) });
    expect((await t.api("GET", `${path}/${a}/members?limit=1&cursor=${members.body.next_cursor}`, { token: staff.token })).body)
      .toEqual({ items: [{ user: staff.user, role: "member" }], next_cursor: null });
    expect((await t.api("GET", `${path}/${b}/members?cursor=${members.body.next_cursor}`, { token: owner.token })).status).toBe(400);
    expect((await t.api("GET", `${path}?limit=0`, { token: staff.token })).status).toBe(400);
  });

  it("defaults to 50 and caps at 100 for both team and member lists", async () => {
    const { owner, org, path, create } = await setup("teams-page-limits");
    const team = await create("Members");
    const db = createPool(t.config.databaseUrl);
    try {
      await db.query(
        `INSERT INTO teams (id, org_id, name)
         SELECT 'team_fixture_' || n, $1, 'Team ' || n FROM generate_series(1, 100) n`, [org.id],
      );
      await db.query(
        `INSERT INTO users (id, email, email_lower, name, password_hash)
         SELECT 'user_fixture_' || n, 'fixture' || n || '@example.com', 'fixture' || n || '@example.com', 'Fixture', 'unused'
         FROM generate_series(1, 101) n`,
      );
      await db.query(
        `INSERT INTO memberships (org_id, user_id, role)
         SELECT $1, 'user_fixture_' || n, 'staff' FROM generate_series(1, 101) n`, [org.id],
      );
      await db.query(
        `INSERT INTO team_memberships (org_id, team_id, user_id, role)
         SELECT $1, $2, 'user_fixture_' || n, 'member' FROM generate_series(1, 101) n`, [org.id, team],
      );
    } finally {
      await db.end();
    }
    for (const list of [path, `${path}/${team}/members`]) {
      const first = await t.api("GET", list, { token: owner.token });
      expect(first.status).toBe(200);
      expect(first.body.items).toHaveLength(50);
      expect(first.body.next_cursor).toEqual(expect.any(String));
      const rest = await t.api("GET", `${list}?cursor=${first.body.next_cursor}`, { token: owner.token });
      expect(rest.body.items).toHaveLength(50);
      expect(rest.body.next_cursor).toEqual(expect.any(String));
      const last = await t.api("GET", `${list}?cursor=${rest.body.next_cursor}`, { token: owner.token });
      expect(last.body.items).toHaveLength(1);
      expect(last.body.next_cursor).toBeNull();
      const capped = await t.api("GET", `${list}?limit=101`, { token: owner.token });
      expect(capped.body.items).toHaveLength(100);
      expect(capped.body.next_cursor).toEqual(expect.any(String));
      const tail = await t.api("GET", `${list}?limit=101&cursor=${capped.body.next_cursor}`, { token: owner.token });
      expect(tail.body.items).toHaveLength(1);
      expect(tail.body.next_cursor).toBeNull();
    }
  });

  it("enforces hierarchy, cycles, moved subtree depth and nonempty deletion", async () => {
    const { owner, path, create } = await setup("teams-hierarchy");
    const a = await create("A");
    const b = await create("B", a);
    const c = await create("C", b);
    const d = await create("D", c);
    const e = await create("E", d);
    const fail = async (method: string, url: string, body: unknown, status: number, code: string) =>
      expect(await t.api(method, url, { token: owner.token, body })).toMatchObject({ status, body: { error: { code } } });
    await fail("POST", path, { name: "Too deep", parent_team_id: e }, 400, "team_too_deep");
    await fail("PATCH", `${path}/${a}`, { parent_team_id: a }, 400, "team_cycle");
    await fail("PATCH", `${path}/${a}`, { parent_team_id: c }, 400, "team_cycle");
    const unchanged = await t.api("GET", path, { token: owner.token });
    expect(unchanged.body.items).toEqual([
      { id: a, name: "A", parent_team_id: null }, { id: b, name: "B", parent_team_id: a },
      { id: c, name: "C", parent_team_id: b }, { id: d, name: "D", parent_team_id: c },
      { id: e, name: "E", parent_team_id: d },
    ]);
    const other = await create("Other");
    await fail("PATCH", `${path}/${a}`, { parent_team_id: other }, 400, "team_too_deep");
    await fail("DELETE", `${path}/${a}`, undefined, 409, "team_not_empty");
    expect(await t.api("PATCH", `${path}/${b}`, { token: owner.token, body: { name: "Renamed", parent_team_id: null } }))
      .toMatchObject({ status: 200, body: { team: { id: b, name: "Renamed", parent_team_id: null } } });
    expect((await t.api("DELETE", `${path}/${a}`, { token: owner.token })).status).toBe(204);
    const event = await t.api("POST", `/api/orgs/${(await t.api("GET", "/api/orgs", { token: owner.token })).body.items[0].id}/events`, {
      token: owner.token, body: { title: "Event", description: "", timezone: "UTC", starts_at_local: "2027-01-01T10:00", ends_at_local: "2027-01-01T12:00", team_id: e },
    });
    expect(event.status).toBe(201);
    await fail("DELETE", `${path}/${e}`, undefined, 409, "team_not_empty");
  });

  it("enforces lead subtree, first and last team rules for others and self", async () => {
    const { owner, path, create, addOrg, add, remove } = await setup("teams-leads");
    const lead = await register(t);
    const person = await register(t);
    const outsider = await register(t);
    await addOrg(lead);
    await addOrg(person);
    const root = await create("Root");
    const child = await create("Child", root, owner.token);
    const sibling = await create("Unrelated");
    expect((await add(root, lead, "lead")).status).toBe(201);
    expect((await t.api("POST", path, { token: outsider.token, body: { name: "No", parent_team_id: child } })).status).toBe(404);
    expect((await t.api("POST", path, { token: lead.token, body: { name: "Root" } })).status).toBe(403);
    await create("Grandchild", child, lead.token);
    expect((await t.api("POST", path, { token: lead.token, body: { name: "No", parent_team_id: sibling } })).status).toBe(403);
    expect((await add(child, person, "member", lead.token)).status).toBe(403);
    expect((await add(child, outsider)).status).toBe(404);
    const added = await add(root, person);
    expect(added.status).toBe(201);
    expect(added.body).toEqual({ team_id: root, user: person.user, role: "member" });
    expect((await add(child, person, "lead", lead.token)).status).toBe(201);
    expect(await add(child, person, "member", lead.token)).toMatchObject({ status: 409, body: { error: { code: "already_member" } } });
    expect((await remove(root, person, lead.token)).status).toBe(204);
    expect((await remove(child, person, lead.token)).status).toBe(403);
    expect((await remove(root, lead, lead.token)).status).toBe(403);
    expect((await add(child, lead, "member", lead.token)).status).toBe(201);
    expect((await remove(child, lead, lead.token)).status).toBe(204);
    expect((await remove(child, person)).status).toBe(204);
    expect((await remove(child, person)).status).toBe(404);
    expect((await t.api("PATCH", `${path}/${root}`, { token: lead.token, body: { name: "No" } })).status).toBe(403);
  });

  it("cascades memberships on team and org removal and isolates organizations", async () => {
    const { owner, org, path, create, addOrg, add, remove } = await setup("teams-isolation");
    const staff = await register(t);
    const stranger = await register(t);
    await addOrg(staff);
    const a = await create("A");
    const b = await create("B");
    expect((await add(a, staff)).status).toBe(201);
    expect((await add(b, staff)).status).toBe(201);
    expect((await remove(b, staff, staff.token)).status).toBe(403);
    expect((await t.api("DELETE", `${path}/${a}`, { token: staff.token })).status).toBe(403);
    const foreign = await setup("teams-foreign");
    const foreignTeam = await foreign.create("Foreign");
    expect((await add(foreignTeam, staff)).status).toBe(404);
    expect((await t.api("DELETE", `${path}/${foreignTeam}/members/${staff.user.id}`, { token: owner.token })).status).toBe(404);
    expect((await t.api("DELETE", `${path}/${foreignTeam}`, { token: staff.token })).status).toBe(404);
    expect((await t.api("DELETE", `${path}/${a}`, { token: owner.token })).status).toBe(204);
    expect((await t.api("GET", `${path}/${a}/members`, { token: owner.token })).status).toBe(404);
    expect((await t.api("DELETE", `/api/orgs/${org.id}/members/${staff.user.id}`, { token: owner.token })).status).toBe(204);
    expect((await t.api("GET", `${path}/${b}/members`, { token: owner.token })).body.items).toEqual([]);
    expect((await t.api("DELETE", `${path}/${foreignTeam}`, { token: owner.token })).status).toBe(404);
    expect((await t.api("GET", `${path}/${foreignTeam}/members`, { token: owner.token })).status).toBe(404);
    expect((await t.api("GET", `${path}/team_unknown/members`, { token: owner.token })).status).toBe(404);
    expect((await t.api("PATCH", `${path}/${foreignTeam}`, { token: owner.token, body: { name: "x" } })).status).toBe(404);
    expect((await t.api("POST", path, { token: owner.token, body: { name: "x", parent_team_id: foreignTeam } })).status).toBe(404);
    expect((await t.api("GET", `${path}?limit=0`, { token: stranger.token })).status).toBe(404);
    expect((await t.api("PATCH", `${path}/${b}`, { body: "{bad" })).status).toBe(401);
  });

  it("validates input and does not combine unrelated lead subtrees", async () => {
    const { owner, path, create, addOrg, add } = await setup("teams-validation");
    const lead = await register(t);
    const person = await register(t);
    await addOrg(lead);
    await addOrg(person);
    const left = await create("Left");
    const right = await create("Right");
    expect((await add(left, lead, "lead")).status).toBe(201);
    expect((await add(right, lead, "lead")).status).toBe(201);
    expect((await add(right, person)).status).toBe(201);
    expect((await add(left, person, "member", lead.token)).status).toBe(403);
    expect((await add(left, person, "invalid")).status).toBe(400);
    expect((await t.api("POST", path, { token: owner.token, body: {} })).status).toBe(400);
    expect((await t.api("POST", path, { token: owner.token, body: { name: "  " } })).status).toBe(400);
    expect((await t.api("POST", path, { token: owner.token, body: { name: "x\0" } })).status).toBe(400);
    expect((await t.api("PATCH", `${path}/${left}`, { token: owner.token, body: {} })).status).toBe(400);
    expect((await t.api("PATCH", `${path}/${left}`, { token: person.token, body: "{bad" })).status).toBe(403);
    expect((await t.api("DELETE", `${path}/${left}`, { token: owner.token, body: { unexpected: 1 } })).status).toBe(400);
  });

  it("returns 404 for foreign references before denying staff, but denies malformed bodies", async () => {
    const { owner, path, create, addOrg } = await setup("teams-ref-precedence");
    const staff = await register(t);
    const outsider = await register(t);
    await addOrg(staff);
    const team = await create("Local");
    const foreign = await setup("teams-ref-foreign");
    const foreignTeam = await foreign.create("Foreign");
    expect((await t.api("POST", path, { token: staff.token, body: { name: "Child", parent_team_id: foreignTeam } })).status).toBe(404);
    expect((await t.api("POST", `${path}/${team}/members`, { token: staff.token, body: { user_id: outsider.user.id, role: "member" } })).status).toBe(404);
    expect((await t.api("POST", `${path}/${team}/members`, { token: staff.token, body: { user_id: outsider.user.id, role: "invalid" } })).status).toBe(404);
    expect((await t.api("POST", path, { token: staff.token, body: { name: "Child", parent_team_id: team } })).status).toBe(403);
    expect((await t.api("POST", `${path}/${team}/members`, { token: staff.token, body: { user_id: owner.user.id, role: "member" } })).status).toBe(403);
    expect((await t.api("POST", path, { token: staff.token, body: { name: "Child", parent_team_id: "\0" } })).status).toBe(403);
    expect((await t.api("POST", path, { token: staff.token, body: "{bad" })).status).toBe(403);
    expect((await t.api("POST", `${path}/${team}/members`, { token: staff.token, body: "{bad" })).status).toBe(403);
    expect((await t.api("POST", path, { token: owner.token, body: "{bad" })).status).toBe(400);
  });
});
