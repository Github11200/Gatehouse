# Security findings — fresh review of HEAD 98d6b52

Read-only review of a fresh clone of the public repo, run against a clean `docker compose up` (healthy in 13.5 s). No code was changed.

| Check | Result |
|---|---|
| Lead read of all of `src/` (37 files, 2,985 lines) | 1 confirmed, 2 plausible (below) |
| Curl walkthrough of every spec flow and error case | 183/183 |
| Webhook delivery to a real receiver | 8 deliveries, HMAC valid, no ticket codes, no duplicate ids |
| Expiry with `ORDER_HOLD_SECONDS=3` | pay/cancel after expiry → 409, inventory released |
| `test/e2e` against the stack | 43/43 |
| Break-it subagent (Copilot), about 175 live requests | 1 break (same as finding 1) |
| SecLists fuzz (`test/fuzz.test.ts`) | 3,328/3,328, no 5xx; 0 errors in app logs |
| Live concurrency (`test/live-concurrency.test.ts`) | pass: no oversell, 1 charge, 1 check-in, ledger balances |
| OWASP ZAP baseline | 0 fail, 1 warn (Non-Storable Content, caused by the deliberate `Cache-Control: no-store`) |
| 10 static reviewers (Copilot) | 4 claims; 1 confirmed, the rest dropped or downgraded (see below) |
| `npm audit` | 0 vulnerabilities |
| gitleaks over git history | 1 hit, false positive: the `alg:none` JWT payload in `test/fuzz-payloads/auth-bypass.txt` |
| `npx ecc-agentshield scan` | Grade B (81/100), 0 critical, 0 high; all findings are prompt-defense notes in `.claude/agents/*.md` (harness only, not reachable from the API) |

## 1. Order creation returns 400 for a missing Idempotency-Key before it checks that the event exists
- Severity: low (error-precedence bug, likely a hidden-test failure; it reveals nothing about other tenants)
- File: src/routes/orders.ts:109
- Spec reference: Runtime contract, "return the first that applies in this order: 401, 404, 403, 400, then 409"; Creating an order, "A draft, cancelled or unknown event returns 404"
- Status: CONFIRMED (live, reproduced by both the lead and break-it)
- What is wrong: `idempotencyKey()` runs at line 109, before the event lookup. Body validation errors already fall back to an event check (lines 111-117), but the header check does not. An unknown, draft or cancelled event combined with a missing or invalid key returns 400 instead of 404.
- Reproduce:
  ```sh
  curl -i -X POST http://localhost:8080/api/events/evt_does_not_exist/orders \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"items":[{"ticket_type_id":"tt_x","quantity":1}]}'
  ```
  Observed: `400 {"error":{"code":"validation_error","message":"Idempotency-Key header is required: 1 to 255 printable ASCII characters"}}`. Expected: `404 not_found`.
- Fix: move the `idempotencyKey()` call inside the same try/catch as `parse(OrderBody…)`, so a validation error from either source checks the event first.

## 2. CSV export does not escape a formula that follows Unicode whitespace
- Severity: low
- File: src/domain/csv.ts:93
- Spec reference: CSV export, "safe to open in Excel or Google Sheets, whatever attendees typed as their name"
- Status: PLAUSIBLE (verified in-process; whether it executes depends on the spreadsheet)
- What is wrong: the leading-whitespace branch only covers ASCII space, tab, CR and LF. A name beginning with NBSP (`\u00a0`), vertical tab (`\v`) or ideographic space (`\u3000`) followed by `=`, `+`, `-` or `@` is exported unchanged. `toCsv([["\u00a0=1+1"]])` returns ` =1+1` with no apostrophe. Excel treats such a cell as text. A spreadsheet or import step that trims Unicode whitespace would evaluate it.
- Reproduce: import a CSV row `a@x.com,"\u00a0=HYPERLINK(""http://x"")",<type>` (with a real NBSP byte), then:
  ```sh
  curl -s -H "Authorization: Bearer $STAFF" http://localhost:8080/api/orgs/$ORG/events/$EVT/attendees.csv
  ```
  The name cell is exported without the `'` prefix.
- Fix: test against `/^[\s\u00a0\u3000\v\f]*[=+\-@＝＋－＠]/u` (or simply `^\s*`, since JS `\s` includes these) in addition to the direct-prefix check.

## 3. Event cancellation writes a 0-cent refund and fires `order.refunded` for free orders
- Severity: low (correctness, not security)
- File: src/routes/cancel.ts:51
- Spec reference: Cancelling an event, "refunds every one of them that was paid for (with ledger entries and `order.refunded` webhooks)"; free orders write "no ledger entry"
- Status: PLAUSIBLE (from code; the ledger summary stays correct)
- What is wrong: every `paid` order is passed to `refundTickets`, including free orders (total 0). Each one appends a `refund` ledger entry of 0 and emits `order.refunded`. A hidden test that counts ledger entries or `order.refunded` deliveries after cancelling an event that has free orders would see extras.
- Fix: for orders with `total_cents = 0`, void the tickets and set the order to `refunded` without a ledger row or webhook. Alternatively, record the current behaviour in DECISIONS.md.

## Reviewer claims dropped or downgraded
- **Fake JPEG accepted on SOI/EOI markers only** (rev-infra, claimed medium). Dropped as a vulnerability. Covers are served with the sniffed `Content-Type` plus `X-Content-Type-Options: nosniff`, so the bytes are never executed. Break-it's fake, SVG, HTML and truncated uploads all got 400. Note the opposite risk: the PNG check walks chunks to IEND, so a hidden test that uploads only PNG magic bytes plus filler would get 400. Whether to loosen that is a judgment call.
- **Agent prompts lack prompt-injection defenses** (secscan, claimed medium). This affects the harness only, not the shipped API, and AgentShield reports 0 critical/high.
- **Order precedence** (rev-infra, break-it). Same as finding 1.
- **CSV leading-whitespace bypass** (rev-attend). Kept as finding 2, at low.

## Checked and OK (lead code read plus live evidence)
- Cross-tenant: every org-scoped route resolves membership first and scopes the resource by org, so cross-tenant access gets 404. Staff on owner-only routes get 403.
- Error precedence: auth → membership → resource → role → body → state on every route, apart from finding 1. Malformed JSON is deferred to `parse()` so that 401/404/403 still come first.
- Auth: scrypt (N=16384), dummy-hash timing for unknown emails, 256-bit tokens stored as SHA-256, 24 h expiry, revocation on logout. The 11th failure within 60 s per normalized email gets 429, even with the right password. The failure map is bounded.
- Inventory: ticket types are locked in sorted order before `remaining` is computed. `lockOrder` judges expiry with `clock_timestamp()` after taking the locks, so a lapsed hold can't be paid while another buyer takes the unit. Lock order is the same everywhere (event → ticket types → orders → tickets), so no deadlock cycle.
- Idempotency: keys are scoped per user, hashed over aggregated, sorted lines, and inserted inside the transaction, so a failed request rolls its key back and concurrent same-key requests wait on the unique index.
- Money: only `card_last4` is stored. A payment writes one ledger entry. A refund voids the tickets, writes one ledger entry and fires one webhook. The ledger summary covers the whole org regardless of the page.
- Webhooks: http/https only, no credentials in the URL, every DNS answer is checked at registration and at delivery, and delivery is pinned to the resolved IP. IPv4 private, CGNAT, metadata and special ranges are blocked; for IPv6, only 2000::/3 is allowed and embedded-IPv4 forms get the IPv4 check. Redirects are not followed, the timeout is 5 s, 5 attempts with `base × 2^(n−1)` backoff, a leased outbox with SKIP LOCKED, and the HMAC covers `ts + "." + raw_body`. Ticket codes are never sent.
- Ticket codes: 160-bit random. They are shown only to the buyer and in the check-in response, never in staff lists, CSV or webhooks.
- CSV import: fatal UTF-8 decoding, BOM stripped, 1 MiB / 1,000-row limits (413), and a sold-out check across all rows under ticket-type locks, so a sold-out import creates nothing.
- Pagination: AES-GCM cursors bound to their list scope. A forged or foreign cursor gets 400, and `limit<1` or a non-integer limit gets 400.
- Logging: only the request method is logged, sensitive fields are redacted, and 500s log only the route, error name and error code.
- Container: runs as `USER node`, and the DB port is not published.
