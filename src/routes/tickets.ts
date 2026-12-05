import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { tx } from "../db/pool.js";
import { noNul } from "../domain/orders.js";
import { ApiError, invalid, notFound } from "../errors.js";
import { newTicketCode } from "../ids.js";
import { presentTicket, type TicketRow } from "../present.js";
import { email, parse } from "../validate.js";
import { emitWebhook } from "../webhooks/emit.js";

const TransferBody = z.strictObject({ to_email: email() });
type Params = { ticketId: string };

export function ticketsRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get<{ Params: Params }>("/api/tickets/:ticketId", async (req) => {
    const user = await requireUser(ctx, req);
    if (!noNul(req.params.ticketId)) throw notFound("Ticket");
    const { rows: [ticket] } = await ctx.db.query<TicketRow>(
      "SELECT * FROM tickets WHERE id = $1 AND lower(holder_email) = lower($2)",
      [req.params.ticketId, user.email],
    );
    if (!ticket) throw notFound("Ticket");
    return { ticket: presentTicket(ticket) };
  });

  app.post<{ Params: Params }>("/api/tickets/:ticketId/transfer", async (req) => {
    const user = await requireUser(ctx, req);
    const { ticketId } = req.params;
    if (!noNul(ticketId)) throw notFound("Ticket");
    return tx(ctx.db, async (c) => {
      // Find the event without taking a ticket lock. Cancellation locks event -> types
      // -> tickets; taking those locks in reverse would deadlock with cancellation.
      const { rows: [target] } = await c.query<{ event_id: string }>(
        "SELECT event_id FROM tickets WHERE id = $1 AND lower(holder_email) = lower($2)",
        [ticketId, user.email],
      );
      if (!target) throw notFound("Ticket");
      const { rows: [event] } = await c.query<{ org_id: string; status: string; started: boolean }>(
        `SELECT org_id, status, starts_at <= clock_timestamp() AS started
            FROM events WHERE id = $1 FOR SHARE`,
        [target.event_id],
      );
      if (!event) throw notFound("Ticket");
      const { rows: [ticket] } = await c.query<TicketRow>(
        "SELECT * FROM tickets WHERE id = $1 FOR UPDATE", [ticketId],
      );
      // Recheck under the row lock: a simultaneous transfer may have changed holder.
      if (!ticket || ticket.holder_email.toLowerCase() !== user.email.toLowerCase()) throw notFound("Ticket");
      const { to_email } = parse(TransferBody, req.body);
      if (to_email.toLowerCase() === ticket.holder_email.toLowerCase()) throw invalid("Recipient must differ from current holder");
      if (event.status !== "published" || event.started) throw new ApiError("transfer_closed");
      if (ticket.status === "void") throw new ApiError("ticket_void");
      if (ticket.status === "checked_in") throw new ApiError("ticket_checked_in");
      if (ticket.transfer_count >= LIMITS.transferMax) throw new ApiError("transfer_limit_reached");
      const { rows: [recipient] } = await c.query<{ name: string }>(
        "SELECT name FROM users WHERE email_lower = $1", [to_email.toLowerCase()],
      );
      const { rows: [updated] } = await c.query<TicketRow>(
        `UPDATE tickets SET holder_email = $2, holder_name = $3, code = $4, transfer_count = transfer_count + 1
           WHERE id = $1 RETURNING *`,
        [ticketId, to_email, recipient?.name ?? "", newTicketCode()],
      );
      await emitWebhook(c, event.org_id, ticket.event_id, "ticket.transferred", {
        ticket: presentTicket(updated!, false), from_email: ticket.holder_email, to_email,
      });
      // The caller is now the previous holder, so never return the newly issued code.
      return { ticket: presentTicket(updated!, false) };
    });
  });
}
