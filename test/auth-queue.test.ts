import { describe, expect, it } from "vitest";
import { ScryptQueue } from "../src/auth.js";

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe("password work queue", () => {
  it("bounds pending work and admits the next job after completion", async () => {
    const queue = new ScryptQueue(1, 1);
    const gate = deferred();
    const active = queue.run(async () => { await gate.promise; return "first"; });
    const queued = queue.run(async () => "second");
    await expect(queue.run(async () => "overflow")).rejects.toMatchObject({ code: "rate_limited", status: 429 });
    gate.release();
    expect(await active).toBe("first");
    expect(await queued).toBe("second");
  });

  it("removes canceled queued work without consuming a slot", async () => {
    const queue = new ScryptQueue(1, 1);
    const gate = deferred();
    const active = queue.run(async () => { await gate.promise; });
    const controller = new AbortController();
    const canceledWork = queue.run(async () => { throw new Error("canceled work ran"); }, controller.signal);
    const canceled = expect(canceledWork).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await canceled;
    const next = queue.run(async () => "next");
    gate.release();
    await active;
    expect(await next).toBe("next");
  });

  it("releases a slot after work fails", async () => {
    const queue = new ScryptQueue(1, 0);
    await expect(queue.run(async () => { throw new Error("work failed"); })).rejects.toThrow("work failed");
    expect(await queue.run(async () => "recovered")).toBe("recovered");
  });
});
