import type { Client } from "../db/pool.js";

// remaining = quantity - non-void tickets - units held by live pending orders.
// Use the statement's time so inventory reads after a lock wait don't see stale holds.
export const REMAINING_SQL = `
  CASE WHEN tt.seated THEN
    (SELECT count(*) FROM seats s LEFT JOIN orders so ON so.id = s.order_id
      WHERE s.ticket_type_id = tt.id AND (s.status = 'available'
         OR (s.status = 'held' AND so.status = 'pending' AND so.expires_at <= statement_timestamp())))
  ELSE tt.quantity
    - (SELECT count(*) FROM tickets t WHERE t.ticket_type_id = tt.id AND t.status <> 'void')
    - COALESCE((SELECT sum(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
                  WHERE oi.ticket_type_id = tt.id AND o.status = 'pending' AND o.expires_at > statement_timestamp()), 0)
  END`;

export async function remainingByType(c: Client, ticketTypeIds: string[]): Promise<Map<string, number>> {
  if (ticketTypeIds.length === 0) return new Map();
  const r = await c.query<{ id: string; remaining: number }>(
    `SELECT tt.id, (${REMAINING_SQL})::int AS remaining FROM ticket_types tt WHERE tt.id = ANY($1)`,
    [ticketTypeIds],
  );
  return new Map(r.rows.map((row) => [row.id, row.remaining]));
}

// Every write that changes inventory locks its ticket types first, in id order
// (so two transactions never deadlock), then reads remaining inside the lock.
export async function lockTicketTypes(c: Client, ticketTypeIds: string[]): Promise<void> {
  const ids = [...new Set(ticketTypeIds)].sort();
  await c.query("SELECT id FROM ticket_types WHERE id = ANY($1) ORDER BY id FOR UPDATE", [ids]);
}
