# Gatehouse end-to-end gate

Run from the repository root on the Docker host. The tests use plain `fetch`, create fresh fixtures per test, and never read the database.

```sh
docker compose up -d --build
timeout 60 sh -c 'until curl -fsS --max-time 1 http://localhost:8080/api/health; do sleep 0.25; done'
RUN_LIVE=1 BASE_URL=http://localhost:8080 npx vitest run test/e2e
```

The default is `http://localhost:8080`. For an alternate host, set `QA_BASE_URL` and include `RUN_LIVE=1`: this repo’s Vitest version can overwrite `BASE_URL` with Vite’s `/`. Failures print the request and response with sensitive values redacted. `UNBUILT / missing route` distinguishes the server’s generic route 404 from an implemented route’s resource 404. These tests still count and fail.

## Clean startup and restart persistence

The first command wipes the Compose project’s database volume. Stop other users of that stack before running it. Time includes the image build, from `up` to the first HTTP 200.

```sh
docker compose down -v &&
  time timeout 60 sh -c 'docker compose up -d --build &&
    until curl -fsS --max-time 1 http://localhost:8080/api/health; do sleep 0.25; done'
```

After health is up, seed a user and an org, restart the app container, and verify the saved data over HTTP:

```sh
node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const base = "http://localhost:8080/api";
const request = async (path, status, options) => {
  const response = await fetch(base + path, options);
  const body = await response.json();
  assert.equal(response.status, status, `${options?.method ?? "GET"} /api${path}: expected ${status}, got ${response.status} ${JSON.stringify(body.error ?? {})}`);
  return body;
};
const id = randomUUID();
const auth = { email: `restart-${id}@example.com`, password: randomUUID() };
const post = (json, token) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
  body: JSON.stringify(json),
});
const before = await request("/auth/register", 201, post({ ...auth, name: "QA restart" }));
const { org } = await request("/orgs", 201, post({ name: "QA restart", slug: `qa-${id}` }, before.token));
execFileSync("docker", ["compose", "restart", "app"], { stdio: "inherit", timeout: 60_000 });
const deadline = Date.now() + 60_000;
for (;;) {
  const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
  if (health?.status === 200) break;
  assert.ok(Date.now() < deadline, `GET /api/health after restart: expected 200, got ${health?.status ?? "no HTTP response"}`);
  await delay(250);
}
const headers = { Authorization: `Bearer ${before.token}` };
const { user } = await request("/me", 200, { headers });
assert.equal(user.id, before.user.id, "GET /api/me returned a different user after restart");
const after = await request(`/orgs/${org.id}`, 200, { headers });
assert.deepEqual(after.org, org, "GET /api/orgs/{orgId} changed after restart");
console.log("Restart persistence: existing token, user and org survived");
NODE
```

## Webhook delivery

The default run exercises registration, authorization, secret handling and the deliveries endpoint. For signed delivery and retry against a local receiver, on a Linux Docker host:

```sh
network=$(docker inspect "$(docker compose ps -q app)" --format '{{range $name, $settings := .NetworkSettings.Networks}}{{$name}}{{end}}')
gateway=$(docker network inspect "$network" --format '{{(index .IPAM.Config 0).Gateway}}')
WEBHOOK_ALLOWED_HOSTS="$gateway" docker compose up -d --wait app
QA_WEBHOOK_URL="http://$gateway:18081/gatehouse-qa" RUN_LIVE=1 BASE_URL=http://localhost:8080 \
  npx vitest run test/e2e -t 'webhook delivery signs'
docker compose up -d --wait app
```

The test listener binds only to the selected Docker gateway and returns 503 once, then 204. Use the default retry base or a shorter one.
