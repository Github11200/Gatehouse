import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireMember, requireUser } from "../auth.js";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { tx } from "../db/pool.js";
import { sniffImage, imageDimensions } from "../domain/image.js";
import { canCoverTeam, loadTeamAccess, lockTeamAccess, withTeamRead } from "../domain/teams.js";
import { ApiError, invalid, notFound } from "../errors.js";
import { presentEvent, type EventRow } from "../present.js";

type EventParams = { orgId: string; eventId: string };

export async function readUpload(req: FastifyRequest, maxBytes: number): Promise<Buffer> {
  let data: Buffer | undefined;
  try {
    for await (const part of req.parts({ limits: { fileSize: maxBytes + 1 } })) {
      if (part.type !== "file") continue;
      const buffer = await part.toBuffer();
      if (part.file.truncated || buffer.length > maxBytes) throw new ApiError("payload_too_large");
      if (part.fieldname !== "file") throw invalid("Expected a file field named file");
      data = buffer;
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if ((err as { statusCode?: number }).statusCode === 413) throw new ApiError("payload_too_large");
    throw invalid("Invalid multipart upload");
  }
  if (!data) throw invalid("Missing file field");
  return data;
}

export function coversRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.put<{ Params: EventParams }>("/api/orgs/:orgId/events/:eventId/cover", async (req) => {
    const user = await requireUser(ctx, req);
    const { orgId, eventId } = req.params;
    if (orgId.includes("\0") || eventId.includes("\0")) throw notFound("Event");
    await withTeamRead(ctx.db, async (c) => {
      await requireMember(c, orgId, user.id);
      const access = await loadTeamAccess(c, orgId, user.id);
      const target = await c.query<EventRow>("SELECT * FROM events WHERE org_id = $1 AND id = $2", [orgId, eventId]);
      if (!target.rows[0] || !canCoverTeam(access, target.rows[0].team_id)) throw notFound("Event");
    });
    const data = await readUpload(req, LIMITS.coverMaxBytes);
    const mime = sniffImage(data);
    if (!mime) throw new ApiError("unsupported_media_type");
    const dims = imageDimensions(data);
    if (dims && (dims.width > LIMITS.imageMaxDimension || dims.height > LIMITS.imageMaxDimension)) {
      throw invalid("Image dimensions exceed the maximum allowed");
    }

    return tx(ctx.db, async (c) => {
      await lockTeamAccess(c, orgId);
      const currentAccess = await loadTeamAccess(c, orgId, user.id);
      const result = await c.query<EventRow>(
        "SELECT * FROM events WHERE id = $1 AND org_id = $2 FOR NO KEY UPDATE",
        [eventId, orgId],
      );
      const event = result.rows[0];
      if (!event || !canCoverTeam(currentAccess, event.team_id)) throw notFound("Event");
      if (event.status === "cancelled") throw new ApiError("event_cancelled");
      await c.query(
        `INSERT INTO event_covers (event_id, mime, data) VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data, updated_at = now()`,
        [event.id, mime, data],
      );
      const updated = await c.query<EventRow>(
        "UPDATE events SET has_cover = true, updated_at = now() WHERE id = $1 RETURNING *",
        [event.id],
      );
      return { cover_url: presentEvent(updated.rows[0]!).cover_url };
    });
  });

  app.get<{ Params: { eventId: string } }>("/api/events/:eventId/cover", async (req, reply) => {
    const { eventId } = req.params;
    if (eventId.includes("\0")) throw notFound("Cover");
    const result = await ctx.db.query<{ mime: string; data: Buffer }>(
      `SELECT c.mime, c.data FROM event_covers c JOIN events e ON c.event_id = e.id
       WHERE e.id = $1 AND e.status = 'published'`,
      [eventId],
    );
    const cover = result.rows[0];
    if (!cover) throw notFound("Cover");
    return reply.type(cover.mime).send(cover.data);
  });
}
