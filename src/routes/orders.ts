import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMember, requireUser, type AuthedUser } from "../auth.js";
import { CARDS, LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { availabilityByType, lockTicketTypes } from "../domain/inventory.js";
import { orderTotals, priceUnit } from "../domain/pricing.js";
import {
  assertTransition, issueTickets, loadItems, lockOrder, noNul, presentOrderView, presentTickets,
  loadTickets, orderPromoCode, visibleOrder,
} from "../domain/orders.js";
import { checkPromoRedemptions, insertPromoRedemption, lockAndValidatePromo, promoDiscount, releasePromoRedemption } from "../domain/promo.js";
import { lockAndValidateSeats, holdSeats, releaseOrderSeats } from "../domain/seats.js";
import { promoteWaitlist } from "../domain/waitlist.js";
import { canCoverTeam, loadTeamAccess, withTeamRead } from "../domain/teams.js";
import { ApiError, forbidden, invalid, notFound } from "../errors.js";
import { newId, sha256 } from "../ids.js";
import { parsePage, toPage } from "../pagination.js";
import { presentTicket, type EventRow, type OrderItemRow, type OrderRow, type TicketRow } from "../present.js";
import { emitWebhook } from "../webhooks/emit.js";
import { int, parse, requireEmptyBody } from "../validate.js";

const OrderBody = z.object({
  items: z.array(z.strictObject({
    ticket_type_id: z.string().min(1).max(200).refine(noNul, "invalid id"),
    quantity: int(1, LIMITS.quantityMax).optional(),
    seats: z.array(z.string().regex(LIMITS.seatLabelPattern)).min(1).max(LIMITS.seatsMax).optional(),
  }).refine((line) => (line.quantity === undefined) !== (line.seats === undefined), "Provide quantity or seats, not both")).min(1).max(100),
  promo_code: z.string().optional(),
});

const KEY_PATTERN = new RegExp(`^[\\x20-\\x7E]{1,${LIMITS.idempotencyKeyMax}}$`);

type Line = { ticket_type_id: string; quantity: number; seats?: string[] };
type OrderParams = { orderId: string };

function presentBuyerTickets(tickets: TicketRow[], email: string) {
  const holder = email.toLowerCase();
  return tickets.map((ticket) => presentTicket(ticket, ticket.holder_email.toLowerCase() === holder));
}

function idempotencyKey(header: unknown): string {
  if (typeof header !== "string" || !KEY_PATTERN.test(header)) {
    throw invalid(`Idempotency-Key header is required: 1 to ${LIMITS.idempotencyKeyMax} printable ASCII characters`);
  }
  return header;
}

// Lines for the same ticket type are summed; sorted so split or reordered lines hash the same.
function aggregate(items: Line[]): Line[] {
  const sums = new Map<string, Line>();
  for (const i of items) {
    const prior = sums.get(i.ticket_type_id);
    if (prior && Boolean(prior.seats) !== Boolean(i.seats)) throw invalid("Cannot mix seats and quantity for a ticket type");
    if (!prior) sums.set(i.ticket_type_id, { ticket_type_id: i.ticket_type_id, quantity: i.quantity, ...(i.seats ? { seats: [...i.seats] } : {}) });
    else {
      prior.quantity += i.quantity;
      if (i.seats) prior.seats!.push(...i.seats);
    }
  }
  const lines = [...sums.values()].sort((a, b) => a.ticket_type_id < b.ticket_type_id ? -1 : a.ticket_type_id > b.ticket_type_id ? 1 : 0);
  for (const line of lines) {
    if (!line.seats) continue;
    line.seats = line.seats.map((s) => s.toLowerCase()).sort();
    if (new Set(line.seats).size !== line.seats.length) throw invalid("Duplicate seat in order");
  }
  return lines;
}

const PayBody = z.strictObject({ card_number: z.unknown().optional() });

function cardResult(body: unknown): "success" | "declined" {
  const { card_number: card } = parse(PayBody, body);
  if (card === CARDS.success) return "success";
  if (card === CARDS.declined) return "declined";
  throw new ApiError("invalid_card", "Card number is not valid");
}

interface LockedType { id: string; price_cents: number; fee_cents: number; seated: boolean; sales_start: Date | null; sales_end: Date | null }

async function createOrder(ctx: Ctx, c: Client, eventId: string, lines: Line[], user: AuthedUser, promoCode?: string) {
  const ids = lines.map((l) => l.ticket_type_id);
  await lockTicketTypes(c, ids);
  const ev = await c.query<EventRow>("SELECT * FROM events WHERE id = $1 AND status = 'published'", [eventId]);
  const event = ev.rows[0];
  if (!event) throw notFound("Event");
  const types = await c.query<LockedType>(
    "SELECT id, price_cents, fee_cents, seated, sales_start, sales_end FROM ticket_types WHERE event_id = $1 AND id = ANY($2)",
    [eventId, ids],
  );
  const byId = new Map(types.rows.map((t) => [t.id, t]));
  if (lines.some((l) => byId.get(l.ticket_type_id)?.seated !== Boolean(l.seats))) throw invalid("Seats required for seated types; quantity required for unseated types");
  // Resolve all 400s for the whole request before any 409, retaining the row locks.
  const seatsAvailable = await lockAndValidateSeats(c, lines);
  const promo = promoCode === undefined ? null : await lockAndValidatePromo(c, eventId, promoCode, ids);
  const now = new Date();
  for (const t of types.rows) {
    if ((t.sales_start && now < t.sales_start) || (t.sales_end && now >= t.sales_end) || now >= event.starts_at) {
      throw new ApiError("sales_closed", "Ticket sales are closed");
    }
  }
  if (!seatsAvailable) throw new ApiError("seat_unavailable", "Seat is not available");
  const stock = await availabilityByType(c, ids);
  for (const l of lines) {
    const { remaining = 0, waitlisted = 0 } = stock.get(l.ticket_type_id) ?? {};
    if ((!l.seats && l.quantity > remaining) || waitlisted > 0) {
      throw new ApiError("sold_out", "Not enough tickets left");
    }
  }

  if (promo) await checkPromoRedemptions(c, promo, user.id);
  const items: OrderItemRow[] = lines.map((l) => {
    const t = byId.get(l.ticket_type_id)!;
    const unit = priceUnit({
      price_cents: t.price_cents,
      fee_cents: t.fee_cents,
      tax_rate_bps: event.tax_rate_bps,
      discount_cents: promo ? promoDiscount(promo, t.id, t.price_cents) : 0,
    });
    return {
      ticket_type_id: l.ticket_type_id,
      quantity: l.quantity,
      unit_price_cents: t.price_cents,
      unit_discount_cents: unit.discount_cents,
      unit_fee_cents: unit.fee_cents,
      unit_tax_cents: unit.tax_cents,
    };
  });
  const totals = orderTotals(items.map((i) => ({
    quantity: i.quantity,
    list_price_cents: i.unit_price_cents,
    unit: {
      price_paid_cents: i.unit_price_cents - (i.unit_discount_cents ?? 0),
      discount_cents: i.unit_discount_cents ?? 0,
      fee_cents: i.unit_fee_cents ?? 0,
      tax_cents: i.unit_tax_cents ?? 0,
    },
  })));
  // An order is free only when the total is 0: a price-0 ticket with a fee still must be paid.
  const free = totals.total_cents === 0;
  const { rows: [order] } = await c.query<OrderRow>(
    `INSERT INTO orders (id, user_id, event_id, org_id, status, total_cents, subtotal_cents, discount_cents, fees_cents, tax_cents, promo_code_id, expires_at, paid_at)
     VALUES ($1, $2, $3, $4, $5, $6, $9, $10, $11, $12, $13,
             CASE WHEN $7 THEN NULL ELSE clock_timestamp() + make_interval(secs => $8) END,
             CASE WHEN $7 THEN now() END)
     RETURNING *`,
    [newId("ord"), user.id, eventId, event.org_id, free ? "paid" : "pending", totals.total_cents, free, ctx.config.orderHoldSeconds,
     totals.subtotal_cents, totals.discount_cents, totals.fees_cents, totals.tax_cents, promo?.id ?? null],
  );
  if (promo) await insertPromoRedemption(c, promo.id, user.id, order!.id);
  await c.query(
    `INSERT INTO order_items (order_id, ticket_type_id, quantity, unit_price_cents, unit_discount_cents, unit_fee_cents, unit_tax_cents)
     SELECT $1, * FROM unnest($2::text[], $3::int[], $4::bigint[], $5::bigint[], $6::bigint[], $7::bigint[])`,
    [order!.id, items.map((i) => i.ticket_type_id), items.map((i) => i.quantity), items.map((i) => i.unit_price_cents),
      items.map((i) => i.unit_discount_cents ?? 0), items.map((i) => i.unit_fee_cents ?? 0), items.map((i) => i.unit_tax_cents ?? 0)],
  );
  await holdSeats(c, order!.id, lines);
  const tickets = free ? await issueTickets(c, order!, items, user) : [];
  const view = presentOrderView(order!, items, promo?.code);
  if (free) await emitWebhook(c, event.org_id, eventId, "order.paid", { order: view, tickets: presentTickets(tickets, false) });
  return { order: view, tickets: presentTickets(tickets, true) };
}

export function ordersRoutes(app: FastifyInstance, ctx: Ctx): void {
  const secret = ctx.config.cursorSecret;

  async function scopedOrder(c: Client, orderId: string, userId: string) {
    const found = await visibleOrder(c, orderId, userId);
    if (!found.isBuyer) {
      const event = await c.query<{ team_id: string | null }>("SELECT team_id FROM events WHERE id = $1 AND org_id = $2", [found.order.event_id, found.order.org_id]);
      if (!event.rows[0] || !canCoverTeam(await loadTeamAccess(c, found.order.org_id, userId), event.rows[0].team_id)) throw notFound("Order");
    }
    return found;
  }

  app.post<{ Params: { eventId: string } }>("/api/events/:eventId/orders", async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { eventId } = req.params;
    let key: string;
    let lines: Line[];
    let promoCode: string | undefined;
    try {
      key = idempotencyKey(req.headers["idempotency-key"]);
      const body = parse(OrderBody, req.body);
      lines = aggregate(body.items.map((item) => ({
        ticket_type_id: item.ticket_type_id, quantity: item.quantity ?? item.seats!.length, seats: item.seats,
      })));
      promoCode = body.promo_code;
      if (promoCode && LIMITS.promoCodePattern.test(promoCode)) promoCode = promoCode.toUpperCase();
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "validation_error") throw error;
      const ev = noNul(eventId) ? await ctx.db.query("SELECT 1 FROM events WHERE id = $1 AND status = 'published'", [eventId]) : null;
      if (!ev?.rowCount) throw notFound("Event");
      throw error;
    }
    const hash = sha256(JSON.stringify({ event_id: eventId, items: lines, promo_code: promoCode }));
    const idem = [user.id, "order", key];
    const completed = await ctx.db.query<{ request_hash: string; status_code: number; response: unknown }>(
      `SELECT request_hash, status_code, response FROM idempotency_keys
       WHERE user_id = $1 AND scope = $2 AND key = $3 AND status_code IS NOT NULL AND response IS NOT NULL`,
      idem,
    );
    const previous = completed.rows[0];
    if (previous) {
      if (previous.request_hash !== hash) {
        throw new ApiError("idempotency_conflict", "Idempotency-Key was used with a different request");
      }
      return reply.status(previous.status_code).send(previous.response);
    }

    const ev = noNul(eventId) ? await ctx.db.query("SELECT 1 FROM events WHERE id = $1 AND status = 'published'", [eventId]) : null;
    if (!ev?.rowCount) throw notFound("Event");
    const types = await ctx.db.query<{ id: string; max_per_order: number }>(
      "SELECT id, max_per_order FROM ticket_types WHERE event_id = $1 AND id = ANY($2)",
      [eventId, lines.map((l) => l.ticket_type_id)],
    );
    if (types.rowCount !== lines.length) throw invalid("Unknown ticket type for this event");
    const max = new Map(types.rows.map((t) => [t.id, t.max_per_order]));
    if (lines.some((l) => l.quantity > max.get(l.ticket_type_id)!)) {
      throw new ApiError("max_per_order_exceeded", "Quantity exceeds the ticket type's max_per_order");
    }

    // The key row is inserted first in the same transaction: a concurrent request with the same key
    // waits on the unique index, and a failed request rolls its key back.
    const result = await tx(ctx.db, async (c) => {
      // Every order on a ticket type queues on its row lock until commit, so the commit's WAL flush
      // is paid once per order in line. Order creation moves no money (a hold, or a free ticket), so it
      // commits without waiting for the flush: a database crash can lose only the last ~200 ms of new
      // orders, never leave them half-written. Payments, refunds and transfers still commit durably.
      await c.query("SET LOCAL synchronous_commit = off");
      const ins = await c.query(
        "INSERT INTO idempotency_keys (user_id, scope, key, request_hash) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [...idem, hash],
      );
      if (!ins.rowCount) {
        const prev = await c.query<{ request_hash: string; status_code: number; response: unknown }>(
          "SELECT request_hash, status_code, response FROM idempotency_keys WHERE user_id = $1 AND scope = $2 AND key = $3",
          idem,
        );
        const row = prev.rows[0];
        if (!row || row.request_hash !== hash) throw new ApiError("idempotency_conflict", "Idempotency-Key was used with a different request");
        return { status: row.status_code, body: row.response };
      }
      const body = await createOrder(ctx, c, eventId, lines, user, promoCode);
      await c.query(
        "UPDATE idempotency_keys SET status_code = 201, response = $4 WHERE user_id = $1 AND scope = $2 AND key = $3",
        [...idem, JSON.stringify(body)],
      );
      return { status: 201, body };
    });
    return reply.status(result.status).send(result.body);
  });

  app.post<{ Params: OrderParams }>("/api/orders/:orderId/pay", async (req) => {
    const user = await requireUser(ctx, req);
    const { orderId } = req.params;
    if (!(await withTeamRead(ctx.db, (c) => scopedOrder(c, orderId, user.id))).isBuyer) throw forbidden();
    const card = cardResult(req.body);
    return tx(ctx.db, async (c) => {
      const locked = await lockOrder(c, orderId);
      if (!locked) throw notFound("Order");
      const { order, items, status } = locked;
      assertTransition(status, "paid");
      if (card === "declined") throw new ApiError("payment_declined", "Card was declined");
      const { rows: [paid] } = await c.query<OrderRow>(
        "UPDATE orders SET status = 'paid', card_last4 = $2, paid_at = now(), updated_at = now() WHERE id = $1 RETURNING *",
        [order.id, CARDS.success.slice(-4)],
      );
      const tickets = await issueTickets(c, order, items, user);
      await c.query(
        "INSERT INTO ledger_entries (id, org_id, order_id, type, amount_cents) VALUES ($1, $2, $3, 'payment', $4)",
        [newId("led"), order.org_id, order.id, order.total_cents],
      );
      const view = presentOrderView(paid!, items, await orderPromoCode(c, order));
      await emitWebhook(c, order.org_id, order.event_id, "order.paid", { order: view, tickets: presentTickets(tickets, false) });
      return { order: view, tickets: presentTickets(tickets, true) };
    });
  });

  app.post<{ Params: OrderParams }>("/api/orders/:orderId/cancel", async (req) => {
    const user = await requireUser(ctx, req);
    const { orderId } = req.params;
    if (!(await withTeamRead(ctx.db, (c) => scopedOrder(c, orderId, user.id))).isBuyer) throw forbidden();
    requireEmptyBody(req.body);
    return tx(ctx.db, async (c) => {
      const locked = await lockOrder(c, orderId);
      if (!locked) throw notFound("Order");
      const { order, items, status } = locked;
      assertTransition(status, "cancelled");
      const { rows: [cancelled] } = await c.query<OrderRow>(
        "UPDATE orders SET status = 'cancelled', updated_at = now() WHERE id = $1 RETURNING *",
        [order.id],
      );
      if (order.promo_code_id) await releasePromoRedemption(c, order.id);
      await releaseOrderSeats(c, order.id);
      await promoteWaitlist(ctx, c, items.map((i) => i.ticket_type_id));
      return { order: presentOrderView(cancelled!, items, await orderPromoCode(c, order)) };
    });
  });

  app.get<{ Params: OrderParams }>("/api/orders/:orderId", async (req) => {
    const user = await requireUser(ctx, req);
    return withTeamRead(ctx.db, async (c) => {
      const { order, items, isBuyer } = await scopedOrder(c, req.params.orderId, user.id);
      const tickets = await loadTickets(c, order.id);
      return {
        order: presentOrderView(order, items, await orderPromoCode(c, order)),
        tickets: isBuyer
          ? presentBuyerTickets(tickets, user.email)
          : tickets.map((ticket) => presentTicket(ticket, ticket.transfer_count > 0)),
      };
    });
  });

  async function orderPage(c: Client, query: unknown, where: string, value: string, scope: string, coveredTeamIds: string[] | null = null, buyerEmail?: string) {
    const page = parsePage(query, secret, scope);
    const r = await c.query<OrderRow & { promo_code: string | null; seq: number }>(
      `SELECT orders.*, promo_codes.code AS promo_code FROM orders JOIN events ON events.id = orders.event_id${where === "org_id" ? " AND events.org_id = orders.org_id" : ""}
       LEFT JOIN promo_codes ON promo_codes.id = orders.promo_code_id
       WHERE orders.${where} = $1 AND orders.seq > $2
       AND ($4::text[] IS NULL OR events.team_id IS NULL OR events.team_id = ANY($4::text[]))
       ORDER BY orders.seq LIMIT $3`,
      [value, page.after, page.limit + 1, coveredTeamIds],
    );
    const orderIds = r.rows.slice(0, page.limit).map((o) => o.id);
    const items = await loadItems(c, orderIds);
    const tickets = new Map<string, TicketRow[]>();
    if (buyerEmail !== undefined && orderIds.length) {
      const result = await c.query<TicketRow & { order_id: string }>(
        "SELECT * FROM tickets WHERE order_id = ANY($1) ORDER BY seq", [orderIds],
      );
      for (const ticket of result.rows) {
        const group = tickets.get(ticket.order_id) ?? [];
        group.push(ticket);
        tickets.set(ticket.order_id, group);
      }
    }
    return toPage(r.rows, page, secret, (o) => ({
      ...presentOrderView(o, items.get(o.id) ?? [], o.promo_code),
      ...(buyerEmail === undefined ? {} : { tickets: presentBuyerTickets(tickets.get(o.id) ?? [], buyerEmail) }),
    }), scope);
  }

  app.get("/api/me/orders", async (req) => {
    const user = await requireUser(ctx, req);
    return orderPage(ctx.db, req.query, "user_id", user.id, `me:${user.id}:orders`, null, user.email);
  });

  app.get<{ Params: { orgId: string } }>("/api/orgs/:orgId/orders", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    if (!noNul(orgId)) throw notFound("Organization");
    return withTeamRead(ctx.db, async (c) => {
      await requireMember(c, orgId, user.id);
      const access = await loadTeamAccess(c, orgId, user.id);
      return orderPage(c, req.query, "org_id", orgId, `orgs:${orgId}:orders`, access.coveredTeamIds);
    });
  });

  app.get("/api/me/tickets", async (req) => {
    const user = await requireUser(ctx, req);
    const scope = `me:${user.id}:tickets`;
    const page = parsePage(req.query, secret, scope);
    const r = await ctx.db.query<TicketRow & { seq: number }>(
      "SELECT * FROM tickets WHERE lower(holder_email) = lower($1) AND seq > $2 ORDER BY seq LIMIT $3",
      [user.email, page.after, page.limit + 1],
    );
    return toPage(r.rows, page, secret, (t) => presentTicket(t), scope);
  });
}
