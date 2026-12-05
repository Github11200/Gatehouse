import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMember, requireOwner, requireUser, roleIn } from "../auth.js";
import { LIMITS, ROLES, type Role } from "../config.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { ApiError, forbidden, invalid, notFound } from "../errors.js";
import { newId } from "../ids.js";
import { parsePage, toPage } from "../pagination.js";
import { presentOrg, presentUser, type OrgRow, type UserRow } from "../present.js";
import { email, nonEmpty, parse, requireEmptyBody } from "../validate.js";

const OrgBody = z.object({
  name: nonEmpty().refine((name) => !name.includes("\0"), "must not contain a NUL character"),
  slug: z.string().regex(LIMITS.slugPattern),
});

const MemberEmail = z.object({ email: email(), role: z.enum(ROLES) });
const MemberRole = z.object({ role: z.enum(ROLES) });

type OrgParams = { orgId: string };
type MemberParams = OrgParams & { userId: string };

async function lockOrg(c: Client, orgId: string): Promise<void> {
  await c.query("SELECT id FROM orgs WHERE id = $1 FOR UPDATE", [orgId]);
}

export function orgsRoutes(app: FastifyInstance, ctx: Ctx): void {
  const secret = ctx.config.cursorSecret;

  app.post("/api/orgs", async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { name, slug } = parse(OrgBody, req.body);
    const org = await tx(ctx.db, async (c) => {
      const { rows: [org] } = await c.query<OrgRow>(
        `INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)
         ON CONFLICT (slug) DO NOTHING RETURNING id, name, slug, created_at`,
        [newId("org"), name, slug],
      );
      if (!org) throw new ApiError("slug_taken", "Slug is already taken");
      await c.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [org.id, user.id]);
      return org;
    });
    return reply.status(201).send({ org: presentOrg(org) });
  });

  app.get("/api/orgs", async (req) => {
    const user = await requireUser(ctx, req);
    const scope = `me:${user.id}:orgs`;
    const page = parsePage(req.query, secret, scope);
    const { rows } = await ctx.db.query<OrgRow & { role: Role; seq: number }>(
      `SELECT o.id, o.name, o.slug, o.created_at, o.seq, m.role
         FROM orgs o JOIN memberships m ON m.org_id = o.id
        WHERE m.user_id = $1 AND o.seq > $2 ORDER BY o.seq LIMIT $3`,
      [user.id, page.after, page.limit + 1],
    );
    return toPage(rows, page, secret, (org) => ({ ...presentOrg(org), role: org.role }), scope);
  });

  app.get<{ Params: OrgParams }>("/api/orgs/:orgId", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    if (orgId.includes("\0")) throw notFound("Organization");
    const { rows: [org] } = await ctx.db.query<OrgRow>(
      `SELECT o.id, o.name, o.slug, o.created_at
         FROM orgs o JOIN memberships m ON m.org_id = o.id
        WHERE o.id = $1 AND m.user_id = $2`,
      [orgId, user.id],
    );
    if (!org) throw notFound("Organization");
    return { org: presentOrg(org) };
  });

  app.get<{ Params: OrgParams }>("/api/orgs/:orgId/members", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    if (orgId.includes("\0")) throw notFound("Organization");
    await requireMember(ctx.db, orgId, user.id);
    const scope = `orgs:${orgId}:members`;
    const page = parsePage(req.query, secret, scope);
    const { rows } = await ctx.db.query<UserRow & { role: Role; seq: number }>(
      `SELECT u.id, u.email, u.name, u.created_at, m.role, m.seq
         FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.org_id = $1 AND m.seq > $2
          AND EXISTS (SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $4)
        ORDER BY m.seq LIMIT $3`,
      [orgId, page.after, page.limit + 1, user.id],
    );
    return toPage(rows, page, secret, (row) => ({ user: presentUser(row), role: row.role }), scope);
  });

  app.post<{ Params: OrgParams }>("/api/orgs/:orgId/members", async (req, reply) => {
    const caller = await requireUser(ctx, req);
    const { orgId } = req.params;
    if (orgId.includes("\0")) throw notFound("Organization");
    const member = await tx(ctx.db, async (c) => {
      await requireOwner(c, orgId, caller.id);
      await lockOrg(c, orgId);
      await requireOwner(c, orgId, caller.id);
      const emailRef = MemberEmail.pick({ email: true }).safeParse(req.body);
      if (!emailRef.success) {
        parse(MemberEmail, req.body);
        throw invalid("email: Invalid email");
      }
      const referenceEmail = emailRef.data.email;
      const { rows: [user] } = await c.query<UserRow>(
        "SELECT id, email, name, created_at FROM users WHERE email_lower = $1",
        [referenceEmail.toLowerCase()],
      );
      if (!user) throw notFound("User");
      const { role } = parse(MemberEmail, req.body);
      const r = await c.query(
        `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, user_id) DO NOTHING`,
        [orgId, user.id, role],
      );
      if (!r.rowCount) throw new ApiError("already_member", "User is already a member");
      return { user: presentUser(user), role };
    });
    return reply.status(201).send(member);
  });

  app.route<{ Params: MemberParams }>({
    method: ["PATCH", "DELETE"],
    url: "/api/orgs/:orgId/members/:userId",
    handler: async (req, reply) => {
      const caller = await requireUser(ctx, req);
      const { orgId, userId } = req.params;
      if (orgId.includes("\0")) throw notFound("Organization");
      const member = await tx(ctx.db, async (c) => {
        const callerRole = await requireMember(c, orgId, caller.id);
        if (userId.includes("\0") || !await roleIn(c, orgId, userId)) throw notFound("Member");
        if (callerRole !== "owner") throw forbidden();
        if (req.method === "DELETE") requireEmptyBody(req.body);
        const role = req.method === "PATCH" ? parse(MemberRole, req.body).role : null;

        await lockOrg(c, orgId);
        const currentCallerRole = await requireMember(c, orgId, caller.id);
        const targetRole = await roleIn(c, orgId, userId);
        if (!targetRole) throw notFound("Member");
        if (targetRole === "owner" && role !== "owner") {
          const { rows: [count] } = await c.query<{ owners: number }>(
            "SELECT count(*) AS owners FROM memberships WHERE org_id = $1 AND role = 'owner'",
            [orgId],
          );
          if (count?.owners === 1) throw new ApiError("last_owner", "Organization must have an owner");
        }
        if (currentCallerRole !== "owner") throw forbidden();

        // When an owner loses org-wide authority (removed, or demoted to staff), stop their
        // owner-created org-wide webhooks (lead_user_id IS NULL) from receiving all org events.
        // Scope strictly to this org; leave still-present owners' deliveries untouched.
        const losesOwnerScope = targetRole === "owner" && (role === null || role !== "owner");
        if (losesOwnerScope) {
          await c.query(
            `UPDATE webhooks SET deleted_at = now()
              WHERE org_id = $1 AND lead_user_id IS NULL AND created_by = $2 AND deleted_at IS NULL`,
            [orgId, userId],
          );
        }

        if (role === null) {
          await c.query("DELETE FROM memberships WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
          return null;
        }
        const { rows: [user] } = await c.query<UserRow>(
          `UPDATE memberships m SET role = $3 FROM users u
            WHERE m.org_id = $1 AND m.user_id = $2 AND u.id = m.user_id
            RETURNING u.id, u.email, u.name, u.created_at`,
          [orgId, userId, role],
        );
        if (!user) throw notFound("Member");
        return { user: presentUser(user), role };
      });
      return member === null ? reply.status(204).send() : member;
    },
  });
}
