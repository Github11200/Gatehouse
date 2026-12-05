import type { Ctx } from "../context.js";
import { tx } from "../db/pool.js";
import { assertTransition, lockOrder } from "../domain/orders.js";
import { releasePromoRedemption } from "../domain/promo.js";
import { releaseOrderSeats } from "../domain/seats.js";
import { promoteWaitlist } from "../domain/waitlist.js";
import type { Stop } from "./index.js";

const BATCH = 100;

async function expireOne(ctx: Ctx, orderId: string): Promise<void> {
  await tx(ctx.db, async (c) => {
    const locked = await lockOrder(c, orderId);
    if (!locked || locked.order.status !== "pending" || locked.status !== "expired") return;
    assertTransition(locked.order.status, "expired");
    await c.query("UPDATE orders SET status = 'expired', updated_at = now() WHERE id = $1", [orderId]);
    if (locked.order.promo_code_id) await releasePromoRedemption(c, orderId);
    await releaseOrderSeats(c, orderId);
    await promoteWaitlist(ctx, c, locked.items.map((i) => i.ticket_type_id));
  });
}

async function sweep(ctx: Ctx, stopped: () => boolean): Promise<void> {
  const due = await ctx.db.query<{ id: string }>(
    "SELECT id FROM orders WHERE status = 'pending' AND expires_at <= now() ORDER BY expires_at LIMIT $1",
    [BATCH],
  );
  for (const { id } of due.rows) {
    if (stopped()) return;
    await expireOne(ctx, id).catch((err) => console.error(`expiry: order ${id} failed: ${(err as Error).message}`));
  }
}

// Marks lapsed pending orders expired and hands their units to the waitlist.
export function startExpiry(ctx: Ctx): Stop {
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout;
  const tick = () => {
    running = sweep(ctx, () => stopped)
      .catch((err) => console.error(`expiry sweep failed: ${(err as Error).message}`))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, ctx.config.sweepIntervalMs);
      });
  };
  timer = setTimeout(tick, ctx.config.sweepIntervalMs);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
