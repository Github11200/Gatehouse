import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { WEBHOOK_EVENT_TYPES } from "../config.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { parseWebhookUrl, resolveSafe } from "../domain/ssrf.js";
import { loadTeamAccess, lockTeamOrg, withTeamRead } from "../domain/teams.js";
import { forbidden, notFound } from "../errors.js";
import { newId, newSecret } from "../ids.js";
import { parsePage, toPage } from "../pagination.js";
import { iso } from "../time.js";
import { parse, requireEmptyBody } from "../validate.js";

const CreateWebhook = z.object({
  url: z.string().refine((url) => !url.includes("\u0000"), "must not contain null characters"),
  events: z.array(z.enum(WEBHOOK_EVENT_TYPES)).min(1),
});

type OrgParams = { orgId: string };
type WebhookParams = OrgParams & { webhookId: string };
type WebhookRow = { id: string; url: string; events: string[]; created_at: Date; seq: number };
type DeliveryRow = { id: string; event_id: string; attempt: number; status_code: number | null; created_at: Date; seq: number };

const presentWebhook = (row: WebhookRow) => ({
  id: row.id, url: row.url, events: row.events, created_at: iso(row.created_at),
});
const presentDelivery = (row: DeliveryRow) => ({
  id: row.id, event_id: row.event_id, attempt: row.attempt, status_code: row.status_code, created_at: iso(row.created_at),
});

async function requireWebhookOwner(c: Client, { orgId, webhookId }: WebhookParams, userId: string): Promise<void> {
  const hook = await c.query<{ lead_user_id: string | null }>("SELECT lead_user_id FROM webhooks WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL", [orgId, webhookId]);
  if (!hook.rowCount) throw notFound("Webhook");
  const access = await loadTeamAccess(c, orgId, userId);
  if (access.role === "owner") return;
  // Plain staff can see the org but may not manage webhooks: 403. A lead only sees their own.
  if (access.leadTeamIds.length === 0) throw forbidden();
  if (hook.rows[0]!.lead_user_id !== userId) throw notFound("Webhook");
}

export function webhooksRoutes(app: FastifyInstance, ctx: Ctx): void {
  const base = "/api/orgs/:orgId/webhooks";
  const cursorSecret = ctx.config.cursorSecret;

  app.post<{ Params: OrgParams }>(base, async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    const access = await loadTeamAccess(ctx.db, orgId, user.id);
    if (access.role !== "owner" && access.leadTeamIds.length === 0) throw forbidden();
    const body = parse(CreateWebhook, req.body);
    const url = parseWebhookUrl(body.url);
    await resolveSafe(url.hostname, ctx.config.webhookAllowedHosts);
    const secret = newSecret();
    const row = await tx(ctx.db, async (c) => {
      await lockTeamOrg(c, orgId);
      const current = await loadTeamAccess(c, orgId, user.id);
      if (current.role !== "owner" && current.leadTeamIds.length === 0) throw forbidden();
      const result = await c.query<WebhookRow>(
        `INSERT INTO webhooks (id, org_id, url, events, secret, lead_user_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, url, events, created_at, seq`,
        [newId("wh"), orgId, body.url, [...new Set(body.events)], secret, current.role === "owner" ? null : user.id, user.id],
      );
      return result.rows[0]!;
    });
    return reply.status(201).send({ webhook: presentWebhook(row), secret });
  });

  app.get<{ Params: OrgParams }>(base, async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    return withTeamRead(ctx.db, async (c) => {
      const access = await loadTeamAccess(c, orgId, user.id);
      if (access.role !== "owner" && access.leadTeamIds.length === 0) throw forbidden();
      const scope = `orgs:${orgId}:webhooks`;
      const page = parsePage(req.query, cursorSecret, scope);
      const result = await c.query<WebhookRow>(
        `SELECT id, url, events, created_at, seq FROM webhooks
         WHERE org_id = $1 AND deleted_at IS NULL AND seq > $2 AND ($4::text IS NULL OR lead_user_id = $4) ORDER BY seq LIMIT $3`,
        [orgId, page.after, page.limit + 1, access.role === "owner" ? null : user.id],
      );
      return toPage(result.rows, page, cursorSecret, presentWebhook, scope);
    });
  });

  app.delete<{ Params: WebhookParams }>(`${base}/:webhookId`, async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { orgId, webhookId } = req.params;
    await tx(ctx.db, async (c) => {
      await lockTeamOrg(c, orgId);
      await requireWebhookOwner(c, req.params, user.id);
      requireEmptyBody(req.body);
      const result = await c.query(
        "UPDATE webhooks SET deleted_at = now() WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL",
        [orgId, webhookId],
      );
      if (!result.rowCount) throw notFound("Webhook");
      await c.query("UPDATE webhook_outbox SET done = true WHERE webhook_id = $1 AND NOT done", [webhookId]);
    });
    return reply.status(204).send();
  });

  app.get<{ Params: WebhookParams }>(`${base}/:webhookId/deliveries`, async (req) => {
    const user = await requireUser(ctx, req);
    return withTeamRead(ctx.db, async (c) => {
      await requireWebhookOwner(c, req.params, user.id);
      const { orgId, webhookId } = req.params;
      const scope = `orgs:${orgId}:webhooks:${webhookId}:deliveries`;
      const page = parsePage(req.query, cursorSecret, scope);
      const result = await c.query<DeliveryRow>(
        `SELECT id, event_id, attempt, status_code, created_at, seq FROM webhook_deliveries
         WHERE webhook_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
        [webhookId, page.after, page.limit + 1],
      );
      return toPage(result.rows, page, cursorSecret, presentDelivery, scope);
    });
  });
}
