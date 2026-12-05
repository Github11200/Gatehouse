---
name: verify
description: "Drive the real Gatehouse API on docker compose and prove behaviour with curl"
---

# verify

Prove Gatehouse works by calling the running API, not by reading code. `walkthrough.sh` is the lever: one TSV line per request or assertion, exit 1 on any FAIL.

## Launch

Use a clean clone so you test what judges get. Run this on the laptop:

```sh
rm -rf /tmp/gatehouse-final && git clone ~/Desktop/code/antler-hackathon /tmp/gatehouse-final
(cd ~/Desktop/code/antler-hackathon && git diff HEAD -- . ':!.env') | (cd /tmp/gatehouse-final && git apply)   # include uncommitted fixes
cd /tmp/gatehouse-final
docker compose -p gatehouse-final down -v
docker compose -p gatehouse-final up -d --build --wait
```

Port 8080 is fixed by the spec, so only one stack can run at a time. If `up` fails with "port is already allocated", run `docker ps` and stop the other project.

## Doctor

```sh
curl -s localhost:8080/api/health                    # {"status":"ok"}
docker compose -p gatehouse-final ps                 # app and db healthy
docker compose -p gatehouse-final logs app --tail 50
docker exec gatehouse-final-app-1 printenv ORDER_HOLD_SECONDS WEBHOOK_ALLOWED_HOSTS
```

From `up` to health 200 takes about 12 s on this laptop when image layers are cached. The spec allows 60 s.

## Drive

```sh
mkdir -p /tmp/gatehouse-verify
S=~/Desktop/code/antler-hackathon/.claude/skills/verify/walkthrough.sh
$S main     > /tmp/gatehouse-verify/main.tsv      # default env: happy path + every error path
```

Each run uses fresh users and orgs, so you can run it again on a dirty database.

`expiry` needs a 2-second hold. Restart the same project, then put the default back:

```sh
cd /tmp/gatehouse-final
ORDER_HOLD_SECONDS=2 docker compose -p gatehouse-final up -d --wait && $S expiry
docker compose -p gatehouse-final up -d --wait
```

`webhook` starts a Python receiver on host port 18999 (`HOOK_PORT`). The receiver fails the first attempt for each event id with a 500, so you can see retries keep the id. The app reaches it through `host.docker.internal`:

```sh
printf 'services:\n  app:\n    extra_hosts: ["host.docker.internal:host-gateway"]\n' > /tmp/gatehouse-verify/hooks.override.yml
WEBHOOK_ALLOWED_HOSTS=host.docker.internal docker compose -p gatehouse-final \
  -f docker-compose.yml -f /tmp/gatehouse-verify/hooks.override.yml up -d --wait && $S webhook
```

Persistence check: create data, run `docker compose -p gatehouse-final restart`, then log in and GET it again. Then run `down -v` and `up -d --wait`: the old login must return 401 and `GET /api/events` must return `{"items":[],...}`.

Contract suite: `RUN_LIVE=1 npx vitest run test/e2e/`, run from the repo against the stack on :8080.

## Evidence

Everything goes to `/tmp/gatehouse-verify/` (`OUT` overrides it):

| File | Holds |
|---|---|
| `<section>.tsv` | step, method, path, expected status, status, expected code, code, PASS/FAIL |
| `<section>.log` | every request with its response body, truncated to 4 KB |
| `hooks.jsonl` | every webhook the receiver got: headers, base64 raw body, the status it returned |
| `hooks-check.tsv` | signature, ticket-code, retry-id and type counts |
| `export.csv`, `cover.png` | the CSV export and the uploaded cover |

`grep FAIL /tmp/gatehouse-verify/*.tsv` lists every failure.

## Cleanup

```sh
docker compose -p gatehouse-final down -v     # unless the next phase needs the stack
rm -rf /tmp/gatehouse-verify
```

## Helpers

In `walkthrough.sh`:

- `req STEP METHOD PATH EXP_STATUS EXP_CODE TOKEN BODY [curl args]` sets `$ST`, `$R` (body) and `$H` (headers). Use `-` as EXP_CODE for a success response.
- `chk STEP DESC EXPECTED ACTUAL` asserts on content.
- `j '<jq>'` runs a jq filter on the last body.
- `register PREFIX name` sets `$PREFIX_TOK`, `$PREFIX_ID` and `$PREFIX_EMAIL`.
- `new_event TOK ORG TITLE ',"extra":1'` sets `$EID`.
- `png FILE` writes a real 1×1 PNG.

Feature notes are in `features/`.
