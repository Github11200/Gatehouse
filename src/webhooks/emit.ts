import type { WebhookEventType } from "../config.js";
import type { Client } from "../db/pool.js";
import { newId } from "../ids.js";

// Call inside the same transaction as the action that triggers the event.
// Writes one logical event plus one outbox row per subscribed webhook; the
// dispatcher delivers them later, so the API request is never slowed or failed.
export async function emitWebhook(c: Client, orgId: string, type: WebhookEventType, data: object): Promise<void> {
  const hooks = await c.query<{ id: string }>(
    "SELECT id FROM webhooks WHERE org_id = $1 AND deleted_at IS NULL AND $2 = ANY(events)",
    [orgId, type],
  );
  if (hooks.rowCount === 0) return;
  const id = newId("evt");
  const body = JSON.stringify({ id, type, created_at: new Date().toISOString(), data });
  await c.query("INSERT INTO webhook_events (id, org_id, type, body) VALUES ($1, $2, $3, $4)", [id, orgId, type, body]);
  await c.query(
    "INSERT INTO webhook_outbox (webhook_id, event_id) SELECT unnest($1::text[]), $2",
    [hooks.rows.map((h) => h.id), id],
  );
}
