import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMember, requireUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { tx } from "../db/pool.js";
import { lockTicketTypes } from "../domain/inventory.js";
import { assertTransition, loadItems, noNul } from "../domain/orders.js";
import { refundTickets } from "../domain/refunds.js";
import { canCoverTeam, loadTeamAccess, lockTeamAccess } from "../domain/teams.js";
import { ApiError, forbidden, notFound } from "../errors.js";
import { presentEvent, type EventRow, type OrderRow, type TicketRow } from "../present.js";
import { parse } from "../validate.js";
import { emitWebhook } from "../webhooks/emit.js";

const EmptyBody = z.strictObject({});
type Params = { orgId: string; eventId: string };

export function cancelRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post<{ Params: Params }>("/api/orgs/:orgId/events/:eventId/cancel", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId, eventId } = req.params;
    if (!noNul(orgId) || !noNul(eventId)) throw notFound("Event");
    return tx(ctx.db, async (c) => {
      await lockTeamAccess(c, orgId);
      const role = await requireMember(c, orgId, user.id);
      const access = await loadTeamAccess(c, orgId, user.id);
      const { rows: [event] } = await c.query<EventRow>(
        "SELECT * FROM events WHERE id = $1 AND org_id = $2 FOR NO KEY UPDATE", [eventId, orgId],
      );
      if (!event || !canCoverTeam(access, event.team_id)) throw notFound("Event");
      if (role !== "owner") throw forbidden();
      parse(EmptyBody, req.body);
      if (event.status === "cancelled") throw new ApiError("event_cancelled");

      const types = await c.query<{ id: string }>("SELECT id FROM ticket_types WHERE event_id = $1", [eventId]);
      const typeIds = types.rows.map((type) => type.id);
      await lockTicketTypes(c, typeIds);
      const { rows: orders } = await c.query<OrderRow>(
        "SELECT * FROM orders WHERE event_id = $1 ORDER BY id FOR UPDATE", [eventId],
      );
      const { rows: tickets } = await c.query<TicketRow>(
        `SELECT * FROM tickets WHERE event_id = $1
           AND (status <> 'void' OR refunded_cents < price_cents + fee_cents + tax_cents)
         ORDER BY id FOR UPDATE`, [eventId],
      );
      const byOrder = new Map<string, TicketRow[]>();
      for (const ticket of tickets) {
        if (ticket.order_id === null) continue;
        const group = byOrder.get(ticket.order_id);
        if (group) group.push(ticket);
        else byOrder.set(ticket.order_id, [ticket]);
      }
      const paid = orders.filter((order) => order.paid_at && byOrder.has(order.id));
      const items = await loadItems(c, paid.map((order) => order.id));
      for (const order of paid) {
        // Cancelling an event refunds everything paid, fees included.
        await refundTickets(c, order, items.get(order.id)!, byOrder.get(order.id) ?? [], "refunded", true);
      }
      const pending = orders.filter((order) => order.status === "pending");
      for (const order of pending) assertTransition(order.status, "cancelled");
      if (pending.length) await c.query(
        `UPDATE orders SET status = CASE WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE 'cancelled' END,
         updated_at = clock_timestamp() WHERE id = ANY($1)`,
        [pending.map((order) => order.id)],
      );
      if (pending.length) await c.query(
        "UPDATE promo_redemptions SET released = true WHERE order_id = ANY($1) AND NOT released",
        [pending.map((order) => order.id)],
      );
      await c.query("UPDATE tickets SET status = 'void' WHERE event_id = $1 AND status <> 'void'", [eventId]);
      await c.query(
        "UPDATE seats SET status = 'available', order_id = NULL, ticket_id = NULL WHERE ticket_type_id = ANY($1) AND status <> 'available'",
        [typeIds],
      );
      await c.query("DELETE FROM waitlist_entries WHERE ticket_type_id = ANY($1)", [typeIds]);
      const { rows: [cancelled] } = await c.query<EventRow>(
        "UPDATE events SET status = 'cancelled', updated_at = clock_timestamp() WHERE id = $1 RETURNING *", [eventId],
      );
      const body = { event: presentEvent(cancelled!) };
      await emitWebhook(c, orgId, eventId, "event.cancelled", body);
      return body;
    });
  });
}
