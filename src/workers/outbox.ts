import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { tx } from "../db/pool.js";
import { parseWebhookUrl, resolveSafe } from "../domain/ssrf.js";
import { newId } from "../ids.js";
import type { Stop } from "./index.js";

const POLL_MS = 250;
const MAX_IN_FLIGHT = 20;
const LEASE_SECONDS = 60;

type Job = {
  webhook_id: string;
  event_id: string;
  attempts: number;
  lease: string;
  url: string;
  secret: string;
  body: string;
};

async function claim(ctx: Ctx, limit: number): Promise<Job[]> {
  return tx(ctx.db, async (c) => {
    const result = await c.query<Job>(
      `WITH due AS (
         SELECT o.webhook_id, o.event_id, w.url, w.secret, e.body
           FROM webhook_outbox o
           JOIN webhooks w ON w.id = o.webhook_id AND w.deleted_at IS NULL
           JOIN webhook_events e ON e.id = o.event_id AND e.org_id = w.org_id
          WHERE NOT o.done AND o.next_attempt_at <= now()
          ORDER BY o.next_attempt_at LIMIT $1 FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE webhook_outbox o SET next_attempt_at = now() + make_interval(secs => $2)
         FROM due WHERE o.webhook_id = due.webhook_id AND o.event_id = due.event_id
       RETURNING o.webhook_id, o.event_id, o.attempts, o.next_attempt_at::text AS lease,
                 due.url, due.secret, due.body`,
       [limit, LEASE_SECONDS],
    );
    return result.rows;
  });
}

async function send(ctx: Ctx, job: Job, signal: AbortSignal): Promise<number | null | undefined> {
  const url = parseWebhookUrl(job.url);
  const resolved = await resolveSafe(url.hostname, ctx.config.webhookAllowedHosts);
  signal.throwIfAborted();
  const active = await ctx.db.query(
    `SELECT 1 FROM webhook_outbox o JOIN webhooks w ON w.id = o.webhook_id
      WHERE o.webhook_id = $1 AND o.event_id = $2 AND NOT o.done AND w.deleted_at IS NULL
        AND o.next_attempt_at = $3::timestamptz AND o.next_attempt_at > now()`,
    [job.webhook_id, job.event_id, job.lease],
  );
  if (!active.rowCount) return undefined;
  signal.throwIfAborted();

  const body = Buffer.from(job.body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", job.secret).update(`${timestamp}.`).update(body).digest("hex");
  const options: RequestOptions = {
    method: "POST",
    agent: false,
    signal,
    family: resolved.family,
    lookup: (_hostname, opts, callback) => {
      if (opts.all) callback(null, [resolved]);
      else callback(null, resolved.address, resolved.family);
    },
    headers: {
      Host: url.host,
      "Content-Type": "application/json",
      "Content-Length": body.length,
      "X-Gatehouse-Timestamp": timestamp,
      "X-Gatehouse-Signature": `sha256=${signature}`,
    },
  };
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  // Re-verify the webhook is still not deleted as close as possible to the send,
  // closing the gap between the active check and the outbound POST.
  signal.throwIfAborted();
  const stillActive = await ctx.db.query(
    "SELECT 1 FROM webhooks WHERE id = $1 AND deleted_at IS NULL",
    [job.webhook_id],
  );
  if (!stillActive.rowCount) return undefined;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = request(url, options, (res) => {
      resolve(res.statusCode ?? null);
      res.destroy();
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function deliver(ctx: Ctx, job: Job): Promise<void> {
  const status = await new Promise<number | null | undefined>((resolve) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, LIMITS.webhookTimeoutMs);
    void send(ctx, job, controller.signal).then(resolve, () => resolve(null)).finally(() => clearTimeout(timer));
  });
  if (status === undefined) return;
  const attempt = job.attempts + 1;
  const done = (status !== null && status >= 200 && status < 300) || attempt >= LIMITS.webhookMaxAttempts;
  const delay = done ? 0 : ctx.config.webhookRetryBaseSeconds * 2 ** (attempt - 1);

  await tx(ctx.db, async (c) => {
    const updated = await c.query(
      `UPDATE webhook_outbox SET attempts = $3, done = done OR $4,
         next_attempt_at = now() + make_interval(secs => $5)
       WHERE webhook_id = $1 AND event_id = $2 AND next_attempt_at = $6::timestamptz`,
      [job.webhook_id, job.event_id, attempt, done, delay, job.lease],
    );
    if (!updated.rowCount) return;
    await c.query(
      "INSERT INTO webhook_deliveries (id, webhook_id, event_id, attempt, status_code) VALUES ($1, $2, $3, $4, $5)",
      [newId("whd"), job.webhook_id, job.event_id, attempt, status],
    );
  });
}

export function startOutbox(ctx: Ctx): Stop {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deliveries = new Set<Promise<void>>();
  let polling: Promise<void>;

  async function poll(): Promise<void> {
    try {
      const capacity = MAX_IN_FLIGHT - deliveries.size;
      if (capacity === 0) return;
      for (const job of await claim(ctx, capacity)) {
        const delivery = deliver(ctx, job)
          .catch(() => { console.error("Webhook attempt could not be persisted"); })
          .finally(() => { deliveries.delete(delivery); });
        deliveries.add(delivery);
      }
    } catch {
      console.error("Webhook outbox claim failed");
    } finally {
      if (!stopped) timer = setTimeout(() => { polling = poll(); }, POLL_MS);
    }
  }

  polling = poll();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await polling;
    await Promise.all(deliveries);
  };
}
