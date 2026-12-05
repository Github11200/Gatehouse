import type { Ctx } from "../context.js";
import type { Client } from "../db/pool.js";
import { newId } from "../ids.js";
import type { OrderItemRow, OrderRow } from "../present.js";
import { emitWebhook } from "../webhooks/emit.js";
import { remainingByType } from "./inventory.js";
import { issueTickets, presentOrderView, presentTickets } from "./orders.js";
import { priceUnit } from "./pricing.js";
import { holdSeats } from "./seats.js";

export async function promoteWaitlist(ctx: Ctx, c: Client, ticketTypeIds: string[]): Promise<void> {
  const remaining = await remainingByType(c, ticketTypeIds);
  for (const [ticketTypeId, units] of remaining) {
    if (units <= 0) continue;
    const { rows: [type] } = await c.query<{ event_id: string; org_id: string; price_cents: number; fee_cents: number; tax_rate_bps: number; seated: boolean }>(
      `SELECT tt.event_id, e.org_id, tt.price_cents, tt.fee_cents, e.tax_rate_bps, tt.seated
         FROM ticket_types tt JOIN events e ON e.id = tt.event_id
        WHERE tt.id = $1 AND e.status = 'published'`, [ticketTypeId],
    );
    if (!type) continue;
    const unit = priceUnit({ price_cents: type.price_cents, fee_cents: type.fee_cents, tax_rate_bps: type.tax_rate_bps });
    const total = unit.price_paid_cents + unit.fee_cents + unit.tax_cents;
    const free = total === 0;
    const items: OrderItemRow[] = [{ ticket_type_id: ticketTypeId, quantity: 1, unit_price_cents: type.price_cents,
      unit_discount_cents: 0, unit_fee_cents: unit.fee_cents, unit_tax_cents: unit.tax_cents }];
    const available = type.seated ? (await c.query<{ label: string }>(
      `SELECT s.label FROM seats s LEFT JOIN orders o ON o.id = s.order_id WHERE s.ticket_type_id = $1
       AND (s.status = 'available' OR (s.status = 'held' AND o.status = 'pending' AND o.expires_at <= clock_timestamp()))
        ORDER BY s.seq LIMIT $2 FOR UPDATE OF s`, [ticketTypeId, units],
    )).rows : [];
    const { rows: waiters } = await c.query<{ entry_id: string; user_id: string; email: string; name: string }>(
      `SELECT w.id AS entry_id, w.user_id, u.email, u.name FROM waitlist_entries w JOIN users u ON u.id = w.user_id
        WHERE w.ticket_type_id = $1 ORDER BY w.seq LIMIT $2`, [ticketTypeId, units],
    );
    for (const [index, waiter] of waiters.entries()) {
      if (type.seated && !available[index]) break;
      const { rows: [order] } = await c.query<OrderRow>(
        `INSERT INTO orders (id, user_id, event_id, org_id, status, total_cents, subtotal_cents, discount_cents, fees_cents, tax_cents, expires_at, paid_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9,
                 CASE WHEN NOT $10 THEN clock_timestamp() + make_interval(secs => $11) END,
                 CASE WHEN $10 THEN clock_timestamp() END) RETURNING *`,
        [newId("ord"), waiter.user_id, type.event_id, type.org_id, free ? "paid" : "pending", total,
          type.price_cents, unit.fee_cents, unit.tax_cents, free, ctx.config.orderHoldSeconds],
      );
      await c.query(
        "INSERT INTO order_items (order_id, ticket_type_id, quantity, unit_price_cents, unit_fee_cents, unit_tax_cents) VALUES ($1, $2, 1, $3, $4, $5)",
        [order!.id, ticketTypeId, type.price_cents, unit.fee_cents, unit.tax_cents],
      );
      if (type.seated) await holdSeats(c, order!.id, [{ ticket_type_id: ticketTypeId, seats: [available[index]!.label] }]);
      const view = presentOrderView(order!, items);
      if (free) {
        const tickets = await issueTickets(c, order!, items, waiter);
        await emitWebhook(c, type.org_id, type.event_id, "order.paid", { order: view, tickets: presentTickets(tickets, false) });
      }
      await c.query("DELETE FROM waitlist_entries WHERE id = $1", [waiter.entry_id]);
      await emitWebhook(c, type.org_id, type.event_id, "waitlist.promoted", { order: view, ticket_type_id: ticketTypeId, user_id: waiter.user_id });
    }
  }
}

// Number of people waiting; public buyers can't take released units while this is > 0.
export async function waitlistCount(c: Client, ticketTypeId: string): Promise<number> {
  const r = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM waitlist_entries WHERE ticket_type_id = $1", [ticketTypeId]);
  return r.rows[0]?.n ?? 0;
}
