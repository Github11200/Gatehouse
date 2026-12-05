import { randomBytes } from "node:crypto";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { applySchema, createPool, loadCursorSecret } from "../src/db/pool.js";
import { startWorkers } from "../src/workers/index.js";

// Each test file gets its own database on the test Postgres, so files (and
// parallel agents) never share state. Start it with:
//   docker compose --profile test up -d testdb
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/postgres";

export interface TestApp {
  url: string;
  config: Config;
  api: (method: string, path: string, opts?: { token?: string; body?: unknown; headers?: Record<string, string> }) => Promise<{ status: number; body: any; headers: Headers }>;
  close: () => Promise<void>;
}

export async function startTestApp(env: Record<string, string> = {}): Promise<TestApp> {
  const dbName = env.DATABASE_URL ? undefined : `t_${randomBytes(6).toString("hex")}`;
  if (dbName) {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
  }
  const dbUrl = env.DATABASE_URL ?? ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`);
  const config = loadConfig({ DATABASE_URL: dbUrl, SWEEP_INTERVAL_MS: "200", ...env });
  const db = createPool(config.databaseUrl);
  await applySchema(db);
  config.cursorSecret = await loadCursorSecret(db, config);
  const ctx = { db, config };
  const app = await buildApp(ctx);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  const stopWorkers = startWorkers(ctx);

  const api: TestApp["api"] = async (method, path, opts = {}) => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] ??= "application/json";
      body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }
    const res = await fetch(url + path, { method, headers, body });
    const text = await res.text();
    let parsed: any = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
    return { status: res.status, body: parsed, headers: res.headers };
  };

  return {
    url,
    config,
    api,
    close: async () => {
      await stopWorkers();
      await app.close();
      await db.end();
      // Drop the per-file database so repeated runs don't fill the test Postgres.
      if (dbName) {
        const cleanup = new pg.Client({ connectionString: ADMIN_URL });
        await cleanup.connect();
        await cleanup.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        await cleanup.end();
      }
    },
  };
}

let n = 0;
export const uniqueEmail = (p = "u") => `${p}${Date.now()}${n++}${randomBytes(3).toString("hex")}@example.com`;

export async function register(t: TestApp, name = "Test User"): Promise<{ token: string; user: any; email: string }> {
  const email = uniqueEmail();
  const r = await t.api("POST", "/api/auth/register", { body: { email, password: "correct horse battery", name } });
  if (r.status !== 201) throw new Error(`register failed: ${r.status} ${JSON.stringify(r.body)}`);
  return { token: r.body.token, user: r.body.user, email };
}
