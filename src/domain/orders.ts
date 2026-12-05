import { roleIn } from "../auth.js";
import type { Client } from "../db/pool.js";
import { lockTicketTypes } from "./inventory.js";
import { ApiError, notFound } from "../errors.js";
import { newId, newTicketCode } from "../ids.js";
import { presentOrder, presentTicket, type OrderItemRow, type OrderRow, type TicketRow } from "../present.js";

export type OrderStatus = "pending" | "paid" | "cancelled" | "expired" | "partially_refunded" | "refunded";

// The order state machine. Every status change goes through assertTransition.
export const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  pending: ["paid", "cancelled", "expired"],
  paid: ["partially_refunded", "refunded"],
  partially_refunded: ["partially_refunded", "refunded"],
  refunded: [],
  cancelled: [],
  expired: [],
};

export function assertTransition(from: string, to: OrderStatus): void {
  if (!(TRANSITIONS[from as OrderStatus] ?? []).includes(to)) {
    throw new ApiError("invalid_order_state", `Order is ${from}; cannot become ${to}`);
  }
}

// A pending order past expires_at holds nothing and shows as expired, even before the sweeper runs.
export function effectiveStatus(o: OrderRow, now = new Date()): string {
  return o.status === "pending" && o.expires_at && o.expires_at <= now ? "expired" : o.status;
}

export const noNul = (s: string) => !s.includes("\0");

export async function loadItems(c: Client, orderIds: string[]): Promise<Map<string, OrderItemRow[]>> {
  const out = new Map<string, OrderItemRow[]>(orderIds.map((id) => [id, []]));
  if (orderIds.length === 0) return out;
  const r = await c.query<OrderItemRow & { order_id: string }>(
    `SELECT order_id, ticket_type_id, quantity, unit_price_cents, unit_discount_cents, unit_fee_cents, unit_tax_cents
       FROM order_items WHERE order_id = ANY($1) ORDER BY ticket_type_id`,
    [orderIds],
  );
  for (const row of r.rows) out.get(row.order_id)?.push(row);
  return out;
}

export async function loadOrderWithItems(c: Client, orderId: string, lock = false): Promise<{ order: OrderRow; items: OrderItemRow[] } | null> {
  if (!noNul(orderId)) return null;
  const r = await c.query<OrderRow>(`SELECT * FROM orders WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [orderId]);
  const order = r.rows[0];
  if (!order) return null;
  return { order, items: (await loadItems(c, [order.id])).get(order.id)! };
}

// Lock order: the order's ticket types (sorted), then the order row. Never the reverse.
// `status` is the effective status, judged with clock_timestamp() after the locks, so a hold that just
// lapsed can't be paid while a concurrent buyer (whose remaining already excludes it) takes the unit.
export async function lockOrder(c: Client, orderId: string): Promise<{ order: OrderRow; items: OrderItemRow[]; status: string } | null> {
  if (!noNul(orderId)) return null;
  const items = (await loadItems(c, [orderId])).get(orderId)!;
  await lockTicketTypes(c, items.map((i) => i.ticket_type_id));
  const r = await c.query<OrderRow & { live: boolean }>(
    "SELECT *, (expires_at IS NULL OR expires_at > clock_timestamp()) AS live FROM orders WHERE id = $1 FOR UPDATE",
    [orderId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const { live, ...order } = row;
  return { order, items, status: order.status === "pending" && !live ? "expired" : order.status };
}

export async function loadTickets(c: Client, orderId: string): Promise<TicketRow[]> {
  const r = await c.query<TicketRow>("SELECT * FROM tickets WHERE order_id = $1 ORDER BY seq", [orderId]);
  return r.rows;
}

// Buyer, or owner/staff of the order's org, may see it; anyone else gets 404.
export async function visibleOrder(c: Client, orderId: string, userId: string): Promise<{ order: OrderRow; items: OrderItemRow[]; isBuyer: boolean }> {
  const found = await loadOrderWithItems(c, orderId);
  if (!found) throw notFound("Order");
  const isBuyer = found.order.user_id === userId;
  if (!isBuyer && !(await roleIn(c, found.order.org_id, userId))) throw notFound("Order");
  return { ...found, isBuyer };
}

export const presentOrderView = (o: OrderRow, items: OrderItemRow[]) => ({ ...presentOrder(o, items), status: effectiveStatus(o) });

// Ticket codes go only to the buyer; staff views and webhooks never carry them.
export const presentTickets = (tickets: TicketRow[], withCode: boolean) => tickets.map((t) => presentTicket(t, withCode));

// One ticket per unit bought, priced at the unit price, held by the given person.
export async function issueTickets(
  c: Client,
  order: Pick<OrderRow, "id" | "event_id">,
  items: OrderItemRow[],
  holder: { email: string; name: string },
): Promise<TicketRow[]> {
  const ids: string[] = [], types: string[] = [], codes: string[] = [], prices: number[] = [], fees: number[] = [], taxes: number[] = [];
  for (const item of items) {
    for (let i = 0; i < item.quantity; i++) {
      ids.push(newId("tkt"));
      types.push(item.ticket_type_id);
      codes.push(newTicketCode());
      // price_cents on the ticket is the price actually paid: list price minus any promo discount.
      prices.push(item.unit_price_cents - (item.unit_discount_cents ?? 0));
      fees.push(item.unit_fee_cents ?? 0);
      taxes.push(item.unit_tax_cents ?? 0);
    }
  }
  const r = await c.query<TicketRow>(
    `INSERT INTO tickets (id, order_id, event_id, ticket_type_id, holder_email, holder_name, code, price_cents, fee_cents, tax_cents)
     SELECT id, $1, $2, tt, $3, $4, code, price, fee, tax
       FROM unnest($5::text[], $6::text[], $7::text[], $8::bigint[], $9::bigint[], $10::bigint[]) WITH ORDINALITY AS x(id, tt, code, price, fee, tax, n)
      ORDER BY n
     RETURNING *`,
    [order.id, order.event_id, holder.email, holder.name, ids, types, codes, prices, fees, taxes],
  );
  return r.rows;
}
