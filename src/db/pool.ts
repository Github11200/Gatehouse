import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import type { Config } from "../config.js";

// int8 (bigint) columns hold cents and counts that fit in a JS number.
pg.types.setTypeParser(20, (v) => Number(v));

export type Db = pg.Pool;
export type Client = pg.PoolClient | pg.Pool;

export function createPool(databaseUrl: string): Db {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 20 });
  pool.on("error", (error: Error & { code?: string }) => {
    console.error("PostgreSQL pool error", error.name, error.code);
  });
  return pool;
}

const SCHEMA_URL = new URL("../../../src/db/schema.sql", import.meta.url);
const SCHEMA_URL_DEV = new URL("./schema.sql", import.meta.url);

export async function applySchema(db: Db): Promise<void> {
  const sql = await readFile(SCHEMA_URL, "utf8").catch(() => readFile(SCHEMA_URL_DEV, "utf8"));
  const c = await db.connect();
  try {
    await c.query("SELECT pg_advisory_lock(7231)");
    await c.query(sql);
  } finally {
    await c.query("SELECT pg_advisory_unlock(7231)").catch(() => {});
    c.release();
  }
}

export async function loadCursorSecret(db: Db, config: Config): Promise<Buffer> {
  if (config.cursorSecretConfigured) return config.cursorSecret;

  await db.query(
    "INSERT INTO app_secrets (name, value) VALUES ('cursor', $1) ON CONFLICT (name) DO NOTHING",
    [randomBytes(32)],
  );
  const { rows: [secret] } = await db.query<{ value: Buffer }>(
    "SELECT value FROM app_secrets WHERE name = 'cursor'",
  );
  if (!secret) throw new Error("Cursor secret was not persisted");
  return secret.value;
}

const RETRYABLE = new Set(["40001", "40P01"]);

// Runs fn in a READ COMMITTED transaction; retries serialization failures and deadlocks.
export async function tx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      const code = (err as { code?: string }).code;
      if (code && RETRYABLE.has(code) && attempt < 5) continue;
      throw err;
    } finally {
      c.release();
    }
  }
}

export async function waitForDb(db: Db, timeoutMs = 55_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await db.query("SELECT 1");
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
