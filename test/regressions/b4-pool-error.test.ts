import { afterAll, expect, it } from "vitest";
import pg from "pg";
import { createPool } from "../../src/db/pool.js";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/postgres";
const pool = createPool(databaseUrl);

async function retryOnConnectionLimit<T>(connect: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await connect();
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "53300" || attempt === 19) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

afterAll(async () => {
  await pool.end();
});

it("keeps the process alive and serves queries after an idle backend is terminated", async () => {
  const client = await retryOnConnectionLimit(() => pool.connect());
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  client.release();

  const poolError = new Promise<Error>((resolve) => pool.once("error", resolve));
  const terminator = await retryOnConnectionLimit(async () => {
    const connection = new pg.Client({ connectionString: databaseUrl });
    try {
      await connection.connect();
      return connection;
    } catch (error) {
      await connection.end().catch(() => {});
      throw error;
    }
  });
  try {
    await terminator.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
  } finally {
    await terminator.end();
  }

  await poolError;
  expect(() => process.kill(process.pid, 0)).not.toThrow();
  await expect(pool.query("SELECT 1 AS alive")).resolves.toMatchObject({ rows: [{ alive: 1 }] });
}, 30_000);
