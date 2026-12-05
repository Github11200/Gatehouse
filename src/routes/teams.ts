import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMember, requireUser } from "../auth.js";
import { LIMITS, TEAM_ROLES, type TeamRole } from "../config.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { loadTeamAccess, lockTeamOrg } from "../domain/teams.js";
import { ApiError, forbidden, notFound } from "../errors.js";
import { newId } from "../ids.js";
import { parsePage, toPage } from "../pagination.js";
import { presentUser, type UserRow } from "../present.js";
import { nonEmpty, parse, requireEmptyBody, str } from "../validate.js";

const name = nonEmpty().refine((s) => !s.includes("\0"), "must not contain a NUL character");
const id = str().min(1).refine((s) => !s.includes("\0"));
const createBody = z.object({ name, parent_team_id: id.nullable().optional() });
const updateBody = z.object({ name: name.optional(), parent_team_id: id.nullable().optional() })
  .refine((v) => v.name !== undefined || v.parent_team_id !== undefined, "must include a change");
const memberBody = z.object({ user_id: id, role: z.enum(TEAM_ROLES) });

type OrgParams = { orgId: string };
type TeamParams = OrgParams & { teamId: string };
type MemberParams = TeamParams & { userId: string };
type Team = { id: string; org_id: string; name: string; parent_team_id: string | null; seq: number; created_at: Date };
const presentTeam = (team: Team) => ({ id: team.id, name: team.name, parent_team_id: team.parent_team_id });

async function teamIn(c: Client, orgId: string, teamId: string): Promise<Team> {
  if (teamId.includes("\0")) throw notFound("Team");
  const { rows: [team] } = await c.query<Team>("SELECT * FROM teams WHERE org_id = $1 AND id = $2", [orgId, teamId]);
  if (!team) throw notFound("Team");
  return team;
}

async function subtree(c: Client, orgId: string, roots: string[]): Promise<string[]> {
  if (!roots.length) return [];
  const { rows } = await c.query<{ id: string }>(
    `WITH RECURSIVE tree AS (
       SELECT id FROM teams WHERE org_id = $1 AND id = ANY($2::text[])
       UNION SELECT t.id FROM teams t JOIN tree p ON t.parent_team_id = p.id WHERE t.org_id = $1
     ) SELECT id FROM tree`, [orgId, roots],
  );
  return rows.map((row) => row.id);
}

async function depth(c: Client, orgId: string, teamId: string): Promise<number> {
  const { rows: [row] } = await c.query<{ depth: number }>(
    `WITH RECURSIVE ancestors AS (
       SELECT id, parent_team_id, 1 AS depth FROM teams WHERE org_id = $1 AND id = $2
       UNION ALL SELECT t.id, t.parent_team_id, a.depth + 1
         FROM teams t JOIN ancestors a ON t.id = a.parent_team_id WHERE t.org_id = $1
     ) SELECT max(depth)::int AS depth FROM ancestors`, [orgId, teamId],
  );
  return row?.depth ?? 0;
}

function checkOrg(orgId: string): void {
  if (orgId.includes("\0")) throw notFound("Organization");
}

export function teamsRoutes(app: FastifyInstance, ctx: Ctx): void {
  const secret = ctx.config.cursorSecret;
  app.get<{ Params: OrgParams }>("/api/orgs/:orgId/teams", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    checkOrg(orgId);
    await requireMember(ctx.db, orgId, user.id);
    const scope = `orgs:${orgId}:teams`;
    const page = parsePage(req.query, secret, scope);
    const { rows } = await ctx.db.query<Team>(
      `SELECT * FROM teams WHERE org_id = $1 AND seq > $2
       AND EXISTS (SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $4)
       ORDER BY seq LIMIT $3`, [orgId, page.after, page.limit + 1, user.id],
    );
    return toPage(rows, page, secret, presentTeam, scope);
  });

  app.post<{ Params: OrgParams }>("/api/orgs/:orgId/teams", async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    checkOrg(orgId);
    const team = await tx(ctx.db, async (c) => {
      await requireMember(c, orgId, user.id);
      await lockTeamOrg(c, orgId);
      const access = await loadTeamAccess(c, orgId, user.id);
      if (access.role !== "owner" && !access.leadTeamIds.length) {
        const candidate = id.safeParse((req.body as { parent_team_id?: unknown } | null)?.parent_team_id);
        if (candidate.success) await teamIn(c, orgId, candidate.data);
        throw forbidden();
      }
      const body = parse(createBody, req.body);
      const parent = body.parent_team_id ?? null;
      if (parent) await teamIn(c, orgId, parent);
      if (access.role !== "owner" && (!parent || !(await subtree(c, orgId, access.leadTeamIds)).includes(parent))) throw forbidden();
      if (parent && await depth(c, orgId, parent) >= LIMITS.teamMaxDepth) throw new ApiError("team_too_deep", "Team is too deep");
      const { rows: [created] } = await c.query<Team>(
        "INSERT INTO teams (id, org_id, name, parent_team_id) VALUES ($1, $2, $3, $4) RETURNING *",
        [newId("team"), orgId, body.name, parent],
      );
      return created!;
    });
    return reply.status(201).send({ team: presentTeam(team) });
  });

  app.patch<{ Params: TeamParams }>("/api/orgs/:orgId/teams/:teamId", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId, teamId } = req.params;
    checkOrg(orgId);
    const team = await tx(ctx.db, async (c) => {
      await requireMember(c, orgId, user.id);
      await lockTeamOrg(c, orgId);
      const access = await loadTeamAccess(c, orgId, user.id);
      const current = await teamIn(c, orgId, teamId);
      if (access.role !== "owner") throw forbidden();
      const body = parse(updateBody, req.body);
      const parent = body.parent_team_id === undefined ? current.parent_team_id : body.parent_team_id;
      if (parent) {
        await teamIn(c, orgId, parent);
        const descendants = await subtree(c, orgId, [teamId]);
        if (descendants.includes(parent)) throw new ApiError("team_cycle", "Team parent creates a cycle");
        const { rows: [height] } = await c.query<{ height: number }>(
          `WITH RECURSIVE tree AS (
             SELECT id, 1 AS height FROM teams WHERE org_id = $1 AND id = $2
             UNION ALL SELECT t.id, p.height + 1 FROM teams t JOIN tree p ON t.parent_team_id = p.id WHERE t.org_id = $1
           ) SELECT max(height)::int AS height FROM tree`, [orgId, teamId],
        );
        if (await depth(c, orgId, parent) + (height?.height ?? 1) > LIMITS.teamMaxDepth) {
          throw new ApiError("team_too_deep", "Team is too deep");
        }
      }
      const { rows: [updated] } = await c.query<Team>(
        "UPDATE teams SET name = $3, parent_team_id = $4 WHERE org_id = $1 AND id = $2 RETURNING *",
        [orgId, teamId, body.name ?? current.name, parent],
      );
      return updated!;
    });
    return { team: presentTeam(team) };
  });

  app.delete<{ Params: TeamParams }>("/api/orgs/:orgId/teams/:teamId", async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { orgId, teamId } = req.params;
    checkOrg(orgId);
    await tx(ctx.db, async (c) => {
      await requireMember(c, orgId, user.id);
      await lockTeamOrg(c, orgId);
      const access = await loadTeamAccess(c, orgId, user.id);
      await teamIn(c, orgId, teamId);
      if (access.role !== "owner") throw forbidden();
      requireEmptyBody(req.body);
      const { rows: [row] } = await c.query<{ busy: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM teams WHERE org_id = $1 AND parent_team_id = $2)
          OR EXISTS (SELECT 1 FROM events WHERE org_id = $1 AND team_id = $2) AS busy`, [orgId, teamId],
      );
      if (row?.busy) throw new ApiError("team_not_empty", "Team is not empty");
      await c.query("DELETE FROM teams WHERE org_id = $1 AND id = $2", [orgId, teamId]);
    });
    return reply.status(204).send();
  });

  app.get<{ Params: TeamParams }>("/api/orgs/:orgId/teams/:teamId/members", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId, teamId } = req.params;
    checkOrg(orgId);
    await requireMember(ctx.db, orgId, user.id);
    await teamIn(ctx.db, orgId, teamId);
    const scope = `orgs:${orgId}:teams:${teamId}:members`;
    const page = parsePage(req.query, secret, scope);
    const { rows } = await ctx.db.query<UserRow & { role: TeamRole; seq: number }>(
      `SELECT u.id, u.email, u.name, u.created_at, tm.role, tm.seq
       FROM team_memberships tm JOIN users u ON u.id = tm.user_id
       WHERE tm.org_id = $1 AND tm.team_id = $2 AND tm.seq > $3
       AND EXISTS (SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $5)
       ORDER BY tm.seq LIMIT $4`, [orgId, teamId, page.after, page.limit + 1, user.id],
    );
    return toPage(rows, page, secret, (row) => ({ user: presentUser(row), role: row.role }), scope);
  });

  app.post<{ Params: TeamParams }>("/api/orgs/:orgId/teams/:teamId/members", async (req, reply) => {
    const caller = await requireUser(ctx, req);
    const { orgId, teamId } = req.params;
    checkOrg(orgId);
    const member = await tx(ctx.db, async (c) => {
      await requireMember(c, orgId, caller.id);
      await lockTeamOrg(c, orgId);
      const access = await loadTeamAccess(c, orgId, caller.id);
      await teamIn(c, orgId, teamId);
      const managed = access.role === "owner" ? null : await subtree(c, orgId, access.leadTeamIds);
      if (managed && !managed.includes(teamId)) {
        const candidate = id.safeParse((req.body as { user_id?: unknown } | null)?.user_id);
        if (candidate.success) {
          const { rows: [member] } = await c.query(
            "SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2", [orgId, candidate.data],
          );
          if (!member) throw notFound("Member");
        }
        throw forbidden();
      }
      const body = parse(memberBody, req.body);
      const { rows: [user] } = await c.query<UserRow>(
        `SELECT u.id, u.email, u.name, u.created_at FROM users u
         JOIN memberships m ON m.user_id = u.id WHERE m.org_id = $1 AND u.id = $2`, [orgId, body.user_id],
      );
      if (!user) throw notFound("Member");
      const { rows: [existing] } = await c.query("SELECT 1 FROM team_memberships WHERE org_id = $1 AND team_id = $2 AND user_id = $3", [orgId, teamId, body.user_id]);
      if (existing) throw new ApiError("already_member", "User is already a member");
      if (managed) {
        const { rows: [eligible] } = await c.query(
          `WITH RECURSIVE ancestors AS (
             SELECT id, parent_team_id FROM teams WHERE org_id = $1 AND id = $2
             UNION ALL SELECT t.id, t.parent_team_id FROM teams t JOIN ancestors a ON t.id = a.parent_team_id WHERE t.org_id = $1
           ), eligible_teams AS (
             SELECT a.id FROM ancestors a JOIN team_memberships tm ON tm.org_id = $1 AND tm.team_id = a.id
               WHERE tm.user_id = $3 AND tm.role = 'lead'
             UNION SELECT t.id FROM teams t JOIN eligible_teams e ON t.parent_team_id = e.id WHERE t.org_id = $1
           ) SELECT 1 FROM team_memberships WHERE org_id = $1 AND user_id = $4
             AND team_id IN (SELECT id FROM eligible_teams) LIMIT 1`,
          [orgId, teamId, caller.id, body.user_id],
        );
        if (!eligible) throw forbidden();
      }
      await c.query("INSERT INTO team_memberships (org_id, team_id, user_id, role) VALUES ($1, $2, $3, $4)", [orgId, teamId, body.user_id, body.role]);
      return { team_id: teamId, user: presentUser(user), role: body.role };
    });
    return reply.status(201).send(member);
  });

  app.delete<{ Params: MemberParams }>("/api/orgs/:orgId/teams/:teamId/members/:userId", async (req, reply) => {
    const caller = await requireUser(ctx, req);
    const { orgId, teamId, userId } = req.params;
    checkOrg(orgId);
    await tx(ctx.db, async (c) => {
      await requireMember(c, orgId, caller.id);
      await lockTeamOrg(c, orgId);
      const access = await loadTeamAccess(c, orgId, caller.id);
      await teamIn(c, orgId, teamId);
      if (userId.includes("\0")) throw notFound("Member");
      const { rows: [existing] } = await c.query("SELECT 1 FROM team_memberships WHERE org_id = $1 AND team_id = $2 AND user_id = $3", [orgId, teamId, userId]);
      if (!existing) throw notFound("Member");
      if (access.role !== "owner") {
        if (!(await subtree(c, orgId, access.leadTeamIds)).includes(teamId)) throw forbidden();
        const { rows: [other] } = await c.query("SELECT 1 FROM team_memberships WHERE org_id = $1 AND user_id = $2 AND team_id <> $3", [orgId, userId, teamId]);
        if (!other) throw forbidden();
      }
      requireEmptyBody(req.body);
      await c.query("DELETE FROM team_memberships WHERE org_id = $1 AND team_id = $2 AND user_id = $3", [orgId, teamId, userId]);
    });
    return reply.status(204).send();
  });
}
