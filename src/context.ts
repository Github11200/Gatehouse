import type { Config } from "./config.js";
import type { Db } from "./db/pool.js";

// Passed to every route module and worker. No globals.
export interface Ctx {
  db: Db;
  config: Config;
}
