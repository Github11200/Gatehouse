import { iso } from "./time.js";

// The one place that decides what each resource looks like in a response.
// Never add password hashes, tokens, secrets or full card numbers here.

export interface UserRow { id: string; email: string; name: string; created_at: Date }
export const presentUser = (u: UserRow) => ({ id: u.id, email: u.email, name: u.name, created_at: iso(u.created_at) });

export interface OrgRow { id: string; name: string; slug: string; created_at: Date }
export const presentOrg = (o: OrgRow) => ({ id: o.id, name: o.name, slug: o.slug, created_at: iso(o.created_at) });

export interface EventRow {
  id: string; org_id: string; team_id: string | null; title: string; description: string; timezone: string;
  starts_at_local: string; ends_at_local: string; starts_at: Date; ends_at: Date;
  status: string; has_cover: boolean; tax_rate_bps: number; created_at: Date; updated_at: Date;
}
export const presentEvent = (e: EventRow) => ({
  id: e.id,
  org_id: e.org_id,
  team_id: e.team_id ?? null,
  title: e.title,
  description: e.description,
  timezone: e.timezone,
  starts_at_local: e.starts_at_local,
  ends_at_local: e.ends_at_local,
  starts_at: iso(e.starts_at),
  ends_at: iso(e.ends_at),
  status: e.status,
  tax_rate_bps: e.tax_rate_bps,
  cover_url: e.has_cover ? `/api/events/${e.id}/cover` : null,
  created_at: iso(e.created_at),
  updated_at: iso(e.updated_at),
});

export interface TicketTypeRow {
  id: string; event_id: string; name: string; price_cents: number; quantity: number;
  max_per_order: number; sales_start: Date | null; sales_end: Date | null; created_at: Date;
  remaining: number; fee_cents: number; seated: boolean;
}
export const presentTicketType = (t: TicketTypeRow) => ({
  id: t.id,
  event_id: t.event_id,
  name: t.name,
  price_cents: t.price_cents,
  fee_cents: t.fee_cents,
  quantity: t.quantity,
  max_per_order: t.max_per_order,
  seated: t.seated,
  sales_start: iso(t.sales_start),
  sales_end: iso(t.sales_end),
  remaining: t.remaining,
  created_at: iso(t.created_at),
});

export interface OrderItemRow {
  ticket_type_id: string; quantity: number; unit_price_cents: number;
  unit_discount_cents?: number; unit_fee_cents?: number; unit_tax_cents?: number;
}
export interface OrderRow {
  id: string; user_id: string; event_id: string; org_id: string; status: string; total_cents: number;
  subtotal_cents: number; discount_cents: number; fees_cents: number; tax_cents: number; promo_code_id: string | null;
  expires_at: Date | null; card_last4: string | null; paid_at: Date | null; created_at: Date; updated_at: Date;
}
export const presentOrder = (o: OrderRow, items: OrderItemRow[], promoCode: string | null = null) => ({
  id: o.id,
  user_id: o.user_id,
  event_id: o.event_id,
  org_id: o.org_id,
  status: o.status,
  subtotal_cents: o.subtotal_cents,
  discount_cents: o.discount_cents,
  fees_cents: o.fees_cents,
  tax_cents: o.tax_cents,
  total_cents: o.total_cents,
  promo_code: promoCode,
  expires_at: iso(o.expires_at),
  card_last4: o.card_last4,
  paid_at: iso(o.paid_at),
  items: items.map((i) => ({ ticket_type_id: i.ticket_type_id, quantity: i.quantity, unit_price_cents: i.unit_price_cents })),
  created_at: iso(o.created_at),
  updated_at: iso(o.updated_at),
});

export interface TicketRow {
  id: string; order_id: string | null; event_id: string; ticket_type_id: string; holder_email: string;
  holder_name: string; code: string; status: string; price_cents: number; checked_in_at: Date | null; created_at: Date;
  fee_cents: number; tax_cents: number; refunded_cents: number; seat: string | null; transfer_count: number;
}
// withCode=false for webhooks and staff listings: ticket codes never leave in webhooks.
// After a transfer, only the new holder and org owners/staff pass withCode=true (Addendum B).
export const presentTicket = (t: TicketRow, withCode = true) => ({
  id: t.id,
  order_id: t.order_id,
  event_id: t.event_id,
  ticket_type_id: t.ticket_type_id,
  holder_email: t.holder_email,
  holder_name: t.holder_name,
  ...(withCode ? { code: t.code } : {}),
  status: t.status,
  seat: t.seat,
  price_cents: t.price_cents,
  price_paid_cents: t.price_cents,
  fee_cents: t.fee_cents,
  tax_cents: t.tax_cents,
  refunded_cents: t.refunded_cents,
  transfer_count: t.transfer_count,
  checked_in_at: iso(t.checked_in_at),
  created_at: iso(t.created_at),
});

export interface RefundRow { id: string; order_id: string; amount_cents: number; ticket_ids: string[]; created_at: Date }
export const presentRefund = (r: RefundRow) => ({
  id: r.id, order_id: r.order_id, amount_cents: r.amount_cents, ticket_ids: r.ticket_ids, created_at: iso(r.created_at),
});

export interface LedgerEntryRow { id: string; order_id: string | null; type: string; amount_cents: number; created_at: Date }
export const presentLedgerEntry = (e: LedgerEntryRow) => ({
  id: e.id, order_id: e.order_id, type: e.type, amount_cents: e.amount_cents, created_at: iso(e.created_at),
});
