import type { Client } from "../db/pool.js";
import { newId } from "../ids.js";
import { presentRefund, type OrderItemRow, type OrderRow, type RefundRow, type TicketRow } from "../present.js";
import { emitWebhook } from "../webhooks/emit.js";
import { assertTransition, presentOrderView } from "./orders.js";

export async function refundTickets(
  c: Client,
  order: OrderRow,
  items: OrderItemRow[],
  tickets: TicketRow[],
  status: "refunded" | "partially_refunded",
) {
  assertTransition(order.status, status);
  const ticketIds = tickets.map((ticket) => ticket.id);
  const amount = tickets.reduce((sum, ticket) => sum + ticket.price_cents, 0);
  await c.query("UPDATE tickets SET status = 'void' WHERE id = ANY($1)", [ticketIds]);
  const { rows: [refund] } = await c.query<RefundRow>(
    "INSERT INTO refunds (id, order_id, amount_cents, ticket_ids) VALUES ($1, $2, $3, $4) RETURNING *",
    [newId("ref"), order.id, amount, ticketIds],
  );
  await c.query(
    "INSERT INTO ledger_entries (id, org_id, order_id, type, amount_cents) VALUES ($1, $2, $3, 'refund', $4)",
    [newId("led"), order.org_id, order.id, amount],
  );
  const { rows: [updated] } = await c.query<OrderRow>(
    "UPDATE orders SET status = $2, updated_at = clock_timestamp() WHERE id = $1 RETURNING *",
    [order.id, status],
  );
  const result = { refund: presentRefund(refund!), order: presentOrderView(updated!, items) };
  await emitWebhook(c, order.org_id, order.event_id, "order.refunded", result);
  return result;
}
