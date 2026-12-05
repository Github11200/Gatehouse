import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { lockTicketTypes, remainingByType } from "../domain/inventory.js";
import { noNul } from "../domain/orders.js";
import { ApiError, notFound } from "../errors.js";
import { newId } from "../ids.js";
import { parse } from "../validate.js";

type Params = { eventId: string; ttId: string };
const path = "/api/events/:eventId/ticket-types/:ttId/waitlist";
const EmptyBody = z.strictObject({});

async function waitlistEvent(c: Client, { eventId, ttId }: Params, lock = false) {
  if (!noNul(eventId) || !noNul(ttId)) throw notFound("Ticket type");
  const { rows: [event] } = await c.query<{ starts_at: Date }>(
    `SELECT e.starts_at FROM events e JOIN ticket_types tt ON tt.event_id = e.id
      WHERE e.id = $1 AND tt.id = $2 AND e.status = 'published'${lock ? " FOR NO KEY UPDATE OF e" : ""}`,
    [eventId, ttId],
  );
  if (!event) throw notFound("Ticket type");
  if (lock) await lockTicketTypes(c, [ttId]);
  return event;
}

async function waitlistPosition(c: Client, ttId: string, userId: string) {
  const { rows: [entry] } = await c.query<{ position: number }>(
    `SELECT (SELECT count(*) FROM waitlist_entries w WHERE w.ticket_type_id = $1 AND w.seq <= mine.seq) AS position
       FROM waitlist_entries mine WHERE mine.ticket_type_id = $1 AND mine.user_id = $2`,
    [ttId, userId],
  );
  if (!entry) throw notFound("Waitlist entry");
  return entry;
}

export function waitlistRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post<{ Params: Params }>(path, async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { ttId } = req.params;
    const entry = await tx(ctx.db, async (c) => {
      const event = await waitlistEvent(c, req.params, true);
      parse(EmptyBody, req.body);
      if (event.starts_at.getTime() <= Date.now()) throw new ApiError("sales_closed");
      const inserted = await c.query(
        `INSERT INTO waitlist_entries (id, ticket_type_id, user_id) VALUES ($1, $2, $3)
         ON CONFLICT (ticket_type_id, user_id) DO NOTHING`,
        [newId("wlt"), ttId, user.id],
      );
      if (!inserted.rowCount) throw new ApiError("already_on_waitlist");
      const remaining = await remainingByType(c, [ttId]);
      if (remaining.get(ttId) !== 0) throw new ApiError("not_sold_out");
      return waitlistPosition(c, ttId, user.id);
    });
    return reply.status(201).send(entry);
  });

  app.delete<{ Params: Params }>(path, async (req, reply) => {
    const user = await requireUser(ctx, req);
    await tx(ctx.db, async (c) => {
      await waitlistEvent(c, req.params, true);
      const removed = await c.query("DELETE FROM waitlist_entries WHERE ticket_type_id = $1 AND user_id = $2", [req.params.ttId, user.id]);
      if (!removed.rowCount) throw notFound("Waitlist entry");
      parse(EmptyBody, req.body); // Invalid input rolls back the deletion.
    });
    return reply.status(204).send();
  });

  app.get<{ Params: Params }>(`${path}/me`, async (req) => {
    const user = await requireUser(ctx, req);
    await waitlistEvent(ctx.db, req.params);
    return waitlistPosition(ctx.db, req.params.ttId, user.id);
  });
}
