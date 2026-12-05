import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { applySchema, createPool, loadCursorSecret, waitForDb } from "./db/pool.js";
import { startWorkers } from "./workers/index.js";

const config = loadConfig();
const db = createPool(config.databaseUrl);
await waitForDb(db);
await applySchema(db);
config.cursorSecret = await loadCursorSecret(db, config);
const ctx = { db, config };
const app = await buildApp(ctx, { logger: true });
// Bind host is configurable via HOST; defaults to 0.0.0.0 so docker keeps working.
// In production, set HOST to a loopback address behind a TLS proxy.
await app.listen({ port: config.port, host: process.env.HOST ?? "0.0.0.0" });
const stopWorkers = startWorkers(ctx);

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, async () => {
    await stopWorkers();
    await app.close();
    await db.end();
    process.exit(0);
  });
}
