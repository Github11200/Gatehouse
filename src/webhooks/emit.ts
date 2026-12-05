import type { WebhookEventType } from "../config.js";
import type { Client } from "../db/pool.js";
import { newId } from "../ids.js";

// Call inside the same transaction as the action that triggers the event.
// Writes one logical event plus one outbox row per subscribed webhook; the
// dispatcher delivers them later, so the API request is never slowed or failed.
// The firing point is the SQL statement that records the logical event and recipients.
export async function emitWebhook(c: Client, orgId: string, eventId: string, type: WebhookEventType, data: object): Promise<void> {
  const id = newId("evt");
  const body = JSON.stringify({ id, type, created_at: new Date().toISOString(), data });
  await c.query(
    `WITH RECURSIVE ancestors AS (
       SELECT t.id, t.parent_team_id FROM events e
         JOIN teams t ON t.id = e.team_id AND t.org_id = e.org_id
        WHERE e.id = $3 AND e.org_id = $1
       UNION
       SELECT t.id, t.parent_team_id FROM teams t JOIN ancestors a ON t.id = a.parent_team_id
        WHERE t.org_id = $1
     ), eligible AS (
       SELECT h.id FROM webhooks h
        WHERE h.org_id = $1 AND h.deleted_at IS NULL AND $2 = ANY(h.events)
          AND (h.lead_user_id IS NULL OR EXISTS (
            SELECT 1 FROM team_memberships tm
              JOIN memberships m ON m.org_id = tm.org_id AND m.user_id = tm.user_id
              JOIN ancestors a ON a.id = tm.team_id
             WHERE tm.org_id = $1 AND tm.user_id = h.lead_user_id AND tm.role = 'lead'
          ))
     ), logical_event AS (
       INSERT INTO webhook_events (id, org_id, type, body)
       SELECT $4, $1, $2, $5 WHERE EXISTS (SELECT 1 FROM eligible)
       RETURNING id
     )
     INSERT INTO webhook_outbox (webhook_id, event_id)
     SELECT eligible.id, logical_event.id FROM eligible CROSS JOIN logical_event`,
    [orgId, type, eventId, id, body],
  );
}
