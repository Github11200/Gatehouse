import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DUMMY_HASH, hashPassword, requireUser, verifyPassword } from "../auth.js";
import { LIMITS } from "../config.js";
import type { Ctx } from "../context.js";
import { ApiError } from "../errors.js";
import { newId, newToken, sha256 } from "../ids.js";
import { presentUser, type UserRow } from "../present.js";
import { email, nonEmpty, parse } from "../validate.js";

const password = z.string().min(LIMITS.passwordMin).max(LIMITS.passwordMax);
const RegisterBody = z.object({ email: email(), password, name: nonEmpty(200) });
const LoginBody = z.object({ email: z.string().max(320), password: z.string().max(LIMITS.passwordMax) });

// Failed logins per email, kept in memory: { email_lower -> failure timestamps (ms) }.
const failures = new Map<string, number[]>();
const windowMs = LIMITS.loginFailureWindowSeconds * 1000;

const SWEEP_AT = 10_000;

// Bounded memory: once many emails are tracked, drop every expired entry.
function sweepFailures(now: number): void {
  if (failures.size < SWEEP_AT) return;
  for (const [key, list] of failures) {
    if (list.every((t) => now - t >= windowMs)) failures.delete(key);
  }
}

function recentFailures(key: string, now: number): number[] {
  const list = (failures.get(key) ?? []).filter((t) => now - t < windowMs);
  if (list.length) failures.set(key, list);
  else failures.delete(key);
  return list;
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
    const now = Date.now();
    if (recentFailures(key, now).length >= LIMITS.loginFailureMax)
      throw new ApiError("rate_limited", "Too many failed logins; try again later");
    const r = await ctx.db.query<UserRow & { password_hash: string }>(
      "SELECT id, email, name, created_at, password_hash FROM users WHERE email_lower = $1",
      [key],
    );
    const row = r.rows[0];
    const ok = await verifyPassword(body.password, row?.password_hash ?? (await DUMMY_HASH));
    if (!row || !ok) {
      sweepFailures(Date.now());
      failures.set(key, [...recentFailures(key, Date.now()), Date.now()]);
      throw new ApiError("unauthenticated", "Invalid email or password");
    }
    const token = await issueToken(ctx, row.id);
    return { user: presentUser(row), token };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const user = await requireUser(ctx, req);
    await ctx.db.query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1", [user.token_hash]);
    return reply.status(204).send();
  });

  app.get("/api/me", async (req) => {
    const user = await requireUser(ctx, req);
    return { user: presentUser(user) };
  });
}
