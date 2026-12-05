import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DUMMY_HASH, hashPassword, requireUser, verifyPassword } from "../auth.js";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { tx, type Client } from "../db/pool.js";
import { ApiError } from "../errors.js";
import { newId, newToken, sha256 } from "../ids.js";
import { presentUser, type UserRow } from "../present.js";
import { email, nonEmpty, parse, requireEmptyBody } from "../validate.js";

const password = z.string().min(LIMITS.passwordMin).max(LIMITS.passwordMax);
const noNul = (s: string) => !s.includes("\0");
const RegisterBody = z.object({ email: email(), password, name: nonEmpty(200).refine(noNul) });
const LoginBody = z.object({ email: z.string().max(320).refine(noNul), password: z.string().max(LIMITS.passwordMax) });

// Login-failure throttling is backed by Postgres (table login_failures) so the limit is
// durable and shared across app processes. Each failed login inserts one row; a count of
// recent rows within loginFailureWindowSeconds >= loginFailureMax means the next attempt
// (the 11th failure by default) and every attempt until the window passes returns 429.
// Use the database clock for every decision so app processes agree on the window.
// A failure is recent while now - failed_at < the configured window (strict).
async function checkRateLimit(c: Client, key: string): Promise<Date> {
  // clock_timestamp(), unlike now(), is evaluated after any transaction lock wait.
  const { rows: [decision] } = await c.query<{ current_time: Date; n: number }>(
    `WITH clock AS (SELECT clock_timestamp() AS current_time)
     SELECT clock.current_time,
            (SELECT count(*)::int FROM login_failures
              WHERE email_lower = $1
                AND failed_at > clock.current_time - make_interval(secs => $2)) AS n
       FROM clock`,
    [key, LIMITS.loginFailureWindowSeconds],
  );
  if (!decision) throw new Error("Database clock unavailable");
  await c.query(
    "DELETE FROM login_failures WHERE email_lower = $1 AND failed_at <= $2::timestamptz",
    [key, new Date(decision.current_time.getTime() - LIMITS.loginFailureWindowSeconds * 1000).toISOString()],
  );
  if (decision.n >= LIMITS.loginFailureMax)
    throw new ApiError("rate_limited", "Too many failed logins; try again later");
  return decision.current_time;
}

async function issueToken(c: Client, userId: string): Promise<string> {
  const token = newToken();
  await c.query(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))",
    [sha256(token), userId, LIMITS.tokenTtlSeconds],
  );
  return token;
}

export function authRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post("/api/auth/register", async (req, reply) => {
    const body = parse(RegisterBody, req.body);
    const abort = new AbortController();
    const onClose = () => abort.abort();
    reply.raw.once("close", onClose);
    if (reply.raw.destroyed) abort.abort();
    try {
      const hash = await hashPassword(body.password, abort.signal);
      if (abort.signal.aborted) throw abort.signal.reason;
      const r = await ctx.db.query<UserRow>(
        `INSERT INTO users (id, email, email_lower, name, password_hash) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email_lower) DO NOTHING RETURNING id, email, name, created_at`,
        [newId("usr"), body.email, body.email.toLowerCase(), body.name, hash],
      );
      const user = r.rows[0];
      if (!user) throw new ApiError("email_taken", "Email is already registered");
      const token = await issueToken(ctx.db, user.id);
      return reply.status(201).send({ user: presentUser(user), token });
    } finally {
      reply.raw.off("close", onClose);
    }
  });

  app.post("/api/auth/login", async (req, reply) => {
    const body = parse(LoginBody, req.body);
    const key = body.email.trim().toLowerCase();
    const abort = new AbortController();
    const onClose = () => abort.abort();
    reply.raw.once("close", onClose);
    if (reply.raw.destroyed) abort.abort();
    try {
      if (abort.signal.aborted) throw abort.signal.reason;
      await checkRateLimit(ctx.db, key);
      if (abort.signal.aborted) throw abort.signal.reason;
      const r = await ctx.db.query<UserRow & { password_hash: string }>(
        "SELECT id, email, name, created_at, password_hash FROM users WHERE email_lower = $1",
        [key],
      );
      const row = r.rows[0];
      const ok = await verifyPassword(body.password, row?.password_hash ?? (await DUMMY_HASH), abort.signal);
      if (abort.signal.aborted) throw abort.signal.reason;
      // This transaction serializes final decisions for the normalized email across all app processes.
      const result = await tx(ctx.db, async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [key]);
        if (abort.signal.aborted) throw abort.signal.reason;
        const now = await checkRateLimit(c, key);
        if (abort.signal.aborted) throw abort.signal.reason;
        if (!row || !ok) {
          await c.query("INSERT INTO login_failures (email_lower, failed_at) VALUES ($1, $2::timestamptz)", [key, now.toISOString()]);
          return { failed: true as const };
        }
        const token = await issueToken(c, row.id);
        return { failed: false as const, user: presentUser(row), token };
      });
      if (result.failed) throw new ApiError("unauthenticated", "Invalid email or password");
      return { user: result.user, token: result.token };
    } finally {
      reply.raw.off("close", onClose);
    }
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const user = await requireUser(ctx, req);
    requireEmptyBody(req.body);
    await ctx.db.query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1", [user.token_hash]);
    return reply.status(204).send();
  });

  app.get("/api/me", async (req) => {
    const user = await requireUser(ctx, req);
    return { user: presentUser(user) };
  });
}
