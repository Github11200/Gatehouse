import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMember, requireUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { tx } from "../db/pool.js";
import { canCoverTeam, loadTeamAccess, lockTeamAccess } from "../domain/teams.js";
import { ApiError, notFound } from "../errors.js";
import { presentTicket, type TicketRow } from "../present.js";
import { nonEmpty, parse } from "../validate.js";
import { emitWebhook } from "../webhooks/emit.js";

const CheckInBody = z.strictObject({ code: nonEmpty().refine((code) => !code.includes("\0")) });

type EventParams = { orgId: string; eventId: string };

export function checkinRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post<{ Params: EventParams }>("/api/orgs/:orgId/events/:eventId/check-in", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId, eventId } = req.params;
    if (orgId.includes("\0") || eventId.includes("\0")) throw notFound("Event");
    return tx(ctx.db, async (c) => {
      await lockTeamAccess(c, orgId);
      await requireMember(c, orgId, user.id);
      const event = await c.query<{ team_id: string | null }>("SELECT team_id FROM events WHERE org_id = $1 AND id = $2", [orgId, eventId]);
      if (!event.rows[0] || !canCoverTeam(await loadTeamAccess(c, orgId, user.id), event.rows[0].team_id)) throw notFound("Event");
      const { code } = parse(CheckInBody, req.body);
      const r = await c.query<TicketRow>(
        `UPDATE tickets SET status = 'checked_in', checked_in_at = now()
         WHERE code = $1 AND event_id = $2 AND status = 'valid' RETURNING *`,
        [code, eventId],
      );
      const ticket = r.rows[0];
      if (!ticket) {
        const existing = await c.query<Pick<TicketRow, "status">>(
          "SELECT status FROM tickets WHERE code = $1 AND event_id = $2",
          [code, eventId],
        );
        const status = existing.rows[0]?.status;
        if (status === "void") throw new ApiError("ticket_void");
        if (status === "checked_in") throw new ApiError("already_checked_in");
        throw notFound("Ticket");
      }
      await emitWebhook(c, orgId, eventId, "ticket.checked_in", { ticket: presentTicket(ticket, false) });
      return { ticket: presentTicket(ticket) };
    });
  });
}
