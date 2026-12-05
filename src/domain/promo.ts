import type { Client } from "../db/pool.js";
import { LIMITS } from "../config.js";
import { ApiError } from "../errors.js";
import { newId } from "../ids.js";
import { discountFor } from "./pricing.js";

export interface PromoCodeRow {
  id: string;
  seq: number;
  event_id: string;
  code: string;
  discount_type: "percent" | "amount";
  discount_value: number;
  max_redemptions: number | null;
  ticket_type_ids: string[];
  starts_at: Date | null;
  ends_at: Date | null;
  active: boolean;
  created_at: Date;
}

// Lock orders before releasing their redemptions so an in-progress payment can
// settle first. Apply the release only to orders selected under that lock.
// With userId, only that user's redemptions are released: enough for the once-per-user check, and
// independent of how many others redeemed the code. Without it, every stale redemption is released.
export async function releaseExpiredPromoRedemptions(c: Client, promoId: string, userId?: string): Promise<void> {
  await c.query(
    `WITH qualifying AS MATERIALIZED (
       SELECT o.id
       FROM promo_redemptions r
       JOIN orders o ON o.id = r.order_id
       WHERE r.promo_code_id = $1${userId ? " AND r.user_id = $2" : ""}
         AND NOT r.released
         AND (o.status = 'expired'
           OR o.status = 'cancelled'
            OR (o.status = 'pending' AND o.expires_at <= statement_timestamp()))
       ORDER BY o.id
       FOR NO KEY UPDATE OF o
     )
     UPDATE promo_redemptions r SET released = true
     FROM qualifying q
     WHERE r.order_id = q.id AND NOT r.released`,
    userId ? [promoId, userId] : [promoId],
  );
}

export async function promoRedemptions(c: Client, promoId: string): Promise<number> {
  const { rows: [row] } = await c.query<{ count: number }>(
    "SELECT count(*) AS count FROM promo_redemptions WHERE promo_code_id = $1 AND NOT released",
    [promoId],
  );
  return row!.count;
}

// Call in the order-creation transaction after locking ticket types.
// Keep invalid-input checks separate from redemption conflicts for error precedence.
export async function lockAndValidatePromo(
  c: Client, eventId: string, code: string, ticketTypeIds: string[],
): Promise<PromoCodeRow> {
  const invalid = () => new ApiError("invalid_promo_code", "Invalid promo code");
  if (!LIMITS.promoCodePattern.test(code)) throw invalid();
  const { rows: [promo] } = await c.query<PromoCodeRow>(
    "SELECT * FROM promo_codes WHERE event_id = $1 AND code = $2 FOR UPDATE",
    [eventId, code.toUpperCase()],
  );
  if (!promo) throw invalid();
  const { rows: [clock] } = await c.query<{ now: Date }>("SELECT clock_timestamp() AS now");
  const now = clock!.now;
  if (!promo.active || (promo.starts_at && now < promo.starts_at) ||
      (promo.ends_at && now >= promo.ends_at) ||
      (promo.ticket_type_ids.length > 0 && !ticketTypeIds.some((id) => promo.ticket_type_ids.includes(id)))) {
    throw invalid();
  }
  return promo;
}

// Call with the promo row still locked, after every 400 check for the order.
// Concurrent redemptions queue on that lock, so these counts are checked fresh.
export async function checkPromoRedemptions(c: Client, promo: PromoCodeRow, userId: string): Promise<void> {
  // A capped code counts every live redemption, at most max_redemptions rows; an uncapped one only checks this user.
  await releaseExpiredPromoRedemptions(c, promo.id, promo.max_redemptions === null ? userId : undefined);
  const { rows: [used] } = await c.query(
    "SELECT 1 FROM promo_redemptions WHERE promo_code_id = $1 AND user_id = $2 AND NOT released",
    [promo.id, userId],
  );
  if (used) throw new ApiError("promo_code_already_used", "Promo code already used");
  if (promo.max_redemptions !== null && await promoRedemptions(c, promo.id) >= promo.max_redemptions) {
    throw new ApiError("promo_code_exhausted", "Promo code exhausted");
  }
}

export function promoDiscount(promo: PromoCodeRow, ticketTypeId: string, priceCents: number): number {
  if (promo.ticket_type_ids.length && !promo.ticket_type_ids.includes(ticketTypeId)) return 0;
  return discountFor(priceCents, promo.discount_type, promo.discount_value);
}

// Order must already exist in the same transaction; replay must not call this.
export async function insertPromoRedemption(c: Client, promoId: string, userId: string, orderId: string): Promise<void> {
  await c.query(
    "INSERT INTO promo_redemptions (id, promo_code_id, user_id, order_id) VALUES ($1, $2, $3, $4)",
    [newId("prm"), promoId, userId, orderId],
  );
}

// Call only for an order transitioning from pending to cancelled/expired, in that transaction.
// Never release paid/refunded orders; repeated calls are harmless.
export async function releasePromoRedemption(c: Client, orderId: string): Promise<void> {
  await c.query(
    "UPDATE promo_redemptions SET released = true WHERE order_id = $1 AND NOT released",
    [orderId],
  );
}
