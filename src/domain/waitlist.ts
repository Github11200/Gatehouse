import type { Ctx } from "../context.js";
import type { Client } from "../db/pool.js";
import { newId } from "../ids.js";
import type { OrderItemRow, OrderRow } from "../present.js";
import { emitWebhook } from "../webhooks/emit.js";
import { remainingByType } from "./inventory.js";
import { issueTickets, presentOrderView, presentTickets } from "./orders.js";

export async function promoteWaitlist(ctx: Ctx, c: Client, ticketTypeIds: string[]): Promise<void> {
  const remaining = await remainingByType(c, ticketTypeIds);
  for (const [ticketTypeId, units] of remaining) {
    if (units <= 0) continue;
    const { rows: [type] } = await c.query<{ event_id: string; org_id: string; price_cents: number; sales_closed: boolean }>(
      `SELECT tt.event_id, e.org_id, tt.price_cents,
              (e.starts_at <= now() OR (tt.sales_end IS NOT NULL AND tt.sales_end <= now())) AS sales_closed
         FROM ticket_types tt JOIN events e ON e.id = tt.event_id
        WHERE tt.id = $1 AND e.status = 'published'`, [ticketTypeId],
    );
    if (!type) continue;
    // Sales closed (event started or past the ticket type sales_end): leave released inventory as-is.
    if (type.sales_closed) continue;
    const free = type.price_cents === 0;
    const items: OrderItemRow[] = [{ ticket_type_id: ticketTypeId, quantity: 1, unit_price_cents: type.price_cents }];
    const { rows: waiters } = await c.query<{ entry_id: string; user_id: string; email: string; name: string }>(
      `SELECT w.id AS entry_id, w.user_id, u.email, u.name FROM waitlist_entries w JOIN users u ON u.id = w.user_id
        WHERE w.ticket_type_id = $1 ORDER BY w.seq LIMIT $2`, [ticketTypeId, units],
    );
    for (const waiter of waiters) {
      const { rows: [order] } = await c.query<OrderRow>(
        `INSERT INTO orders (id, user_id, event_id, org_id, status, total_cents, expires_at, paid_at)
         VALUES ($1, $2, $3, $4, $5, $6,
                 CASE WHEN NOT $7 THEN clock_timestamp() + make_interval(secs => $8) END,
                 CASE WHEN $7 THEN clock_timestamp() END) RETURNING *`,
        [newId("ord"), waiter.user_id, type.event_id, type.org_id, free ? "paid" : "pending", type.price_cents, free, ctx.config.orderHoldSeconds],
      );
      await c.query(
        "INSERT INTO order_items (order_id, ticket_type_id, quantity, unit_price_cents) VALUES ($1, $2, 1, $3)",
        [order!.id, ticketTypeId, type.price_cents],
      );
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
