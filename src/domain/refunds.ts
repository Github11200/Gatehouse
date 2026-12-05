import type { Client } from "../db/pool.js";
import { newId } from "../ids.js";
import { presentRefund, type OrderItemRow, type OrderRow, type RefundRow, type TicketRow } from "../present.js";
import { emitWebhook } from "../webhooks/emit.js";
import { assertTransition, orderPromoCode, presentOrderView } from "./orders.js";

export async function refundTickets(
  c: Client,
  order: OrderRow,
  items: OrderItemRow[],
  tickets: TicketRow[],
  status: "refunded" | "partially_refunded",
  includeFees = false,
) {
  // Cancelling an event can still return retained fees on a fully refunded order.
  if (!(includeFees && order.status === "refunded" && status === "refunded")) {
    assertTransition(order.status, status);
  }
  const ticketIds = tickets.map((ticket) => ticket.id);
  // A normal refund returns price_paid + tax and keeps the fee. Cancelling an event
  // (includeFees) returns price_paid + fee + tax. Each void ticket records what it was paid back.
  const refundOf = (ticket: TicketRow) =>
    ticket.price_cents + ticket.tax_cents + (includeFees ? ticket.fee_cents : 0) - ticket.refunded_cents;
  const refunds = tickets.map(refundOf);
  const amount = refunds.reduce((sum, cents) => sum + cents, 0);
  await c.query(
    `UPDATE tickets AS t SET status = 'void', refunded_cents = t.refunded_cents + v.refunded
       FROM unnest($1::text[], $2::bigint[]) AS v(id, refunded) WHERE t.id = v.id`,
    [ticketIds, refunds],
  );
  await c.query(
    "UPDATE seats SET status = 'available', order_id = NULL, ticket_id = NULL WHERE ticket_id = ANY($1) AND status = 'sold'",
    [ticketIds],
  );
  const { rows: [refund] } = await c.query<RefundRow>(
    "INSERT INTO refunds (id, order_id, amount_cents, ticket_ids) VALUES ($1, $2, $3, $4) RETURNING *",
    [newId("ref"), order.id, amount, ticketIds],
  );
  // Cancelling an event refunds only what was paid for, so a free order (total 0) gets no
  // 0-cent ledger entry or order.refunded webhook. An owner's refund always writes both,
  // even when it returns 0 (a price-0 ticket whose fee is kept).
  const movesMoney = !(includeFees && order.total_cents === 0);
  if (movesMoney) {
    await c.query(
      "INSERT INTO ledger_entries (id, org_id, order_id, type, amount_cents) VALUES ($1, $2, $3, 'refund', $4)",
      [newId("led"), order.org_id, order.id, amount],
    );
  }
  const { rows: [updated] } = await c.query<OrderRow>(
    "UPDATE orders SET status = $2, updated_at = clock_timestamp() WHERE id = $1 RETURNING *",
    [order.id, status],
  );
  const result = { refund: presentRefund(refund!), order: presentOrderView(updated!, items, await orderPromoCode(c, order)) };
  if (movesMoney) await emitWebhook(c, order.org_id, order.event_id, "order.refunded", result);
  return result;
}
