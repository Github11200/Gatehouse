import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const BASE = "http://127.0.0.1:8080";
const WORKERS = 50;
const WARMUP = 100;
const SAMPLES = 1000;
const P95_BUDGET_MS = 500;
const TIMEOUT_MS = 10_000;
const runId = randomUUID();

type Target = { eventId: string; typeId: string };
type Fixture = {
  targets: Target[];
  orderIds: string[];
  counts: { events: number; tickets: number; ledger: number; paid: number; pending: number };
};
type RequestSpec = { path: string; token?: string; body?: object; key?: string };
type Scenario = { name: string; status: number; request: (i: number) => RequestSpec };

function request({ path, token, body, key }: RequestSpec) {
  return fetch(`${BASE}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function setupPost<T>(spec: RequestSpec): Promise<T> {
  const response = await request(spec);
  if (response.status !== 201) {
    throw new Error(`${spec.path}: expected 201, got ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function seed() {
  const started = performance.now();
  const publicEvents = await request({ path: "/api/events" });
  if (publicEvents.status !== 200) throw new Error(`GET /api/events returned ${publicEvents.status}; check that Compose is ready`);
  const { items } = (await publicEvents.json()) as { items: unknown[] };
  assert.equal(items.length, 0, "Use a fresh, disposable Compose database; the public list is not scoped to the seeded org");
  const password = randomUUID();
  const register = (role: string) => setupPost<{ token: string }>({
    path: "/api/auth/register",
    body: { email: `perf-${role}-${runId}@example.test`, name: `Perf ${role}`, password },
  });
  const [owner, buyer] = await Promise.all([register("owner"), register("buyer")]);
  const { org } = await setupPost<{ org: { id: string } }>({
    path: "/api/orgs", token: owner.token,
    body: { name: "Gatehouse Performance", slug: `perf-${runId.replaceAll("-", "")}` },
  });
  const sql = readFileSync(new URL("./seed.sql", import.meta.url));
  const output = execFileSync("docker", [
    "compose", "exec", "-T", "db", "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
    "-U", process.env.POSTGRES_USER || "gatehouse", "-d", "gatehouse", "-v", `org_id=${org.id}`,
  ], { input: sql, encoding: "utf8", timeout: 60_000 });
  const fixture = JSON.parse(output) as Fixture;
  assert.deepEqual(fixture.counts, { events: 100, tickets: 10_000, ledger: 5_000, paid: 5_000, pending: 500 });
  assert.equal(fixture.targets.length, 200);
  assert.equal(fixture.orderIds.length, 100);
  console.log(`Seeded in ${Math.round(performance.now() - started)} ms: ${JSON.stringify(fixture.counts)}`);
  console.log(`EXPLAIN targets: org=${org.id} hot_event=${fixture.targets[0]!.eventId} hot_type=${fixture.targets[0]!.typeId} paid_order=${fixture.orderIds[0]}`);
  return { ...fixture, orgId: org.id, owner: owner.token, buyer: buyer.token };
}

async function runPhase(scenario: Scenario, count: number, offset = 0) {
  let next = 0;
  const timings: number[] = [];
  const errors = new Map<string, number>();
  const recordError = (reason: string) => errors.set(reason, (errors.get(reason) ?? 0) + 1);
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    for (let i = next++; i < count; i = next++) {
      const start = performance.now();
      try {
        const response = await request(scenario.request(i + offset));
        await response.arrayBuffer(); // Include transfer and release the connection for reuse.
        if (response.status === scenario.status) timings.push(performance.now() - start);
        else recordError(`HTTP ${response.status}`);
      } catch (error) {
        recordError(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      }
    }
  }));
  timings.sort((a, b) => a - b);
  return { timings, errors: count - timings.length, reasons: Object.fromEntries(errors) };
}

async function main() {
  const { orgId, owner, buyer, targets, orderIds } = await seed();
  const eventIds = targets.filter((_, i) => i % 2 === 0).map((t) => t.eventId);
  const orgPath = `/api/orgs/${orgId}`;
  const create = (name: "hot" | "spread"): Scenario => ({
    name: `POST order (${name})`, status: 201,
    request: (i) => {
      const { eventId, typeId } = targets[name === "hot" ? 0 : i % targets.length]!;
      return {
        path: `/api/events/${eventId}/orders`, token: buyer, key: `${runId}-${name}-${i}`,
        body: { items: [{ ticket_type_id: typeId, quantity: 1 }] },
      };
    },
  });
  const scenarios: Scenario[] = [
    { name: "GET public events", status: 200, request: () => ({ path: "/api/events" }) },
    { name: "GET public event detail", status: 200, request: (i) => ({ path: `/api/events/${eventIds[i % eventIds.length]}` }) },
    { name: "GET order detail", status: 200, request: (i) => ({ path: `/api/orders/${orderIds[i % orderIds.length]}`, token: owner }) },
    { name: "GET org orders", status: 200, request: () => ({ path: `${orgPath}/orders`, token: owner }) },
    { name: "GET attendees (busy event)", status: 200, request: () => ({ path: `${orgPath}/events/${eventIds[0]}/attendees`, token: owner }) },
    { name: "GET ledger", status: 200, request: () => ({ path: `${orgPath}/ledger`, token: owner }) },
    create("hot"),
    create("spread"),
  ];
  console.log(`${WORKERS} workers, ${WARMUP} warmup + ${SAMPLES} measured requests per scenario, latency in ms`);
  console.log("| Scenario | p50 | p95 | Max | Errors | Warmup errors |\n|---|---:|---:|---:|---:|---:|");
  for (const scenario of scenarios) {
    const warmup = await runPhase(scenario, WARMUP);
    const { timings, errors, reasons } = await runPhase(scenario, SAMPLES, WARMUP);
    const percentile = (p: number) => timings[Math.ceil(timings.length * p) - 1];
    const p95 = percentile(0.95);
    const format = (ms: number | undefined) => ms?.toFixed(2) ?? "n/a";
    console.log(`| ${scenario.name} | ${format(percentile(0.5))} | ${format(p95)} | ${format(timings.at(-1))} | ${errors} | ${warmup.errors} |`);
    if (errors || warmup.errors) console.error(scenario.name, { measured: reasons, warmup: warmup.reasons });
    if (errors || warmup.errors || p95 === undefined || p95 >= P95_BUDGET_MS) process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
