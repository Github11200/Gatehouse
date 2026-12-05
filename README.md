# Gatehouse

Gatehouse is the backend of a simplified Luma-style event platform. Organizations create events, sell tickets, check attendees in, refund orders and receive webhooks. The API contract is [docs/SPEC.md](docs/SPEC.md) plus Addendum A (teams) and Addendum B (promo codes, transfers, seats and fees).

## Quick start

From the repository root, with Docker Compose installed:

```sh
docker compose up
```

The API listens on port 8080. Readiness: <http://localhost:8080/api/health> returns 200 `{"status":"ok"}`. From `docker compose down -v` to health 200 took 12.0 s. The app applies the schema on startup. Data lives in the `pgdata` volume: it survives `docker compose restart`, and `docker compose down -v` empties it.

No setup is needed. `docker-compose.yml` supplies every default. You can override any value from the shell or a `.env` file.

| Variable | Default | Meaning |
|---|---|---|
| `POSTGRES_USER` | `gatehouse` | Database user |
| `POSTGRES_PASSWORD` | `gatehouse-local-only` | Database password. The database is reachable only on the internal Compose network. Set a unique value in production (see DECISIONS.md). |
| `DATABASE_URL` | built from the two values above | Connection string for the app |
| `PORT` | `8080` | HTTP port |
| `ORDER_HOLD_SECONDS` | `600` | How long a pending order holds inventory |
| `WEBHOOK_RETRY_BASE_SECONDS` | `2` | Base delay for webhook retry backoff |
| `WEBHOOK_ALLOWED_HOSTS` | empty | Hosts exempt from the SSRF private-address block (for local receivers) |
| `CURSOR_SECRET` | empty | Pagination cursor key. When empty, a key is generated and stored in the database (`app_secrets`), so cursors survive restarts. |

## Architecture

Node.js 24 and TypeScript, Fastify 5, PostgreSQL 17 with raw SQL (`pg`), zod for validation and luxon for time zones.

![Architecture: client → Fastify app → routes → domain → PostgreSQL transaction, with the webhook outbox and expiry workers](docs/architecture.svg)

<details>
<summary>Text version</summary>

```text
client
  |  HTTP + bearer token
  v
Fastify app (src/app.ts)        strict JSON parsing, body limit, log redaction, error shape
  |
  v
routes (src/routes/*.ts)        auth -> tenant/team guard -> parse -> call domain
  |
  v
domain (src/domain/*.ts)        pricing, inventory, seats, promo, refunds, waitlist, teams
  |
  v
PostgreSQL transaction          row locks; business rows and webhook outbox rows commit together
  |                      \
  |                       webhook_outbox table
  |                          |
  |                          v
  |                   outbox worker (src/workers/outbox.ts)
  |                     SKIP LOCKED claim -> SSRF check -> IP-pinned signed POST -> retries
  |                          |
  |                          v
  |                   webhook receivers
  |
expiry worker (src/workers/expiry.ts)
  expires pending holds -> releases seats and promo redemptions -> promotes the waitlist
```

</details>

### Domain model

![Domain model: users, memberships, organizations, teams, events, ticket types, orders, tickets, seats, promo codes, ledger and webhooks](docs/domain-model.svg)

### Webhook delivery

![Webhook delivery: same-transaction outbox, SKIP LOCKED claim, SSRF check, signed POST, exponential retry up to 5 attempts](docs/webhook-delivery.svg)

### Permissions

![Permissions by role: owner, staff and attendee, with 403 vs 404 rules](docs/permissions.svg)

### Module map (`src/`)

| File | Responsibility |
|---|---|
| `main.ts` | Load config, start the database, server and workers; graceful shutdown |
| `app.ts` | Fastify setup, JSON parsing, log redaction, error handling |
| `config.ts` | Every spec value and limit in one place (hold time, rate limits, card numbers, scrypt queue) |
| `context.ts` | Shared database and config handle passed to routes and workers |
| `errors.ts` | API error codes, statuses and response shape |
| `auth.ts` | scrypt hashing queue, bearer-token lookup, org role guards |
| `ids.ts` | Random ids, ticket codes, tokens, webhook secrets, SHA-256 |
| `pagination.ts` | Encrypted, list-bound sequence cursors (AES-256-GCM) |
| `present.ts` | API response serializers |
| `time.ts` | UTC timestamp formatting |
| `validate.ts` | Strict body and query parsing helpers |
| `db/pool.ts` | Connection pool, transactions with retry, schema startup under an advisory lock |
| `db/schema.sql` | Tables, constraints and indexes |
| `domain/inventory.ts` | Remaining-ticket query and sorted ticket-type locks |
| `domain/orders.ts` | Order state machine, order locks, ticket issuance |
| `domain/pricing.ts` | Integer-cent pricing: discount, fee, tax (round half up), order totals |
| `domain/promo.ts` | Promo code lock and checks, redemption insert and release |
| `domain/seats.ts` | Seat availability check under row lock, hold and release |
| `domain/refunds.ts` | Ticket refunds, ledger entries, `order.refunded` webhook |
| `domain/waitlist.ts` | Promote waitlist entries into released inventory |
| `domain/teams.ts` | Team access (covered subtree, lead teams), team locks |
| `domain/ssrf.ts` | Webhook URL validation, blocked address ranges, safe DNS resolution |
| `domain/csv.ts` | CSV parser and formula-safe serializer |
| `domain/image.ts` | PNG/JPEG magic-byte detection and dimensions |
| `domain/tz.ts` | IANA zone validation, local time to UTC |
| `routes/index.ts` | Route registration |
| `routes/auth.ts` | Register, login (per-email failure limit), logout, me |
| `routes/orgs.ts` | Organizations and members |
| `routes/teams.ts` | Nested teams and team members (Addendum A) |
| `routes/events.ts` | Events, ticket types, public seat map |
| `routes/promo.ts` | Promo codes (Addendum B) |
| `routes/orders.ts` | Create, pay, cancel, buyer views |
| `routes/tickets.ts` | Ticket view and transfer (Addendum B) |
| `routes/refunds.ts` | Refunds and org ledger |
| `routes/cancel.ts` | Event cancellation and refund cascade |
| `routes/checkin.ts` | Atomic check-in |
| `routes/attendees.ts` | Attendee search, CSV import and export |
| `routes/covers.ts` | Cover image upload and retrieval |
| `routes/waitlist.ts` | Join, leave, position |
| `routes/webhooks.ts` | Webhook config and delivery history |
| `webhooks/emit.ts` | Write webhook events to the outbox inside the caller's transaction |
| `workers/index.ts` | Worker start and stop |
| `workers/outbox.ts` | Leased outbox claims, IP-pinned delivery, retries |
| `workers/expiry.ts` | Expired-order sweep and waitlist handoff |

## Concurrency

Each race is decided inside one PostgreSQL transaction by a row lock or a unique index, not by application memory.

| Race | Measure | Where |
|---|---|---|
| Oversell | Lock ticket-type rows in sorted id order, then recount remaining | `src/domain/inventory.ts:27`, `src/routes/orders.ts:84` |
| Lock order | event row (`FOR NO KEY UPDATE`) -> ticket types (sorted) -> orders and tickets (by id) | `src/routes/cancel.ts:28-45`, `src/routes/refunds.ts:58-64` |
| Seat sold twice | Each seat is a row and the lock point (`FOR UPDATE OF s`); unique `(ticket_type_id, label_lower)` | `src/domain/seats.ts:14`, `src/db/schema.sql:230` |
| Promo over-redeemed | Promo row `FOR UPDATE`; partial unique index `(promo_code_id, user_id) WHERE NOT released` | `src/domain/promo.ts:61`, `src/db/schema.sql:274` |
| Duplicate order or refund | `idempotency_keys` row per user, scope and key; a replay returns the stored response, a different body is 409 `idempotency_conflict` | `src/routes/orders.ts:43`, `src/routes/refunds.ts:48-55` |
| Double pay or cancel | Order row `FOR UPDATE` plus a checked state transition | `src/domain/orders.ts:11-61` |
| Transfer vs check-in, refund or a second transfer | Ticket row `FOR UPDATE`; transfer issues a new code | `src/routes/tickets.ts:48-64` |
| Team access change mid-request | Org row `FOR SHARE` / `FOR NO KEY UPDATE`, then access is rechecked | `src/domain/teams.ts:13-20` |
| Two workers delivering one webhook | Outbox claim `FOR UPDATE OF o SKIP LOCKED` with a lease | `src/workers/outbox.ts:34` |
| Two instances applying the schema | `pg_advisory_lock` | `src/db/pool.ts:27` |

## Security

| Measure | Where |
|---|---|
| Passwords hashed with scrypt and a random 16-byte salt, constant-time compare, dummy hash for unknown emails | `src/auth.ts:57-76` |
| scrypt calls queued (16 active, up to 1024 waiting) so a flood cannot exhaust memory | `src/auth.ts:55`, `src/config.ts:8-11` |
| Login limited to 10 failures per email per 60 s | `src/config.ts:6-7` |
| Bearer tokens are 256-bit random values stored only as SHA-256 hashes | `src/ids.ts:9-11` |
| Opaque ids: 128-bit random, prefixed | `src/ids.ts:4` |
| Ticket codes: 160-bit random, shown only to the holder | `src/ids.ts:7` |
| Other tenants' resources return 404, not 403 | `src/auth.ts`, `src/domain/teams.ts` |
| SSRF guard: http(s) only; private, loopback, link-local and special ranges blocked for IPv4, IPv6 and IPv4-embedded IPv6; every DNS answer checked | `src/domain/ssrf.ts:20-92` |
| DNS pinning: delivery connects to the checked address | `src/workers/outbox.ts:62-70` |
| Webhook bodies signed with HMAC-SHA256 over timestamp and body | `src/workers/outbox.ts:61` |
| Strict body parsing: unknown fields rejected, malformed JSON is 400, body size limit | `src/app.ts:12,54-64`, `src/validate.ts:11` |
| CSV export escapes formula-leading cells, including Unicode whitespace and full-width signs | `src/domain/csv.ts:104-107` |
| Cover uploads identified by magic bytes and structure, not the client's content type | `src/domain/image.ts:3-30` |
| No secrets in logs: request URL and headers are not logged; password, token, secret and card fields redacted | `src/app.ts:38-46` |
| Pagination cursors encrypted and bound to the list that issued them | `src/pagination.ts:6-18` |

### Security testing tools

The build was checked with several static and live security tools, as well as the test suite and adversarial review agents.

| Kind | Tool | What it checks |
|---|---|---|
| Static | Semgrep (p/default, typescript, nodejsscan, owasp-top-ten, secrets) | Source code patterns |
| Static | CodeQL (javascript-security-extended) | Data-flow analysis: injection, SSRF, prototype pollution |
| Static | OSV-Scanner, `npm audit` | Known CVEs in dependencies |
| Static | gitleaks, TruffleHog | Secrets in the tree and git history |
| Static | Trivy (image, config, fs) | Image CVEs, Dockerfile and compose misconfiguration |
| Static | AgentShield (`npx ecc-agentshield scan`) | Agent harness config, prompts, hooks |
| Live | OWASP ZAP (baseline and active scan) | Web vulnerabilities against the running stack |
| Live | Nuclei | Template-based vulnerability checks |
| Live | sqlmap | SQL injection on query parameters |
| Live | ffuf | Hidden path discovery |
| Live | SecLists and `test/fuzz-payloads` fuzzing | Every route: 5xx, stack traces, cross-tenant access, slow responses |

Results are in [docs/SECURITY_FINDINGS.md](docs/SECURITY_FINDINGS.md).

## Tests

Run all commands from the repository root on the Docker host.

Unit and integration suite: 48 files, 628 tests, all pass. Each test file gets its own database on the `testdb` service.

```sh
npm ci
docker compose --profile test up -d testdb    # Postgres on 127.0.0.1:55432
npm run typecheck
npx vitest run
```

Live suites run over HTTP against the real stack:

```sh
docker compose up -d --build --wait
RUN_LIVE=1 BASE_URL=http://localhost:8080 npx vitest run test/e2e                      # black-box contract, 43/43
RUN_LIVE=1 BASE_URL=http://localhost:8080 npx vitest run test/live-concurrency.test.ts  # races + hot ticket type p95, 15/15 (--silent=false prints p95)
RUN_LIVE=1 BASE_URL=http://localhost:8080 npx vitest run test/fuzz.test.ts             # SecLists payloads, 1/1
```

The live races cover: 30 buyers on a promo capped at 5 (exactly 5 win); one user, 10 keys, one promo (1 wins); one key sent 20 times (1 order); 20 overlapping seat requests (each seat held once); transfer vs check-in; transfer vs refund; two transfers of one ticket (exactly one wins).

API walkthrough with curl and jq. It prints one line per assertion and exits 1 on any failure. `.claude/skills/verify/SKILL.md` describes the setup the `expiry` and `webhook` sections need.

```sh
.claude/skills/verify/walkthrough.sh main      # 154/154
.claude/skills/verify/walkthrough.sh expiry    # 11/11, app started with ORDER_HOLD_SECONDS=2
.claude/skills/verify/walkthrough.sh webhook   # 21/21, needs a reachable receiver
```

Load test, on an empty Compose database (details in `test/perf/README.md`):

```sh
docker compose down -v && docker compose up -d --build --wait
npx --no-install tsx test/perf/load.ts
```

## Performance

`test/perf/load.ts` seeds 100 events, 10,000 tickets and 5,000 ledger entries, then runs 50 workers for 1,000 measured requests per route. There were 0 errors.

| Route | p95 (ms) |
|---|---|
| Public events list | 36.57 |
| Event detail | 16.36 |
| Order detail | 21.05 |
| Org orders list | 53.48 |
| Attendees list | 35.06 |
| Ledger | 54.17 |
| Create order, spread across ticket types | 35.40 |
| Create order, one hot ticket type | 231.79 |

Every route is under the 500 ms target. When every order targets one ticket type, orders queue on that type's row lock, so p95 is about 50 x the time one order holds the lock. Three things held it longest: the stock query joined every pending order in the database, the commit waited for its WAL flush, and a promo order re-scanned every redemption of its code. Now the stock query looks up each item's order by primary key (4.5 ms to 1.8 ms, independent of other events' traffic), seated types skip the unused stock count, an uncapped promo code releases only this buyer's stale redemption, and order creation commits with `synchronous_commit = off`. Locking and lock order are unchanged.

`test/live-concurrency.test.ts` ("hot ticket type under 50 concurrent clients", 7 tests, 100 warmup + 1,000 measured orders each) asserts the budget. p95 in ms over two clean runs:

| Hot case | Run 1 | Run 2 |
|---|---|---|
| Plain | 191 | 170 |
| Sell-out, exact stock | 140 | 109 |
| Reads during hot orders | 31 | 24 |
| One promo code, 1,100 buyers | 228 | 220 |
| Seated, 1,200 seats | 143 | 139 |
| Free, paid and issued at once | 317 | 246 |
| Fee + 13% tax | 251 | 168 |

## Known limitations

- Webhook delivery is at least once across a crash. Receivers should deduplicate by event id. Delivery stops after 5 attempts.
- Concurrent orders on one ticket type queue on its row lock: p95 109-317 ms at 50 clients. The next step is a held/sold counter on the ticket type so the lock is held for fewer queries.
- Order creation commits asynchronously. A Postgres crash can lose the last ~200 ms of new orders and holds, never half-write them. Payments, refunds, transfers and check-in commit durably.
- Payments are mocked. Only the documented test card numbers work.
- The Compose file ships a default database password for local use. Set `POSTGRES_PASSWORD` in production.
