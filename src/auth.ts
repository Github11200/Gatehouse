import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyRequest } from "fastify";
import type { Role } from "./config.js";
import type { Ctx } from "./context.js";
import type { Client } from "./db/pool.js";
import { ApiError, forbidden, notFound } from "./errors.js";
import { sha256 } from "./ids.js";
import type { UserRow } from "./present.js";

const scryptRaw = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

// Cap concurrent scrypt work so unauthenticated register/login floods cannot pin the CPU.
// scrypt runs on libuv's threadpool; queueing here keeps that pool from being swamped.
const SCRYPT_MAX_CONCURRENCY = 16;
let scryptActive = 0;
const scryptWaiters: Array<() => void> = [];

async function scrypt(pw: string, salt: Buffer, len: number, opts: object): Promise<Buffer> {
  if (scryptActive >= SCRYPT_MAX_CONCURRENCY) {
    await new Promise<void>((resolve) => scryptWaiters.push(resolve));
    // Woken by a finishing call that handed its slot over; scryptActive already counts us.
  } else {
    scryptActive++;
  }
  try {
    return await scryptRaw(pw, salt, len, opts);
  } finally {
    const next = scryptWaiters.shift();
    if (next) next(); // Hand our slot to the next waiter without releasing it.
    else scryptActive--;
  }
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, salt, key] = stored.split("$");
  if (alg !== "scrypt" || !salt || !key) return false;
  const expected = Buffer.from(key, "base64");
  const got = await scrypt(pw, Buffer.from(salt, "base64"), expected.length, { ...SCRYPT, N: Number(n) });
  return timingSafeEqual(expected, got);
}

// A real hash of a random password, so failed logins for unknown emails cost the same time.
export const DUMMY_HASH = hashPassword(randomBytes(16).toString("hex"));

export interface AuthedUser extends UserRow { token_hash: string }

function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (typeof h !== "string") return null;
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(h.trim());
  return m ? m[1]! : null;
}

export async function optionalUser(ctx: Ctx, req: FastifyRequest): Promise<AuthedUser | null> {
  const token = bearer(req);
  if (!token) return null;
  const r = await ctx.db.query<AuthedUser>(
    `SELECT u.id, u.email, u.name, u.created_at, s.token_hash
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [sha256(token)],
  );
  return r.rows[0] ?? null;
}

// 401 comes first in the error precedence, so call this before anything else.
export async function requireUser(ctx: Ctx, req: FastifyRequest): Promise<AuthedUser> {
  const u = await optionalUser(ctx, req);
  if (!u) throw new ApiError("unauthenticated", "Missing, invalid or expired token");
  return u;
}

export async function roleIn(c: Client, orgId: string, userId: string): Promise<Role | null> {
  const r = await c.query<{ role: Role }>("SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
  return r.rows[0]?.role ?? null;
}

// Non-members get 404 for anything inside an org; never reveal it exists.
export async function requireMember(c: Client, orgId: string, userId: string): Promise<Role> {
  const role = await roleIn(c, orgId, userId);
  if (!role) throw notFound("Organization");
  return role;
}

export async function requireOwner(c: Client, orgId: string, userId: string): Promise<void> {
  const role = await requireMember(c, orgId, userId);
  if (role !== "owner") throw forbidden();
}
