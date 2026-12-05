import type { Ctx } from "../context.js";
import { startExpiry } from "./expiry.js";
import { startOutbox } from "./outbox.js";

export type Stop = () => Promise<void>;

export function startWorkers(ctx: Ctx): Stop {
  const stops = [startExpiry(ctx), startOutbox(ctx)];
  return async () => {
    await Promise.all(stops.map((s) => s()));
  };
}
