import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMember, requireUser } from "../auth.js";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { parseCsvRecords, toCsv } from "../domain/csv.js";
import { lockTicketTypes, remainingByType } from "../domain/inventory.js";
import { waitlistCount } from "../domain/waitlist.js";
import { canCoverTeam, loadTeamAccess, lockTeamAccess, withTeamRead } from "../domain/teams.js";
import { ApiError, invalid, notFound } from "../errors.js";
import { newId, newTicketCode } from "../ids.js";
import { parsePage, toPage } from "../pagination.js";
import { presentTicket, type TicketRow } from "../present.js";
import { iso } from "../time.js";
import { email, parse, parseQuery } from "../validate.js";
import { readUpload } from "./covers.js";

const attendees = "/api/orgs/:orgId/events/:eventId/attendees";
const Search = z.object({ q: z.string().max(LIMITS.stringMax).refine((value) => !value.includes("\0")).optional() });
const decoder = new TextDecoder("utf-8", { fatal: true });
const emailField = email();
const exportBatchSize = 1000;

type EventParams = { orgId: string; eventId: string };
type ExportRow = Pick<TicketRow, "id" | "holder_email" | "holder_name" | "status" | "checked_in_at"> & {
  seq: number; ticket_type: string; seat: string | null;
};

async function requireEvent(c: Client, { orgId, eventId }: EventParams, userId: string): Promise<string> {
  if (orgId.includes("\0") || eventId.includes("\0")) throw notFound("Event");
  await requireMember(c, orgId, userId);
  const result = await c.query<{ team_id: string | null }>("SELECT team_id FROM events WHERE id = $1 AND org_id = $2", [eventId, orgId]);
  if (!result.rows[0] || !canCoverTeam(await loadTeamAccess(c, orgId, userId), result.rows[0].team_id)) throw notFound("Event");
  return eventId;
}

async function* exportCsv(ctx: Ctx, params: EventParams, userId: string, last: number): AsyncGenerator<string> {
  yield toCsv([["ticket_id", "email", "name", "ticket_type", "seat", "status", "checked_in_at"]]) + "\r\n";
  let after = 0;
  while (after < last) {
    const rows = await withTeamRead(ctx.db, async (c) => {
      await requireEvent(c, params, userId);
      const result = await c.query<ExportRow>(
         `SELECT t.seq, t.id, t.holder_email, t.holder_name, tt.name AS ticket_type, t.seat, t.status, t.checked_in_at
         FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id
         WHERE t.event_id = $1 AND t.seq > $2 AND t.seq <= $3 ORDER BY t.seq LIMIT $4`,
        [params.eventId, after, last, exportBatchSize],
      );
      return result.rows;
    });
    if (!rows.length) break;
    yield toCsv(rows.map((t) => [t.id, t.holder_email, t.holder_name, t.ticket_type, t.seat ?? "", t.status, iso(t.checked_in_at)])) + "\r\n";
    after = rows[rows.length - 1]!.seq;
  }
}

export function attendeesRoutes(app: FastifyInstance, ctx: Ctx): void {
  const secret = ctx.config.cursorSecret;

  app.get<{ Params: EventParams }>(attendees, async (req) => {
    const user = await requireUser(ctx, req);
    return withTeamRead(ctx.db, async (c) => {
      const eventId = await requireEvent(c, req.params, user.id);
      const scope = `orgs:${req.params.orgId}:events:${eventId}:attendees`;
      const page = parsePage(req.query, secret, scope);
      const { q = "" } = parseQuery(Search, req.query);
      const result = await c.query<TicketRow & { seq: number }>(
        `SELECT * FROM tickets WHERE event_id = $1 AND seq > $2
         AND ($4 = '' OR strpos(lower(holder_name), lower($4)) > 0 OR strpos(lower(holder_email), lower($4)) > 0)
         ORDER BY seq LIMIT $3`,
        [eventId, page.after, page.limit + 1, q],
      );
      return toPage(result.rows, page, secret, (ticket) => presentTicket(ticket, false), scope);
    });
  });

  app.post<{ Params: EventParams }>(`${attendees}/import`, async (req) => {
    const user = await requireUser(ctx, req);
    const eventId = await withTeamRead(ctx.db, (c) => requireEvent(c, req.params, user.id));
    const bytes = await readUpload(req, LIMITS.csvMaxBytes);
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      throw invalid("CSV must be UTF-8");
    }
    const [headerRecord, ...data] = parseCsvRecords(text);
    if (data.length > LIMITS.csvMaxRows) throw new ApiError("payload_too_large");
    const header = headerRecord?.cells;
    if (headerRecord?.error || header?.length !== 3 || header[0] !== "email" || header[1] !== "name" || header[2] !== "ticket_type") {
      throw invalid("Expected CSV header: email,name,ticket_type");
    }

    return tx(ctx.db, async (c) => {
      await lockTeamAccess(c, req.params.orgId);
      await requireEvent(c, req.params, user.id);
      const event = await c.query<{ status: string }>(
        "SELECT status FROM events WHERE id = $1 AND org_id = $2 FOR NO KEY UPDATE",
        [eventId, req.params.orgId],
      );
      if (!event.rows[0]) throw notFound("Event");
      if (event.rows[0].status === "cancelled") throw new ApiError("event_cancelled");
       const types = await c.query<{ id: string; name: string; seated: boolean }>(
         "SELECT DISTINCT ON (name) id, name, seated FROM ticket_types WHERE event_id = $1 ORDER BY name, seq",
        [eventId],
      );
       const typeIds = new Map(types.rows.map((type) => [type.name, type]));
      const needed = new Map<string, number>();
      const tickets: { email: string; name: string; typeId: string }[] = [];
      const errors: { row: number; reason: string }[] = [];
      for (const [i, record] of data.entries()) {
        if (record.error !== undefined) {
          errors.push({ row: i + 1, reason: record.error });
          continue;
        }
        const { cells } = record;
        const [address, name, type] = cells;
        const parsedEmail = emailField.safeParse(address);
         const ticketType = typeIds.get(type);
        let reason: string;
        if (cells.length !== 3) reason = "Expected 3 columns";
        else if (address.length > LIMITS.csvEmailMax) reason = "Email too long";
        else if (!parsedEmail.success) reason = "Invalid email";
        else if (name.length > LIMITS.csvNameMax) reason = "Name too long";
        else if (!name.trim() || name.includes("\0")) reason = "Invalid name";
         else if (!ticketType) reason = "Unknown ticket type";
         else if (ticketType.seated) reason = "Seated ticket type cannot be imported";
         else {
           tickets.push({ email: parsedEmail.data, name, typeId: ticketType.id });
           needed.set(ticketType.id, (needed.get(ticketType.id) ?? 0) + 1);
          continue;
        }
        errors.push({ row: i + 1, reason });
      }
      if (tickets.length) {
        const ids = [...needed.keys()];
        await lockTicketTypes(c, ids);
        const remaining = await remainingByType(c, ids);
        for (const [id, count] of needed) {
          if (count > (remaining.get(id) ?? 0) || await waitlistCount(c, id) > 0) throw new ApiError("sold_out");
        }
        await c.query(
          `INSERT INTO tickets (id, event_id, ticket_type_id, holder_email, holder_name, code, price_cents)
           SELECT id, $1, type_id, email, name, code, 0
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS t(id, type_id, email, name, code)`,
          [eventId, tickets.map(() => newId("tkt")), tickets.map((t) => t.typeId), tickets.map((t) => t.email),
            tickets.map((t) => t.name), tickets.map(() => newTicketCode())],
        );
      }
      return { imported: tickets.length, errors };
    });
  });

  app.get<{ Params: EventParams }>(`${attendees}.csv`, async (req, reply) => {
    const user = await requireUser(ctx, req);
    const last = await withTeamRead(ctx.db, async (c) => {
      const eventId = await requireEvent(c, req.params, user.id);
      const end = await c.query<{ seq: number | null }>("SELECT max(seq) AS seq FROM tickets WHERE event_id = $1", [eventId]);
      return end.rows[0]?.seq ?? 0;
    });
    return reply.type("text/csv; charset=utf-8").send(Readable.from(exportCsv(ctx, req.params, user.id, last)));
  });
}
