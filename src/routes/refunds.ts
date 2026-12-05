import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { tx } from "../db/pool.js";
import { assertTransition, lockOrder, noNul } from "../domain/orders.js";
import { refundTickets } from "../domain/refunds.js";
import { canCoverTeam, loadTeamAccess, lockTeamOrg, withTeamRead } from "../domain/teams.js";
import { promoteWaitlist } from "../domain/waitlist.js";
import { ApiError, forbidden, invalid, notFound } from "../errors.js";
import { sha256 } from "../ids.js";
import { parsePage, toPage } from "../pagination.js";
import { presentLedgerEntry, type LedgerEntryRow, type TicketRow } from "../present.js";
import { parse } from "../validate.js";

const RefundBody = z.object({
  ticket_ids: z.array(z.string().min(1).max(200).refine(noNul, "invalid id")).min(1)
    .refine((ids) => new Set(ids).size === ids.length, "ticket IDs must be unique"),
});
const KEY_PATTERN = new RegExp(`^[\\x20-\\x7E]{1,${LIMITS.idempotencyKeyMax}}$`);

type OrgParams = { orgId: string };
type RefundParams = OrgParams & { orderId: string };
type LedgerSummary = { gross_cents: number; refunded_cents: number; fees_cents: number; tax_cents: number };

export function refundsRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post<{ Params: RefundParams }>("/api/orgs/:orgId/orders/:orderId/refunds", async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { orgId, orderId } = req.params;
    if (!noNul(orgId) || !noNul(orderId)) throw notFound("Order");
    const result = await tx(ctx.db, async (c) => {
      await lockTeamOrg(c, orgId);
      const access = await loadTeamAccess(c, orgId, user.id);
      const { rows: [target] } = await c.query<{ event_id: string; team_id: string | null }>(
        "SELECT o.event_id, e.team_id FROM orders o JOIN events e ON e.id = o.event_id WHERE o.id = $1 AND o.org_id = $2", [orderId, orgId],
      );
      if (!target || !canCoverTeam(access, target.team_id)) throw notFound("Order");
      if (access.role !== "owner" && (!target.team_id || !access.leadTeamIds.includes(target.team_id))) throw forbidden();
      const key = req.headers["idempotency-key"];
      if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
        throw invalid(`Idempotency-Key header is required: 1 to ${LIMITS.idempotencyKeyMax} printable ASCII characters`);
      }
      const { ticket_ids: ticketIds } = parse(RefundBody, req.body);
      const hash = sha256(JSON.stringify({ org_id: orgId, order_id: orderId, ticket_ids: [...ticketIds].sort() }));
      const idem = [user.id, "refund", key];
      const inserted = await c.query(
        "INSERT INTO idempotency_keys (user_id, scope, key, request_hash) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [...idem, hash],
      );
      if (!inserted.rowCount) {
        const { rows: [prior] } = await c.query<{ request_hash: string; status_code: number; response: unknown }>(
          "SELECT request_hash, status_code, response FROM idempotency_keys WHERE user_id = $1 AND scope = $2 AND key = $3", idem,
        );
        if (!prior || prior.request_hash !== hash) throw new ApiError("idempotency_conflict", "Idempotency-Key was used with a different request");
        return { status: prior.status_code, body: prior.response };
      }
      await c.query("SELECT id FROM events WHERE id = $1 FOR NO KEY UPDATE", [target.event_id]);
      const locked = await lockOrder(c, orderId);
      if (!locked) throw notFound("Order");
      const { order, items, status } = locked;
      if (status !== "refunded") assertTransition(status, "refunded");
      const { rows: tickets } = await c.query<TicketRow>(
        "SELECT * FROM tickets WHERE order_id = $1 ORDER BY id FOR UPDATE", [orderId],
      );
      const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
      if (ticketIds.some((id) => !byId.has(id))) throw invalid("Ticket does not belong to this order");
      const selected = ticketIds.map((id) => byId.get(id)!);
      if (selected.some((ticket) => ticket.status === "void")) throw new ApiError("already_refunded");
      if (selected.some((ticket) => ticket.status === "checked_in")) throw new ApiError("ticket_checked_in");
      const allVoid = tickets.filter((ticket) => ticket.status !== "void").length === selected.length;
      const body = await refundTickets(c, order, items, selected, allVoid ? "refunded" : "partially_refunded");
      await promoteWaitlist(ctx, c, selected.map((ticket) => ticket.ticket_type_id));
      await c.query(
        "UPDATE idempotency_keys SET status_code = 201, response = $4 WHERE user_id = $1 AND scope = $2 AND key = $3",
        [...idem, JSON.stringify(body)],
      );
      return { status: 201, body };
    });
    return reply.status(result.status).send(result.body);
  });

  app.get<{ Params: OrgParams }>("/api/orgs/:orgId/ledger", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    if (!noNul(orgId)) throw notFound("Organization");
    return withTeamRead(ctx.db, async (c) => {
      const access = await loadTeamAccess(c, orgId, user.id);
      if (access.role !== "owner" && access.leadTeamIds.length === 0) throw forbidden();
      const secret = ctx.config.cursorSecret;
      const scope = `orgs:${orgId}:ledger`;
      const page = parsePage(req.query, secret, scope);
      const { rows } = await c.query<LedgerSummary & ((LedgerEntryRow & { seq: number }) | { id: null })>(
         `WITH scoped_orders AS (
            SELECT o.id, o.total_cents FROM orders o JOIN events e ON e.id = o.event_id
             WHERE o.org_id = $1 AND o.paid_at IS NOT NULL
               AND ($4::text[] IS NULL OR e.team_id = ANY($4::text[]))
          ), scoped AS (
            SELECT l.* FROM ledger_entries l WHERE l.org_id = $1
             AND ($4::text[] IS NULL OR EXISTS (SELECT 1 FROM orders o JOIN events e ON e.id = o.event_id WHERE o.id = l.order_id AND e.team_id = ANY($4::text[])))
          )
          SELECT summary.*, entries.*
            FROM (SELECT
                    (SELECT COALESCE(sum(total_cents), 0)::bigint FROM scoped_orders) AS gross_cents,
                    COALESCE(sum(t.refunded_cents) FILTER (WHERE t.status = 'void'), 0)::bigint AS refunded_cents,
                    COALESCE(sum(t.fee_cents - CASE WHEN t.status = 'void'
                      THEN LEAST(t.fee_cents, GREATEST(0, t.refunded_cents - t.price_cents - t.tax_cents))
                      ELSE 0 END), 0)::bigint AS fees_cents,
                    COALESCE(sum(t.tax_cents) FILTER (WHERE t.status <> 'void'), 0)::bigint AS tax_cents
                  FROM tickets t JOIN scoped_orders o ON o.id = t.order_id) summary
            LEFT JOIN (SELECT id, seq, order_id, type, amount_cents, created_at
                         FROM scoped WHERE seq > $2 ORDER BY seq LIMIT $3) entries ON true
           ORDER BY entries.seq`,
        [orgId, page.after, page.limit + 1, access.role === "owner" ? null : access.leadTeamIds],
      );
      const { gross_cents, refunded_cents, fees_cents, tax_cents } = rows[0]!;
      return {
        ...toPage(rows.filter((row) => row.id !== null), page, secret, presentLedgerEntry, scope),
        summary: { gross_cents, refunded_cents, net_cents: gross_cents - refunded_cents, fees_cents, tax_cents },
      };
    });
  });
}
