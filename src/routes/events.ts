import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMember, requireUser } from "../auth.js";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { lockTicketTypes, remainingByType, REMAINING_SQL } from "../domain/inventory.js";
import { promoteWaitlist } from "../domain/waitlist.js";
import { isValidZone, localToUtc } from "../domain/tz.js";
import { canCoverTeam, loadTeamAccess, lockTeamAccess, lockTeamOrg, withTeamRead } from "../domain/teams.js";
import { ApiError, forbidden, invalid, notFound } from "../errors.js";
import { newId } from "../ids.js";
import { parsePage, toPage } from "../pagination.js";
import { presentEvent, presentTicketType, type EventRow, type TicketTypeRow } from "../present.js";
import { int, nonEmpty, parse, str, utcTimestamp } from "../validate.js";

const localTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, "must be YYYY-MM-DDTHH:mm");
const noNul = (s: string) => !s.includes("\0");
const EventBody = z.object({
  title: nonEmpty().refine(noNul),
  description: str().refine(noNul).optional(),
  timezone: str().refine(isValidZone, "must be an IANA time zone"),
  starts_at_local: localTime,
  ends_at_local: localTime,
  tax_rate_bps: int(0, LIMITS.taxRateBpsMax).optional(),
  team_id: z.string().min(1).refine(noNul).nullable().optional(),
}).strict();
const timestamp = utcTimestamp().pipe(z.iso.datetime({ offset: true })).transform((s) => new Date(s));
const TicketBody = z.object({
  name: nonEmpty().refine(noNul),
  price_cents: int(0, LIMITS.priceMax),
  fee_cents: int(0, LIMITS.feeCentsMax).optional(),
  quantity: int(1, LIMITS.quantityMax).optional(),
  seats: z.array(z.string().regex(LIMITS.seatLabelPattern)).min(1).max(LIMITS.seatsMax).optional(),
  max_per_order: int(1, LIMITS.maxPerOrderMax).optional(),
  sales_start: timestamp.optional(),
  sales_end: timestamp.optional(),
}).strict().refine((body) => (body.quantity === undefined) !== (body.seats === undefined), "Provide quantity or seats, not both")
  .refine((body) => !body.seats || new Set(body.seats.map((s) => s.toLowerCase())).size === body.seats.length, "Seat labels must be unique");
const EventPatch = EventBody.partial();
const TicketPatch = z.object({
  name: nonEmpty().refine(noNul).optional(),
  price_cents: int(0, LIMITS.priceMax).optional(),
  fee_cents: int(0, LIMITS.feeCentsMax).optional(),
  quantity: int(1, LIMITS.quantityMax).optional(),
  seats: z.unknown().optional(),
  max_per_order: int(1, LIMITS.maxPerOrderMax).optional(),
  sales_start: timestamp.optional(),
  sales_end: timestamp.optional(),
}).strict();
const EmptyBody = z.strictObject({});

const orgEvents = "/api/orgs/:orgId/events";
const orgEvent = `${orgEvents}/:eventId`;
const publicEvents = "/api/events";
type OrgParams = { orgId: string };
type EventParams = OrgParams & { eventId: string };
type TicketParams = EventParams & { ttId: string };

function eventFields(data: z.infer<typeof EventBody>) {
  const start = localToUtc(data.starts_at_local, data.timezone);
  const end = localToUtc(data.ends_at_local, data.timezone);
  if (end <= start) throw invalid("ends_at must be after starts_at");
  return [data.title, data.description ?? "", data.timezone, data.starts_at_local, data.ends_at_local, start, end];
}

function salesWindow(start: Date | null, end: Date | null): void {
  if (start && end && end <= start) throw invalid("sales_end must be after sales_start");
}

function requireActive(event: EventRow): void {
  if (event.status === "cancelled") throw new ApiError("event_cancelled");
}

async function memberOf(c: Client, orgId: string, userId: string): Promise<void> {
  if (!noNul(orgId)) throw notFound("Organization");
  await requireMember(c, orgId, userId);
}

async function memberEvent(c: Client, { orgId, eventId }: EventParams, userId: string, lock = false): Promise<EventRow> {
  await memberOf(c, orgId, userId);
  const access = await loadTeamAccess(c, orgId, userId);
  if (!noNul(eventId)) throw notFound("Event");
  const r = await c.query<EventRow>(`SELECT * FROM events WHERE org_id = $1 AND id = $2${lock ? " FOR NO KEY UPDATE" : ""}`, [orgId, eventId]);
  if (!r.rows[0] || !canCoverTeam(access, r.rows[0].team_id)) throw notFound("Event");
  return r.rows[0];
}

async function checkTeam(c: Client, orgId: string, teamId: string | null): Promise<void> {
  if (teamId === null) return;
  const result = await c.query("SELECT 1 FROM teams WHERE org_id = $1 AND id = $2", [orgId, teamId]);
  if (!result.rowCount) throw notFound("Team");
}

async function ticketTypes(c: Client, eventId: string, ttId?: string): Promise<TicketTypeRow[]> {
  const r = await c.query<TicketTypeRow>(
    `SELECT tt.*, (${REMAINING_SQL})::int AS remaining FROM ticket_types tt
     WHERE tt.event_id = $1${ttId === undefined ? "" : " AND tt.id = $2"} ORDER BY tt.seq`,
    ttId === undefined ? [eventId] : [eventId, ttId],
  );
  return r.rows;
}

export function eventsRoutes(app: FastifyInstance, ctx: Ctx): void {
  const secret = ctx.config.cursorSecret;

  app.post<{ Params: OrgParams }>(orgEvents, async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    const event = await tx(ctx.db, async (c) => {
      await memberOf(c, orgId, user.id);
      await lockTeamOrg(c, orgId);
      const access = await loadTeamAccess(c, orgId, user.id);
      const body = parse(EventBody, req.body);
      const teamId = body.team_id ?? null;
      await checkTeam(c, orgId, teamId);
      if (!canCoverTeam(access, teamId)) throw forbidden();
      const fields = eventFields(body);
      const r = await c.query<EventRow>(
        `INSERT INTO events (id, org_id, title, description, timezone, starts_at_local, ends_at_local, starts_at, ends_at, team_id, tax_rate_bps)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [newId("evt"), orgId, ...fields, teamId, body.tax_rate_bps ?? 0],
      );
      return presentEvent(r.rows[0]!);
    });
    return reply.status(201).send({ event });
  });

  app.get<{ Params: OrgParams }>(orgEvents, async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId } = req.params;
    return withTeamRead(ctx.db, async (c) => {
      await memberOf(c, orgId, user.id);
      const access = await loadTeamAccess(c, orgId, user.id);
      const scope = `orgs:${orgId}:events`;
      const page = parsePage(req.query, secret, scope);
      const r = await c.query<EventRow & { seq: number }>(
        "SELECT * FROM events WHERE org_id = $1 AND seq > $2 AND ($4::text[] IS NULL OR team_id IS NULL OR team_id = ANY($4::text[])) ORDER BY seq LIMIT $3",
        [orgId, page.after, page.limit + 1, access.coveredTeamIds],
      );
      return toPage(r.rows, page, secret, presentEvent, scope);
    });
  });

  app.get<{ Params: EventParams }>(orgEvent, async (req) => {
    const user = await requireUser(ctx, req);
    return withTeamRead(ctx.db, async (c) => {
      const event = await memberEvent(c, req.params, user.id);
      const types = await ticketTypes(c, event.id);
      return { event: presentEvent(event), ticket_types: types.map(presentTicketType) };
    });
  });

  app.patch<{ Params: EventParams }>(orgEvent, async (req) => {
    const user = await requireUser(ctx, req);
    return tx(ctx.db, async (c) => {
      await memberOf(c, req.params.orgId, user.id);
      await lockTeamOrg(c, req.params.orgId);
      const event = await memberEvent(c, req.params, user.id, true);
      const patch = parse(EventPatch, req.body);
      if (patch.team_id !== undefined && patch.team_id !== event.team_id) {
        await checkTeam(c, req.params.orgId, patch.team_id);
        const access = await loadTeamAccess(c, req.params.orgId, user.id);
        if (access.role !== "owner" && (event.team_id === null || patch.team_id === null ||
          !access.leadTeamIds.includes(event.team_id) || !access.leadTeamIds.includes(patch.team_id))) throw forbidden();
      }
      const fields = eventFields({ ...event, ...patch });
      requireActive(event);
      if (Object.keys(patch).length === 0) return { event: presentEvent(event) };
      const r = await c.query<EventRow>(
        `UPDATE events SET title = $2, description = $3, timezone = $4, starts_at_local = $5, ends_at_local = $6,
         starts_at = $7, ends_at = $8, team_id = $9, tax_rate_bps = $10, updated_at = now() WHERE id = $1 RETURNING *`,
        [event.id, ...fields, patch.team_id === undefined ? event.team_id : patch.team_id,
         patch.tax_rate_bps === undefined ? event.tax_rate_bps : patch.tax_rate_bps],
      );
      return { event: presentEvent(r.rows[0]!) };
    });
  });

  app.post<{ Params: EventParams }>(`${orgEvent}/publish`, async (req) => {
    const user = await requireUser(ctx, req);
    return tx(ctx.db, async (c) => {
      if (!noNul(req.params.orgId)) throw notFound("Organization");
      await lockTeamAccess(c, req.params.orgId);
      const event = await memberEvent(c, req.params, user.id, true);
      parse(EmptyBody, req.body);
      requireActive(event);
      if (event.status === "published") return { event: presentEvent(event) };
      const types = await c.query("SELECT 1 FROM ticket_types WHERE event_id = $1 LIMIT 1", [event.id]);
      if (!types.rowCount) throw new ApiError("no_ticket_types");
      const r = await c.query<EventRow>("UPDATE events SET status = 'published', updated_at = now() WHERE id = $1 RETURNING *", [event.id]);
      return { event: presentEvent(r.rows[0]!) };
    });
  });

  app.post<{ Params: EventParams }>(`${orgEvent}/ticket-types`, async (req, reply) => {
    const user = await requireUser(ctx, req);
    const ticket_type = await tx(ctx.db, async (c) => {
      if (!noNul(req.params.orgId)) throw notFound("Organization");
      await lockTeamAccess(c, req.params.orgId);
      const event = await memberEvent(c, req.params, user.id, true);
      const body = parse(TicketBody, req.body);
      const start = body.sales_start ?? null;
      const end = body.sales_end ?? null;
      salesWindow(start, end);
      requireActive(event);
      const id = newId("tt");
      await c.query(
        `INSERT INTO ticket_types (id, event_id, name, price_cents, quantity, max_per_order, sales_start, sales_end, fee_cents, seated)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, event.id, body.name, body.price_cents, body.quantity ?? body.seats!.length, body.max_per_order ?? LIMITS.maxPerOrderDefault, start, end, body.fee_cents ?? 0, !!body.seats],
      );
      if (body.seats) await c.query(
        `INSERT INTO seats (id, ticket_type_id, label, label_lower)
         SELECT id, ticket_type_id, label, label_lower
           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS s(id, ticket_type_id, label, label_lower, n) ORDER BY n`,
        [body.seats.map(() => newId("seat")), body.seats.map(() => id), body.seats, body.seats.map((s) => s.toLowerCase())],
      );
      return presentTicketType((await ticketTypes(c, event.id, id))[0]!);
    });
    return reply.status(201).send({ ticket_type });
  });

  app.patch<{ Params: TicketParams }>(`${orgEvent}/ticket-types/:ttId`, async (req) => {
    const user = await requireUser(ctx, req);
    const { ttId } = req.params;
    return tx(ctx.db, async (c) => {
      if (!noNul(req.params.orgId)) throw notFound("Organization");
      await lockTeamAccess(c, req.params.orgId);
      const event = await memberEvent(c, req.params, user.id, true);
      if (!noNul(ttId)) throw notFound("Ticket type");
      const r = await c.query<Omit<TicketTypeRow, "remaining">>("SELECT * FROM ticket_types WHERE event_id = $1 AND id = $2", [event.id, ttId]);
      const type = r.rows[0];
      if (!type) throw notFound("Ticket type");
      const body = parse(TicketPatch, req.body);
      if (body.seats !== undefined || (type.seated && body.quantity !== undefined)) throw invalid("Seats and quantity cannot be changed for a seated ticket type");
      const start = body.sales_start ?? type.sales_start;
      const end = body.sales_end ?? type.sales_end;
      salesWindow(start, end);
      requireActive(event);
      const quantity = body.quantity ?? type.quantity;
      if (Object.keys(body).length !== 0) {
        await lockTicketTypes(c, [ttId]);
        if (quantity < type.quantity) {
          const remaining = (await remainingByType(c, [ttId])).get(ttId)!;
          if (quantity < type.quantity - remaining) throw new ApiError("quantity_below_sold");
        }
        await c.query(
          `UPDATE ticket_types SET name = $2, price_cents = $3, quantity = $4, max_per_order = $5,
           sales_start = $6, sales_end = $7, fee_cents = $8 WHERE id = $1`,
          [ttId, body.name ?? type.name, body.price_cents ?? type.price_cents, quantity, body.max_per_order ?? type.max_per_order, start, end, body.fee_cents ?? type.fee_cents],
        );
        if (quantity > type.quantity) await promoteWaitlist(ctx, c, [ttId]);
      }
      return { ticket_type: presentTicketType((await ticketTypes(c, event.id, ttId))[0]!) };
    });
  });

  app.get<{ Querystring: { org?: string } }>(publicEvents, async (req) => {
    const slug = req.query.org;
    const scope = `public-events:${typeof slug === "string" ? slug : ""}`;
    const page = parsePage(req.query, secret, scope);
    if (slug !== undefined && typeof slug !== "string") throw invalid("org must be a slug");
    if (slug !== undefined && !LIMITS.slugPattern.test(slug)) return toPage([], page, secret, presentEvent, scope);
    const r = await ctx.db.query<EventRow & { seq: number }>(
      `SELECT * FROM events WHERE status = 'published' AND seq > $1
       ${slug === undefined ? "" : "AND org_id = (SELECT id FROM orgs WHERE slug = $3)"} ORDER BY seq LIMIT $2`,
      slug === undefined ? [page.after, page.limit + 1] : [page.after, page.limit + 1, slug],
    );
    return toPage(r.rows, page, secret, presentEvent, scope);
  });

  app.get<{ Params: { eventId: string } }>(`${publicEvents}/:eventId`, async (req) => {
    const { eventId } = req.params;
    if (!noNul(eventId)) throw notFound("Event");
    const r = await ctx.db.query<EventRow>("SELECT * FROM events WHERE id = $1 AND status = 'published'", [eventId]);
    const event = r.rows[0];
    if (!event) throw notFound("Event");
    const types = await ticketTypes(ctx.db, event.id);
    return { event: presentEvent(event), ticket_types: types.map(presentTicketType) };
  });

  app.get<{ Params: { eventId: string; ttId: string } }>(`${publicEvents}/:eventId/ticket-types/:ttId/seats`, async (req) => {
    const { eventId, ttId } = req.params;
    if (!noNul(eventId) || !noNul(ttId)) throw notFound("Ticket type");
    const type = await ctx.db.query(
      `SELECT 1 FROM ticket_types tt JOIN events e ON e.id = tt.event_id
       WHERE e.id = $1 AND tt.id = $2 AND e.status = 'published' AND tt.seated`, [eventId, ttId],
    );
    if (!type.rowCount) throw notFound("Ticket type");
    const scope = `events:${eventId}:ticket-types:${ttId}:seats`;
    const page = parsePage(req.query, secret, scope);
    const seats = await ctx.db.query<{ seq: number; label: string; status: string }>(
      `SELECT s.seq, s.label, CASE
       WHEN (s.status = 'available' OR (s.status = 'held' AND o.status = 'pending' AND o.expires_at <= now()))
         AND EXISTS (SELECT 1 FROM waitlist_entries w WHERE w.ticket_type_id = s.ticket_type_id) THEN 'held'
       WHEN s.status = 'held' AND o.status = 'pending' AND o.expires_at <= now() THEN 'available'
       ELSE s.status END AS status FROM seats s LEFT JOIN orders o ON o.id = s.order_id
       WHERE s.ticket_type_id = $1 AND s.seq > $2 ORDER BY s.seq LIMIT $3`,
      [ttId, page.after, page.limit + 1],
    );
    return toPage(seats.rows, page, secret, (s) => ({ label: s.label, status: s.status }), scope);
  });
}
