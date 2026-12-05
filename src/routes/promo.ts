import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { promoRedemptions, releaseExpiredPromoRedemptions, type PromoCodeRow } from "../domain/promo.js";
import { canCoverTeam, loadTeamAccess, lockTeamAccess, withTeamRead } from "../domain/teams.js";
import { ApiError, invalid, notFound } from "../errors.js";
import { newId } from "../ids.js";
import { parsePage, toPage } from "../pagination.js";
import { int, parse, utcTimestamp } from "../validate.js";

type EventParams = { orgId: string; eventId: string };
type PromoParams = EventParams & { promoId: string };
const path = "/api/orgs/:orgId/events/:eventId/promo-codes";
const noNul = (s: string) => !s.includes("\0");
const timestamp = utcTimestamp().pipe(z.iso.datetime({ offset: true })).transform((s) => new Date(s));
const max = int(1, Number.MAX_SAFE_INTEGER).nullable();
const createBody = z.strictObject({
  code: z.string().regex(LIMITS.promoCodePattern),
  discount_type: z.enum(["percent", "amount"]),
  discount_value: int(LIMITS.discountPercentMin, Number.MAX_SAFE_INTEGER),
  max_redemptions: max.optional(),
  ticket_type_ids: z.array(z.string().min(1).max(200).refine(noNul)).optional(),
  starts_at: timestamp.optional(),
  ends_at: timestamp.optional(),
  active: z.boolean().optional(),
});
const patchBody = z.strictObject({
  max_redemptions: max.optional(),
  ends_at: timestamp.nullable().optional(),
  active: z.boolean().optional(),
});

async function eventFor(c: Client, { orgId, eventId }: EventParams, userId: string): Promise<void> {
  if (!noNul(orgId)) throw notFound("Organization");
  const access = await loadTeamAccess(c, orgId, userId);
  if (!noNul(eventId)) throw notFound("Event");
  const { rows: [event] } = await c.query<{ team_id: string | null }>(
    "SELECT team_id FROM events WHERE org_id = $1 AND id = $2", [orgId, eventId],
  );
  if (!event || !canCoverTeam(access, event.team_id)) throw notFound("Event");
}

function presentPromo(promo: PromoCodeRow, redemptions: number) {
  return {
    id: promo.id, code: promo.code, discount_type: promo.discount_type,
    discount_value: promo.discount_value, max_redemptions: promo.max_redemptions,
    ticket_type_ids: promo.ticket_type_ids, starts_at: promo.starts_at,
    ends_at: promo.ends_at, active: promo.active, redemptions,
    created_at: promo.created_at,
  };
}

export function promoRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post<{ Params: EventParams }>(path, async (req, reply) => {
    const user = await requireUser(ctx, req);
    const promo_code = await tx(ctx.db, async (c) => {
      if (!noNul(req.params.orgId)) throw notFound("Organization");
      await lockTeamAccess(c, req.params.orgId);
      await eventFor(c, req.params, user.id);
      const body = parse(createBody, req.body);
      if (body.discount_type === "percent" && body.discount_value > LIMITS.discountPercentMax) {
        throw invalid(`discount_value must be at most ${LIMITS.discountPercentMax} for percent`);
      }
      if (body.starts_at && body.ends_at && body.ends_at <= body.starts_at) throw invalid("ends_at must be after starts_at");
      const ids = [...new Set(body.ticket_type_ids ?? [])];
      if (ids.length) {
        const { rows } = await c.query<{ id: string }>(
          "SELECT id FROM ticket_types WHERE event_id = $1 AND id = ANY($2::text[])",
          [req.params.eventId, ids],
        );
        if (rows.length !== ids.length) throw invalid("ticket_type_ids must belong to this event");
      }
      const { rows: [promo] } = await c.query<PromoCodeRow>(
        `INSERT INTO promo_codes
         (id, event_id, code, discount_type, discount_value, max_redemptions, ticket_type_ids, starts_at, ends_at, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (event_id, code) DO NOTHING RETURNING *`,
        [newId("promo"), req.params.eventId, body.code.toUpperCase(), body.discount_type,
          body.discount_value, body.max_redemptions ?? null, ids, body.starts_at ?? null,
          body.ends_at ?? null, body.active ?? true],
      );
      if (!promo) throw new ApiError("promo_code_taken", "Promo code already exists for this event");
      return presentPromo(promo, 0);
    });
    return reply.status(201).send({ promo_code });
  });

  app.get<{ Params: EventParams }>(path, async (req) => {
    const user = await requireUser(ctx, req);
    return withTeamRead(ctx.db, async (c) => {
      await eventFor(c, req.params, user.id);
      const scope = `orgs:${req.params.orgId}:events:${req.params.eventId}:promo-codes`;
      const page = parsePage(req.query, ctx.config.cursorSecret, scope);
      const { rows } = await c.query<PromoCodeRow & { redemptions: number }>(
        `SELECT p.*, (SELECT count(*) FROM promo_redemptions r
                       JOIN orders o ON o.id = r.order_id
                       WHERE r.promo_code_id = p.id
                         AND NOT r.released
                         AND o.status NOT IN ('expired', 'cancelled')
                          AND (o.status <> 'pending' OR o.expires_at IS NULL OR o.expires_at > statement_timestamp())) AS redemptions
         FROM promo_codes p WHERE p.event_id = $1 AND p.seq > $2 ORDER BY p.seq LIMIT $3`,
        [req.params.eventId, page.after, page.limit + 1],
      );
      return toPage(rows, page, ctx.config.cursorSecret, (p) => presentPromo(p, p.redemptions), scope);
    });
  });

  app.patch<{ Params: PromoParams }>(`${path}/:promoId`, async (req) => {
    const user = await requireUser(ctx, req);
    return tx(ctx.db, async (c) => {
      if (!noNul(req.params.orgId)) throw notFound("Organization");
      await lockTeamAccess(c, req.params.orgId);
      await eventFor(c, req.params, user.id);
      if (!noNul(req.params.promoId)) throw notFound("Promo code");
      const { rows: [promo] } = await c.query<PromoCodeRow>(
        "SELECT * FROM promo_codes WHERE event_id = $1 AND id = $2 FOR UPDATE",
        [req.params.eventId, req.params.promoId],
      );
      if (!promo) throw notFound("Promo code");
      const body = parse(patchBody, req.body);
      const maxRedemptions = body.max_redemptions === undefined ? promo.max_redemptions : body.max_redemptions;
      const endsAt = body.ends_at === undefined ? promo.ends_at : body.ends_at;
      if (promo.starts_at && endsAt && endsAt <= promo.starts_at) throw invalid("ends_at must be after starts_at");
      await releaseExpiredPromoRedemptions(c, promo.id);
      const redemptions = await promoRedemptions(c, promo.id);
      if (maxRedemptions !== null && maxRedemptions < redemptions) {
        throw new ApiError("max_redemptions_below_used", "Maximum redemptions is below current usage");
      }
      const { rows: [updated] } = await c.query<PromoCodeRow>(
        "UPDATE promo_codes SET max_redemptions = $2, ends_at = $3, active = $4 WHERE id = $1 RETURNING *",
        [promo.id, maxRedemptions, endsAt, body.active ?? promo.active],
      );
      return { promo_code: presentPromo(updated!, redemptions) };
    });
  });
}
