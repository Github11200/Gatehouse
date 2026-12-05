import type { Ctx } from "../context.js";
import type { Client } from "../db/pool.js";

// Called inside the transaction that released inventory (cancel, expiry, refund),
// with those ticket types already locked. Promotes one waitlisted user per free unit.
// Owned by the waitlist workstream; a no-op until then.
export async function promoteWaitlist(_ctx: Ctx, _c: Client, _ticketTypeIds: string[]): Promise<void> {}

// Number of people waiting; public buyers can't take released units while this is > 0.
export async function waitlistCount(c: Client, ticketTypeId: string): Promise<number> {
  const r = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM waitlist_entries WHERE ticket_type_id = $1", [ticketTypeId]);
  return r.rows[0]?.n ?? 0;
}
