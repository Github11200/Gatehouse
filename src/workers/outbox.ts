import type { Ctx } from "../context.js";
import type { Stop } from "./index.js";

export function startOutbox(_ctx: Ctx): Stop {
  return async () => {};
}
