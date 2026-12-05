import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMember, requireOwner, requireUser } from "../auth.js";
import { WEBHOOK_EVENT_TYPES } from "../config.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { parseWebhookUrl, resolveSafe } from "../domain/ssrf.js";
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
  const role = await requireMember(c, orgId, userId);
  const hook = await c.query("SELECT 1 FROM webhooks WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL", [orgId, webhookId]);
  if (!hook.rowCount) throw notFound("Webhook");
  if (role !== "owner") throw forbidden();
}

export function webhooksRoutes(app: FastifyInstance, ctx: Ctx): void {
  const base = "/api/orgs/:orgId/webhooks";
  const cursorSecret = ctx.config.cursorSecret;

  app.post<{ Params: OrgParams }>(base, async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    await requireOwner(ctx.db, orgId, user.id);
    const body = parse(CreateWebhook, req.body);
    const url = parseWebhookUrl(body.url);
    await resolveSafe(url.hostname, ctx.config.webhookAllowedHosts);
    const secret = newSecret();
    const row = await tx(ctx.db, async (c) => {
      const result = await c.query<WebhookRow>(
        `INSERT INTO webhooks (id, org_id, url, events, secret) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, url, events, created_at, seq`,
        [newId("wh"), orgId, body.url, [...new Set(body.events)], secret],
      );
      return result.rows[0]!;
    });
    return reply.status(201).send({ webhook: presentWebhook(row), secret });
  });

  app.get<{ Params: OrgParams }>(base, async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    await requireOwner(ctx.db, orgId, user.id);
    const scope = `orgs:${orgId}:webhooks`;
    const page = parsePage(req.query, cursorSecret, scope);
    const result = await ctx.db.query<WebhookRow>(
      `SELECT id, url, events, created_at, seq FROM webhooks
       WHERE org_id = $1 AND deleted_at IS NULL AND seq > $2 ORDER BY seq LIMIT $3`,
      [orgId, page.after, page.limit + 1],
    );
    return toPage(result.rows, page, cursorSecret, presentWebhook, scope);
  });

  app.delete<{ Params: WebhookParams }>(`${base}/:webhookId`, async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { orgId, webhookId } = req.params;
    await tx(ctx.db, async (c) => {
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
    await requireWebhookOwner(ctx.db, req.params, user.id);
    const { orgId, webhookId } = req.params;
    const scope = `orgs:${orgId}:webhooks:${webhookId}:deliveries`;
    const page = parsePage(req.query, cursorSecret, scope);
    const result = await ctx.db.query<DeliveryRow>(
      `SELECT id, event_id, attempt, status_code, created_at, seq FROM webhook_deliveries
       WHERE webhook_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
      [webhookId, page.after, page.limit + 1],
    );
    return toPage(result.rows, page, cursorSecret, presentDelivery, scope);
  });
}
