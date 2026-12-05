import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DUMMY_HASH, hashPassword, requireUser, verifyPassword } from "../auth.js";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import type { Client } from "../db/pool.js";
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
const windowMs = LIMITS.loginFailureWindowSeconds * 1000;

// The window is measured against the application clock (Date.now()), matching the original
// semantics: a failure is "recent" while now - failed_at < windowMs (strict), so an attempt
// exactly windowMs later is allowed again. The rows live in Postgres, so the limit is durable
// and shared across processes; only the "current time" reference comes from the app.
function windowCutoff(now: number): string {
  return new Date(now - windowMs).toISOString();
}

// Count failures for this email inside the window. Prunes expired rows for this email first,
// opportunistically bounding the table without a separate sweeper.
async function recentFailureCount(c: Client, key: string, now: number): Promise<number> {
  const cutoff = windowCutoff(now);
  await c.query(
    "DELETE FROM login_failures WHERE email_lower = $1 AND failed_at <= $2::timestamptz",
    [key, cutoff],
  );
  const r = await c.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM login_failures WHERE email_lower = $1 AND failed_at > $2::timestamptz",
    [key, cutoff],
  );
  return r.rows[0]?.n ?? 0;
}

async function checkRateLimit(c: Client, key: string, now: number): Promise<void> {
  if ((await recentFailureCount(c, key, now)) >= LIMITS.loginFailureMax)
    throw new ApiError("rate_limited", "Too many failed logins; try again later");
}

async function issueToken(ctx: Ctx, userId: string): Promise<string> {
  const token = newToken();
  await ctx.db.query(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))",
    [sha256(token), userId, LIMITS.tokenTtlSeconds],
  );
  return token;
}

export function authRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post("/api/auth/register", async (req, reply) => {
    const body = parse(RegisterBody, req.body);
    const hash = await hashPassword(body.password);
    const r = await ctx.db.query<UserRow>(
      `INSERT INTO users (id, email, email_lower, name, password_hash) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email_lower) DO NOTHING RETURNING id, email, name, created_at`,
      [newId("usr"), body.email, body.email.toLowerCase(), body.name, hash],
    );
    const user = r.rows[0];
    if (!user) throw new ApiError("email_taken", "Email is already registered");
    const token = await issueToken(ctx, user.id);
    return reply.status(201).send({ user: presentUser(user), token });
  });

  app.post("/api/auth/login", async (req) => {
    const body = parse(LoginBody, req.body);
    const key = body.email.trim().toLowerCase();
    await checkRateLimit(ctx.db, key, Date.now());
    const r = await ctx.db.query<UserRow & { password_hash: string }>(
      "SELECT id, email, name, created_at, password_hash FROM users WHERE email_lower = $1",
      [key],
    );
    const row = r.rows[0];
    const ok = await verifyPassword(body.password, row?.password_hash ?? (await DUMMY_HASH));
    // Other login attempts can finish while this request awaits scrypt, so re-check.
    const now = Date.now();
    await checkRateLimit(ctx.db, key, now);
    if (!row || !ok) {
      await ctx.db.query("INSERT INTO login_failures (email_lower, failed_at) VALUES ($1, $2::timestamptz)", [key, new Date(now).toISOString()]);
      throw new ApiError("unauthenticated", "Invalid email or password");
    }
    const token = await issueToken(ctx, row.id);
    return { user: presentUser(row), token };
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
