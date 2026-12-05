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
await app.listen({ port: config.port, host: "0.0.0.0" });
const stopWorkers = startWorkers(ctx);

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, async () => {
    await stopWorkers();
    await app.close();
    await db.end();
    process.exit(0);
  });
}
