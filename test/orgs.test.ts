import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "../src/db/pool.js";
import { register, startTestApp, uniqueEmail, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t?.close(); });

async function createOrg(token: string, slug: string) {
  const result = await t.api("POST", "/api/orgs", { token, body: { name: "Test Org", slug } });
  expect(result).toMatchObject({ status: 201, body: { org: { name: "Test Org", slug } } });
  return result.body.org;
}

describe("organizations and members", () => {
  it("creates an org with the creator as owner", async () => {
    const { token } = await register(t);
    const org = await createOrg(token, "created-org");
    expect(org).toEqual({ id: expect.any(String), name: "Test Org", slug: "created-org", created_at: expect.any(String) });
    expect(await t.api("GET", "/api/orgs", { token })).toMatchObject({
      status: 200, body: { items: [{ ...org, role: "owner" }], next_cursor: null },
    });
    expect(await t.api("GET", `/api/orgs/${org.id}`, { token })).toMatchObject({ status: 200, body: { org } });
  });

  it("adds, lists, promotes and removes a member", async () => {
    const owner = await register(t);
    const staff = await register(t);
    const org = await createOrg(owner.token, "member-lifecycle");
    const path = `/api/orgs/${org.id}/members`;
    const member = { user: staff.user, role: "staff" };
    const added = await t.api("POST", path, { token: owner.token, body: { email: staff.email.toUpperCase(), role: "staff" } });
    expect(added.status).toBe(201);
    expect(added.body).toEqual(member);
    const first = await t.api("GET", `${path}?limit=1`, { token: staff.token });
    expect(first).toMatchObject({ status: 200, body: { items: [{ user: owner.user, role: "owner" }], next_cursor: expect.any(String) } });
    const second = await t.api("GET", `${path}?limit=1&cursor=${first.body.next_cursor}`, { token: staff.token });
    expect(second.body).toEqual({ items: [member], next_cursor: null });
    const target = `${path}/${staff.user.id}`;
    const promoted = await t.api("PATCH", target, { token: owner.token, body: { role: "owner" } });
    expect(promoted.status).toBe(200);
    expect(promoted.body).toEqual({ user: staff.user, role: "owner" });
    expect(await t.api("DELETE", target, { token: owner.token })).toMatchObject({ status: 204, body: null });
    expect(await t.api("GET", path, { token: staff.token })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
  });

  it("paginates only the caller's orgs and includes their role in each", async () => {
    const owner = await register(t);
    const other = await register(t);
    const first = await createOrg(other.token, "first-visible-org");
    await createOrg(other.token, "invisible-org");
    const second = await createOrg(owner.token, "second-visible-org");
    expect((await t.api("POST", `/api/orgs/${first.id}/members`, {
      token: other.token, body: { email: owner.email, role: "staff" },
    })).status).toBe(201);
    const page = await t.api("GET", "/api/orgs?limit=1", { token: owner.token });
    expect(page).toMatchObject({ status: 200, body: { items: [{ ...first, role: "staff" }], next_cursor: expect.any(String) } });
    const next = await t.api("GET", `/api/orgs?limit=1&cursor=${page.body.next_cursor}`, { token: owner.token });
    expect(next).toMatchObject({ status: 200, body: { items: [{ ...second, role: "owner" }], next_cursor: null } });
    expect(await t.api("GET", "/api/orgs?cursor=not-a-cursor", { token: owner.token })).toMatchObject({
      status: 400, body: { error: { code: "validation_error" } },
    });
  });

  it("rejects invalid org input and concurrent duplicate slugs", async () => {
    const { token } = await register(t);
    for (const body of [{ name: "Test", slug: "UPPER" }, { name: "Test", slug: "ab" }, { name: "\0", slug: "valid" }]) {
      expect(await t.api("POST", "/api/orgs", { token, body })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    }
    const body = { name: "First", slug: "duplicate-org" };
    const results = await Promise.all([
      t.api("POST", "/api/orgs", { token, body }),
      t.api("POST", "/api/orgs", { token, body }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe("slug_taken");
  });

  it("applies 401, 404, 403 and 400 in order without crossing org boundaries", async () => {
    const owner = await register(t);
    const outsider = await register(t);
    const staff = await register(t);
    const org = await createOrg(owner.token, "private-org");
    const otherOrg = await createOrg(outsider.token, "other-private-org");
    const path = `/api/orgs/${org.id}/members`;
    const ownerPath = `${path}/${owner.user.id}`;
    expect((await t.api("POST", path, { token: owner.token, body: { email: staff.email, role: "staff" } })).status).toBe(201);

    const malformed = "{bad json";
    expect(await t.api("PATCH", ownerPath, { body: malformed })).toMatchObject({ status: 401, body: { error: { code: "unauthenticated" } } });
    expect(await t.api("GET", `/api/orgs/${org.id}`, { token: outsider.token })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    expect(await t.api("GET", `${path}?limit=0`, { token: outsider.token })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    for (const [method, url, body] of [["POST", path, malformed], ["PATCH", ownerPath, malformed], ["DELETE", ownerPath, undefined]] as const) {
      expect(await t.api(method, url, { token: outsider.token, body })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
      expect(await t.api(method, url, { token: staff.token, body })).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
    }
    expect(await t.api("PATCH", ownerPath, { token: owner.token, body: malformed })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    expect(await t.api("PATCH", `${path}/${outsider.user.id}`, { token: owner.token, body: { role: "invalid" } })).toMatchObject({
      status: 404, body: { error: { code: "not_found" } },
    });
    expect(await t.api("DELETE", `/api/orgs/${otherOrg.id}/members/${owner.user.id}`, { token: outsider.token })).toMatchObject({
      status: 404, body: { error: { code: "not_found" } },
    });
    const members = await t.api("GET", path, { token: staff.token });
    expect(members.body.items).toEqual([{ user: owner.user, role: "owner" }, { user: staff.user, role: "staff" }]);
  });

  it("rejects unknown emails, invalid roles and duplicate memberships", async () => {
    const owner = await register(t);
    const staff = await register(t);
    const org = await createOrg(owner.token, "member-validation");
    const path = `/api/orgs/${org.id}/members`;
    expect(await t.api("POST", path, { token: owner.token, body: { email: uniqueEmail(), role: "staff" } })).toMatchObject({
      status: 404, body: { error: { code: "not_found" } },
    });
    for (const role of ["OWNER", "owner ", "attendee", null]) {
      expect(await t.api("POST", path, { token: owner.token, body: { email: staff.email, role } })).toMatchObject({
        status: 400, body: { error: { code: "validation_error" } },
      });
    }
    expect((await t.api("POST", path, { token: owner.token, body: { email: staff.email, role: "staff" } })).status).toBe(201);
    expect(await t.api("POST", path, { token: owner.token, body: { email: staff.email, role: "owner" } })).toMatchObject({
      status: 409, body: { error: { code: "already_member" } },
    });
    expect(await t.api("PATCH", `${path}/${staff.user.id}`, { token: owner.token, body: { role: "attendee" } })).toMatchObject({
      status: 400, body: { error: { code: "validation_error" } },
    });
    const members = await t.api("GET", path, { token: staff.token });
    expect(members.body.items).toEqual([{ user: owner.user, role: "owner" }, { user: staff.user, role: "staff" }]);
  });

  it("cannot remove or demote the only owner", async () => {
    const owner = await register(t);
    const org = await createOrg(owner.token, "only-owner");
    const path = `/api/orgs/${org.id}/members/${owner.user.id}`;
    const conflict = { status: 409, body: { error: { code: "last_owner" } } };
    expect(await t.api("PATCH", path, { token: owner.token, body: { role: "staff" } })).toMatchObject(conflict);
    expect(await t.api("DELETE", path, { token: owner.token })).toMatchObject(conflict);
    expect(await t.api("PATCH", path, { token: owner.token, body: { role: "owner" } })).toMatchObject({
      status: 200, body: { user: owner.user, role: "owner" },
    });
  });

  it("allows only one of two owners to demote the other concurrently", async () => {
    const a = await register(t);
    const b = await register(t);
    const org = await createOrg(a.token, "concurrent-owners");
    const path = `/api/orgs/${org.id}/members`;
    expect((await t.api("POST", path, { token: a.token, body: { email: b.email, role: "owner" } })).status).toBe(201);
    const db = createPool(t.config.databaseUrl);
    const gate = await db.connect();
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM orgs WHERE id = $1 FOR UPDATE", [org.id]);
    const demotions = Promise.all([
      t.api("PATCH", `${path}/${b.user.id}`, { token: a.token, body: { role: "staff" } }),
      t.api("PATCH", `${path}/${a.user.id}`, { token: b.token, body: { role: "staff" } }),
    ]);
    try {
      await vi.waitFor(async () => {
        const { rows } = await db.query<{ waiting: number }>(
          `SELECT count(*) AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM orgs%FOR UPDATE%'`,
        );
        expect(rows[0]?.waiting).toBe(2);
      });
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
      await db.end();
    }
    const results = await demotions;
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe("last_owner");
    const winner = results[0]?.status === 200 ? a : b;
    const loser = winner === a ? b : a;
    const members = await t.api("GET", path, { token: winner.token });
    expect(members.body.items).toHaveLength(2);
    expect(members.body.items).toEqual(expect.arrayContaining([
      { user: winner.user, role: "owner" }, { user: loser.user, role: "staff" },
    ]));
    expect(await t.api("PATCH", `${path}/${loser.user.id}`, { token: loser.token, body: { role: "owner" } })).toMatchObject({
      status: 403, body: { error: { code: "forbidden" } },
    });
  });
});
