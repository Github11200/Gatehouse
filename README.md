# Gatehouse

Gatehouse is the backend of a simplified Luma-style event platform: organizations create events, sell tickets, manage attendees and deliver webhooks. The API contract is in [SPEC.md](SPEC.md).

## Quick start

From the repository root, with Docker Compose installed:

```sh
docker compose up
```

Check readiness at <http://localhost:8080/api/health>. The app applies the schema on startup; PostgreSQL data persists in the `pgdata` volume. No setup is needed: `docker-compose.yml` supplies every default, including the database credentials, which are only reachable on the internal Compose network. Override any of them from the shell or a `.env` file. `PORT` is `8080`; app settings default to `ORDER_HOLD_SECONDS=600`, `WEBHOOK_RETRY_BASE_SECONDS=2`, `WEBHOOK_ALLOWED_HOSTS` empty and `CURSOR_SECRET` empty.

## Architecture

```text
HTTP -> routes -> domain logic -> PostgreSQL transactions
                                  |             |
                                  |             +-> transactional webhook outbox -> delivery worker -> receiver
                                  +-> expiry worker -> expire holds / promote waitlist
```

Node.js/TypeScript, Fastify and PostgreSQL with raw SQL. Startup applies the schema under an advisory lock. Business mutations and their webhook events are committed together.

### Module map (`src/`)

- `app.ts` — Fastify setup, request parsing, logging and error handling.
- `auth.ts` — scrypt passwords, bearer-token lookup and tenant/role guards.
- `config.ts` — environment configuration, domain limits and mock card numbers.
- `context.ts` — shared database/config context passed to routes and workers.
- `db/pool.ts` — PostgreSQL pool, transaction retries and schema startup.
- `db/schema.sql` — tables, constraints and indexes.
- `domain/csv.ts` — CSV parser and formula-safe serializer.
- `domain/image.ts` — PNG/JPEG magic-byte detection.
- `domain/inventory.ts` — remaining-ticket calculation and ordered ticket-type locks.
- `domain/orders.ts` — order state transitions, locks and ticket issuance.
- `domain/refunds.ts` — ticket refunds, ledger entries and refund webhook.
- `domain/ssrf.ts` — webhook URL validation and destination address checks.
- `domain/tz.ts` — IANA-zone validation and local-time conversion.
- `domain/waitlist.ts` — released-inventory promotion and waitlist counts.
- `errors.ts` — API error codes, statuses and response shape.
- `ids.ts` — random IDs, ticket codes, tokens, secrets and SHA-256 hashes.
- `main.ts` — configuration, database startup, server and graceful shutdown.
- `pagination.ts` — HMAC-signed sequence cursors.
- `present.ts` — API response serializers.
- `routes/attendees.ts` — attendee search and CSV import/export.
- `routes/auth.ts` — registration, login, logout and current-user routes.
- `routes/cancel.ts` — event cancellation and refund cascade.
- `routes/checkin.ts` — atomic ticket check-in.
- `routes/covers.ts` — cover image upload and retrieval.
- `routes/events.ts` — event and ticket-type endpoints.
- `routes/index.ts` — route registration.
- `routes/orders.ts` — order creation, payment, cancellation and buyer views.
- `routes/orgs.ts` — organizations and membership management.
- `routes/refunds.ts` — refunds and organization ledger.
- `routes/waitlist.ts` — join, leave and position endpoints.
- `routes/webhooks.ts` — webhook configuration and delivery history.
- `time.ts` — UTC timestamp formatting.
- `validate.ts` — request/query parsing and validation helpers.
- `webhooks/emit.ts` — transactional webhook event/outbox enqueueing.
- `workers/expiry.ts` — expired-order sweep and waitlist handoff.
- `workers/index.ts` — worker startup and shutdown.
- `workers/outbox.ts` — leased outbox claims, IP-pinned delivery and retries.

### Concurrency and security

Inventory mutations lock ticket-type rows in sorted ID order; when an event lock is needed, the order is event -> ticket types -> orders. Idempotency-key rows serialize duplicate order/refund requests, and conditional updates guard state transitions. Outbox claims use `FOR UPDATE SKIP LOCKED`.

Passwords use scrypt; bearer tokens are stored as SHA-256 hashes. Webhook destinations are checked against blocked IP ranges and delivery pins the resolved IP. CSV export escapes formula-leading cells; image uploads are identified from magic bytes; logs redact sensitive fields. Tenant guards return 404 for inaccessible organizations instead of revealing them with 403.

## Tests

From the repository root, install dependencies and start the test database:

```sh
npm ci
docker compose --profile test up -d testdb
npx vitest run --exclude 'test/e2e/**'
```

For black-box tests, run the app and then the e2e suite:

```sh
docker compose up -d --build
BASE_URL=http://localhost:8080 npx vitest run test/e2e
```

## Known limitations

- Login rate limiting is in process memory, so it is not shared across instances or restarts.
- Webhook delivery is at-least-once across a crash; receivers should deduplicate by event ID. Retries stop after five attempts.
- Cursors use `CURSOR_SECRET`, or a random per-process key if unset; without a configured stable secret, cursors fail across restarts and instances.
- Payments are mocked; only the documented test card numbers are supported.
