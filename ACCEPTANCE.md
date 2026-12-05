# Gatehouse — Acceptance checklist

Source: `SPEC.md` only. Owner: spec-guard. Nothing is done until its line is ticked with evidence (test name or command output).
Format: `ID` — route — input → expected status + error code. Error body is always `{"error":{"code","message"}}`.
Precedence when several problems apply: 401 → 404 → 403 → 400 → 409. Cross-tenant is always 404, never 403.

Ambiguities resolved (simplest reading; copy into `DECISIONS.md`):
- "Member" = owner or staff of that org. Non-member on any `/api/orgs/{orgId}/...` route → 404 `not_found`.
- Unauthenticated on an authenticated route → 401 before any lookup.
- Unknown JSON fields are ignored; wrong types / missing required fields → 400 `validation_error`.

---

## MUST-HAVE

### A. Runtime contract and ops
- [ ] A1 — `docker compose up` from a clean checkout (no `.env`, no manual steps) → all services start.
- [ ] A2 — `GET /api/health` → 200 `{"status":"ok"}` within 60 s of `docker compose up`, on `localhost:8080`.
- [ ] A3 — create user+org+event+paid order, `docker compose restart` → all data still returned by GET routes.
- [ ] A4 — `docker compose down -v` then `up` → empty state (previously registered email registers again → 201).
- [ ] A5 — `docker-compose.yml` sets `ORDER_HOLD_SECONDS=600`, `WEBHOOK_RETRY_BASE_SECONDS=2`, `WEBHOOK_ALLOWED_HOSTS=` and the app reads all three (changing them changes behaviour).
- [ ] A6 — every non-2xx response on every route → body `{"error":{"code":<spec code>,"message":<string>}}`, `Content-Type: application/json`.
- [ ] A7 — all timestamps in responses → UTC ISO 8601 ending in `Z`; all money fields integer cents.
- [ ] A8 — IDs are opaque, non-sequential (random/UUID); guessing a neighbour ID → 404 `not_found`.
- [ ] A9 — malformed JSON body on any POST/PATCH → 400 `validation_error` (after 401/404/403 checks), never 500.
- [ ] A10 — wrong types, huge strings (1 MB field), unexpected fields, arrays where objects expected → 4xx, never 500, app keeps running.
- [ ] A11 — no hardcoded credentials in repo; config only via env in `docker-compose.yml`.

### B. Pagination (every list route)
- [ ] B1 — any list route, no params → 200 `{items:[...], next_cursor}`, default 50 items, oldest first.
- [ ] B2 — `?limit=500` → 200, treated as 100.
- [ ] B3 — `?limit=0`, `?limit=-1`, `?limit=abc` → 400 `validation_error`.
- [ ] B4 — `?cursor=<forged/garbage>` → 400 `validation_error`.
- [ ] B5 — following `next_cursor` to the end → every item exactly once, last page `next_cursor: null`.

### C. Auth
- [ ] C1 — `POST /api/auth/register` `{email,password(10–1024),name}` → 201 `{user,token}`; `user` has no hash/token fields.
- [ ] C2 — `POST /api/auth/register` same email in different case → 409 `email_taken`.
- [ ] C3 — `POST /api/auth/register` password 9 or 1025 chars, bad email, missing name → 400 `validation_error`.
- [ ] C4 — password stored as bcrypt/scrypt/argon2 hash (check DB), never plaintext.
- [ ] C5 — `POST /api/auth/login` correct creds (email any case) → 200 `{user,token}`.
- [ ] C6 — `POST /api/auth/login` wrong password vs unknown email → both 401 `unauthenticated`, identical message.
- [ ] C7 — `POST /api/auth/login` 11th failure for one email within 60 s → 429 `rate_limited`, even with correct password, until window passes; then 200.
- [ ] C8 — `GET /api/me` valid token → 200 `{user}`; no header / garbage / expired (>24 h) token → 401 `unauthenticated`.
- [ ] C9 — `POST /api/auth/logout` → 204; same token then on `GET /api/me` → 401 `unauthenticated`.

### D. Orgs and members
- [ ] D1 — `POST /api/orgs` `{name,slug}` → 201 `{org}`; creator is `owner`.
- [ ] D2 — `POST /api/orgs` slug with uppercase/`_`/space, <3 or >40 chars → 400 `validation_error`; duplicate → 409 `slug_taken`.
- [ ] D3 — `GET /api/orgs` → 200 paginated, only caller's orgs, each with caller's `role`.
- [ ] D4 — `GET /api/orgs/{orgId}` member → 200; non-member or unknown id → 404 `not_found`.
- [ ] D5 — `GET /api/orgs/{orgId}/members` member → 200 paginated `{user,role}`; non-member → 404 `not_found`.
- [ ] D6 — `POST /api/orgs/{orgId}/members` owner `{email,role}` → 201 `{user,role}`; staff → 403 `forbidden`; non-member → 404 `not_found`.
- [ ] D7 — `POST /api/orgs/{orgId}/members` unregistered email → 404 `not_found`; already member (any role) → 409 `already_member`; bad role → 400 `validation_error`.
- [ ] D8 — `PATCH /api/orgs/{orgId}/members/{userId}` owner `{role}` → 200 `{user,role}`; target not a member → 404 `not_found`.
- [ ] D9 — `DELETE /api/orgs/{orgId}/members/{userId}` owner → 204; target not a member → 404 `not_found`.
- [ ] D10 — `PATCH`/`DELETE` members demoting or removing the only owner (incl. self) → 409 `last_owner`.

### E. Events and ticket types
- [ ] E1 — `POST /api/orgs/{orgId}/events` owner/staff valid body → 201 `{event}` status `draft`, local times + UTC `starts_at`/`ends_at`, `cover_url: null`.
- [ ] E2 — `POST /api/orgs/{orgId}/events` non-member → 404 `not_found`; unknown timezone → 400 `validation_error`.
- [ ] E3 — `POST /api/orgs/{orgId}/events` `starts_at_local=2027-03-14T02:30`, tz `America/Toronto` → 400 `invalid_local_time`.
- [ ] E4 — `POST /api/orgs/{orgId}/events` `starts_at_local=2027-11-07T01:30`, tz `America/Toronto` → 201, `starts_at=2027-11-07T05:30:00Z` (earlier occurrence).
- [ ] E5 — `POST`/`PATCH` event with `ends_at <= starts_at` → 400 `validation_error`.
- [ ] E6 — `GET /api/orgs/{orgId}/events` member → 200 all statuses; `GET .../events/{eventId}` → 200 `{event,ticket_types}` any status.
- [ ] E7 — `PATCH /api/orgs/{orgId}/events/{eventId}` one field → 200 `{event}`, only that field changed.
- [ ] E8 — `POST .../events/{eventId}/publish` zero ticket types → 409 `no_ticket_types`; ≥1 → 200 `published`; again → 200 unchanged.
- [ ] E9 — `POST .../events/{eventId}/cancel` owner → 200 `cancelled` (also for draft and already-started events); staff → 403 `forbidden`.
- [ ] E10 — on a cancelled event: `PATCH` event, `publish`, `cancel`, `POST`/`PATCH` ticket type → 409 `event_cancelled`.
- [ ] E11 — `POST .../events/{eventId}/ticket-types` valid → 201 `{ticket_type}`, `remaining = quantity`, `max_per_order` defaults to 10.
- [ ] E12 — `POST .../ticket-types` `price_cents` <0 / >100000000 / non-int; `quantity` 0 or >1000000; `max_per_order` 0 or >1000 → 400 `validation_error`.
- [ ] E13 — `PATCH .../ticket-types/{ttId}` `quantity` below sold+held → 409 `quantity_below_sold`.
- [ ] E14 — `GET /api/events` no auth → 200 published only; `?org=<slug>` filters; unknown slug → 200 empty list.
- [ ] E15 — `GET /api/events/{eventId}` published → 200 `{event,ticket_types}`; draft/cancelled/unknown → 404 `not_found`.
- [ ] E16 — `GET /api/orgs/{orgB}/events/{eventIdOfOrgA}` as org B member → 404 `not_found`.
- [ ] E17 — `POST .../cancel` on event with paid, checked-in, pending orders + waitlist → non-void tickets `void`, paid ones refunded (`refund` ledger rows + `order.refunded`), pending orders `cancelled`, waitlist emptied, `event.cancelled` fired.

### F. Orders and payments
- [ ] F1 — `POST /api/events/{eventId}/orders` `{items}` + `Idempotency-Key` → 201 `{order,tickets}` `pending`, `expires_at = now + ORDER_HOLD_SECONDS`, `remaining` drops.
- [ ] F2 — `POST /api/events/{eventId}/orders` no token → 401 `unauthenticated`; draft/cancelled/unknown event → 404 `not_found`.
- [ ] F3 — `POST .../orders` missing/empty/>255-char/non-printable `Idempotency-Key` → 400 `validation_error`.
- [ ] F4 — `POST .../orders` `ticket_type_id` of another event → 400 `validation_error`; quantity 0/negative/non-int → 400 `validation_error`.
- [ ] F5 — `POST .../orders` two lines of one type summing > `max_per_order` → 400 `max_per_order_exceeded`.
- [ ] F6 — `POST .../orders` any line > `remaining` → 409 `sold_out`, nothing held for any line.
- [ ] F7 — `POST .../orders` before `sales_start`, after `sales_end`, or after event start → 409 `sales_closed`.
- [ ] F8 — `POST .../orders` total 0 → 201 status `paid`, tickets issued, no ledger entry.
- [ ] F9 — `POST /api/orders/{orderId}/pay` `card_number=4242424242424242` → 200 `paid`, one ticket per unit, one `payment` ledger entry = total, `order.paid` fired.
- [ ] F10 — `POST /api/orders/{orderId}/pay` `4000000000000002` → 402 `payment_declined`, order stays `pending`.
- [ ] F11 — `POST /api/orders/{orderId}/pay` any other / missing card → 400 `invalid_card`.
- [ ] F12 — `POST /api/orders/{orderId}/pay` non-pending order → 409 `invalid_order_state`.
- [ ] F13 — `pay` or `cancel` after `expires_at` (before any sweeper runs) → 409 `invalid_order_state`; order then `expired`, inventory released.
- [ ] F14 — `POST /api/orders/{orderId}/cancel` own pending → 200 `cancelled`, inventory released at once; non-pending → 409 `invalid_order_state`.
- [ ] F15 — `pay`/`cancel` someone else's order: event-org owner/staff → 403 `forbidden`; anyone else → 404 `not_found`.
- [ ] F16 — `GET /api/orders/{orderId}` buyer or event-org owner/staff → 200 `{order,tickets}`; other user → 404 `not_found`.
- [ ] F17 — `GET /api/me/orders` → caller's orders only; `GET /api/me/tickets` → tickets with `holder_email` = caller email only.
- [ ] F18 — `GET /api/orgs/{orgId}/orders` owner/staff → 200 org's orders only; non-member → 404 `not_found`.
- [ ] F19 — full card number never in DB, logs or responses; only `card_last4` appears.
- [ ] F20 — ticket `code` ≥128 bits random, non-sequential; `holder_email` defaults to buyer email.

### G. Idempotency
- [ ] G1 — `POST .../orders` same key + same body → same status + same body, no new order.
- [ ] G2 — `POST .../orders` same key, lines reordered or split (`[{a,1},{a,1}]` vs `[{a,2}]`) → original response.
- [ ] G3 — `POST .../orders` same key, different body → 409 `idempotency_conflict`.
- [ ] G4 — `POST .../orders` first try with key fails (e.g. 409 `sold_out`), retry same key once possible → 201 (failed request doesn't use up the key).
- [ ] G5 — `POST .../orders` user B reuses user A's key → independent 201, new order (keys per user).
- [ ] G6 — `POST .../refunds` same `Idempotency-Key` twice → same 201 response, refunded once.

### H. Refunds and ledger
- [ ] H1 — `POST /api/orgs/{orgId}/orders/{orderId}/refunds` owner `{ticket_ids}` + key → 201 `{refund,order}`; amount = Σ ticket prices; tickets `void`; inventory released.
- [ ] H2 — `POST .../refunds` all tickets → order `refunded`; subset → `partially_refunded`.
- [ ] H3 — `POST .../refunds` staff → 403 `forbidden`; non-member → 404 `not_found`.
- [ ] H4 — `POST .../refunds` on `pending`/`cancelled`/`expired`/`refunded` order → 409 `invalid_order_state`.
- [ ] H5 — `POST .../refunds` ticket of another order → 400 `validation_error`; already void → 409 `already_refunded`; checked in → 409 `ticket_checked_in`; any failure → nothing refunded.
- [ ] H6 — each refund writes exactly one `refund` ledger entry and fires `order.refunded`.
- [ ] H7 — `GET /api/orgs/{orgId}/ledger` owner → 200 `{items,next_cursor,summary}`; staff → 403 `forbidden`; non-member → 404 `not_found`.
- [ ] H8 — `GET .../ledger` `summary` `{gross_cents,refunded_cents,net_cents}` covers whole org on every page; `net = gross − refunded`.
- [ ] H9 — ledger entries are append-only: no UPDATE/DELETE path in code or DB.

### I. Waitlist
- [ ] I1 — `POST /api/events/{eventId}/ticket-types/{ttId}/waitlist` when `remaining=0` → 201 `{position}`, starts at 1, FCFS.
- [ ] I2 — `POST .../waitlist` when `remaining>0` → 409 `not_sold_out`; joining twice → 409 `already_on_waitlist`.
- [ ] I3 — `POST .../waitlist` draft/unknown event → 404 `not_found`; started event → 409 `sales_closed`.
- [ ] I4 — `GET .../waitlist/me` → 200 `{position}`; not on list → 404 `not_found`.
- [ ] I5 — `DELETE .../waitlist` → 204, people behind move up; not on list → 404 `not_found`.
- [ ] I6 — unit released (cancel/expiry/refund) → first in line gets `pending` 1-ticket order held `ORDER_HOLD_SECONDS`, removed from list, `waitlist.promoted` fired; price 0 → order `paid`.
- [ ] I7 — promoted order expires or is cancelled → next person promoted; inventory returns to public sale only when waitlist is empty.

### J. Check-in, attendees, CSV, covers
- [ ] J1 — `POST /api/orgs/{orgId}/events/{eventId}/check-in` `{code}` valid → 200 `{ticket}` `checked_in` + `checked_in_at`; `ticket.checked_in` fired.
- [ ] J2 — `POST .../check-in` second time → 409 `already_checked_in`; void → 409 `ticket_void`; unknown code or other event's ticket → 404 `not_found`.
- [ ] J3 — `GET .../attendees` owner/staff → 200 paginated tickets with holder+status; `?q=` case-insensitive substring of name/email, `%` and `_` literal.
- [ ] J4 — `POST .../attendees/import` multipart `file` (`email,name,ticket_type`) → 200 `{imported, errors:[{row,reason}]}`; comp tickets, no order, no ledger; bad rows skipped.
- [ ] J5 — `POST .../attendees/import` needing more than `remaining` → 409 `sold_out`, nothing created.
- [ ] J6 — `POST .../attendees/import` >1,048,576 bytes or >1,000 data rows → 413 `payload_too_large`.
- [ ] J7 — `GET .../attendees.csv` → 200 `text/csv`, cols `ticket_id,email,name,ticket_type,status,checked_in_at`, every ticket in every status.
- [ ] J8 — `GET .../attendees.csv` with names starting `=`, `+`, `-`, `@`, tab, CR → neutralised (no formula injection); quotes/commas/newlines escaped.
- [ ] J9 — `PUT .../cover` PNG or JPEG (by magic bytes) → 200 `{cover_url}`; event `cover_url` set; new upload replaces old.
- [ ] J10 — `PUT .../cover` non-image named `.png` with `image/png` → 400 `unsupported_media_type`; >5,242,880 bytes → 413 `payload_too_large`.
- [ ] J11 — `GET /api/events/{eventId}/cover` published → 200 bytes with correct `Content-Type`; draft or no cover → 404 `not_found`.
- [ ] J12 — check-in / attendees / import / export / cover by non-member → 404 `not_found`.

### K. Webhooks
- [ ] K1 — `POST /api/orgs/{orgId}/webhooks` owner `{url,events}` → 201 `{webhook,secret}`; staff → 403 `forbidden`; unknown event type → 400 `validation_error`.
- [ ] K2 — `GET .../webhooks` → 200 list, no secrets; `DELETE .../webhooks/{webhookId}` → 204.
- [ ] K3 — `POST .../webhooks` url scheme not http/https → 400 `validation_error`.
- [ ] K4 — `POST .../webhooks` host resolving to loopback/private/link-local/`169.254.169.254`/IPv6 equivalents → 400 `validation_error`; re-checked at delivery (DNS rebinding) → not delivered.
- [ ] K5 — host listed in `WEBHOOK_ALLOWED_HOSTS` (exact, case-insensitive) → 201 and delivered.
- [ ] K6 — delivery body `{id,type,created_at,data}`; `id` identical on retries; no ticket codes in `data`.
- [ ] K7 — headers `X-Gatehouse-Timestamp` + `X-Gatehouse-Signature: sha256=HMAC_SHA256(secret, ts+"."+raw_body)` verify.
- [ ] K8 — receiver hanging 30 s does not slow or fail the triggering API call.
- [ ] K9 — non-2xx, redirect (not followed), or >5 s → failure; up to 5 attempts total, waits `BASE × 2^(n−1)`.
- [ ] K10 — `GET .../webhooks/{webhookId}/deliveries` → 200 list of attempts, `status_code` (null if no response), `created_at`.

### L. Concurrency (scored: correctness under load)
- [ ] L1 — oversell: `quantity=10`, 15 buyers parallel `POST /api/events/{eventId}/orders` 1 ticket each → exactly 10 × 201, 5 × 409 `sold_out`, `remaining=0`, never negative.
- [ ] L2 — oversell multi-qty: parallel orders of 3/4/5 units vs 10 → Σ held ≤ 10; losers 409 `sold_out` holding nothing.
- [ ] L3 — double pay: 10 parallel `POST /api/orders/{orderId}/pay` same order → exactly 1 × 200, rest 409 `invalid_order_state`; one ledger entry; tickets issued once; one `order.paid`.
- [ ] L4 — double check-in: 10 parallel `POST .../check-in` same code → exactly 1 × 200, rest 409 `already_checked_in`.
- [ ] L5 — idempotency race: 10 parallel `POST .../orders` same key+body → exactly one order in DB; all responses 201 with the same order id.
- [ ] L6 — refund race: parallel `POST .../refunds` same tickets (same or different keys) → refunded once, one ledger entry, losers 409 `already_refunded` or replayed response.
- [ ] L7 — pay vs cancel vs expiry race on one order → exactly one terminal outcome; inventory and ledger consistent.
- [ ] L8 — last-owner race: two owners `PATCH /api/orgs/{orgId}/members/{userId}` each other to staff at once → one 200, one 409 `last_owner`; ≥1 owner remains.
- [ ] L9 — ledger balance: after concurrent buy/pay/refund/event-cancel storm, `GET .../ledger` → `gross_cents` = Σ totals of all orders ever paid; `refunded_cents` = Σ prices of tickets voided by refund or event cancel; `net = gross − refunded`.
- [ ] L10 — waitlist race: concurrent releases → each released unit promotes exactly one person; no double promotion, no oversell.
- [ ] L11 — webhook exactly-once: concurrent triggers + app restart mid-retry → exactly one logical delivery (same `id`) per subscribed webhook.

### M. Security and submission
- [ ] M1 — no passwords, tokens, webhook secrets or card numbers in logs or in responses where not specified.
- [ ] M2 — `README.md` (architecture, how to run tests, known limitations), `HARNESS.md`, `DECISIONS.md` at repo root.
- [ ] M3 — repo public, first commit after 10:45 AM, final push before 7:00 PM, link emailed.

---

## NICE-TO-HAVE
- [ ] N1 — p95 < 500 ms at 50 concurrent clients on `GET /api/events`, `GET /api/events/{id}`, `GET /api/orders/{id}`, `GET /api/orgs/{orgId}/orders`, `GET .../attendees`, `GET .../ledger`, `POST .../orders` (100 events, 10k tickets, 5k ledger rows, default `limit`).
- [ ] N2 — seed script for the N1 dataset plus a p95 measurement.
- [ ] N3 — early final commit (speed points; only counts at ≥80% hidden tests).

## OUT OF SCOPE
- Frontend / UI of any kind.
- Real payment processor or card validation beyond the two mock cards.
- Deleting events (cancel only), orgs or users.
- Sending email, password reset, email verification.
- Behaviour the spec does not define: decide, record in `DECISIONS.md`, don't over-build.

## Security rules

- [x] 1. Cross-tenant access returns 404, forbidden members get 403, and errors follow 401 → 404 → 403 → 400 → 409. Evidence: `applies 401, 404, 403 and 400 in order without crossing org boundaries`; `enforces auth, tenant and owner precedence before validating refunds and ledger queries`; `keeps a declined order pending and rejects invalid cards with 400`; `rejects malformed bodies on every write route and invalid inputs on routes without bodies`.
- [x] 2. IDs are opaque; ticket codes are non-sequential and generated with at least 128 bits of randomness. Evidence: `issues distinct opaque IDs and ticket codes with at least 128 bits of random-byte capacity`; source review confirms `node:crypto` random bytes in `src/ids.ts`.
- [x] 3. Scrypt-only storage, 10–1024 character passwords, uniform login failure, per-email 429 beyond ten failed attempts in 60 seconds, 24-hour token expiry, logout revocation, and no credentials inside user objects. Evidence: `stores scrypt hashes, enforces password bounds, expires sessions and resets the login window`; `login failure message is identical for unknown and known emails`; `rate limits after 10 failures even with the right password`; `registers, reads /me, logs out`.
- [ ] 4. Only `card_last4` is stored; logs omit full cards, passwords, tokens and webhook secrets; config comes from the environment with no hardcoded credentials. Evidence for storage, logs and app configuration: `keeps passwords, tokens, webhook secrets and full cards out of logs and stores only card_last4`. The required bare-Compose startup retains its documented internal-only database credential default, so the literal no-hardcoded-credentials clause is not met.
- [x] 5. HTTP(S) only; resolve and block unsafe targets at registration and delivery except exact case-insensitive allowed hosts; no redirects; asynchronous five-second deadline, at most five attempts with exponential backoff and one logical delivery; raw-body HMAC; no ticket codes; secret only on creation. Evidence: `validates malformed URLs and event lists`; `rejects private IPs and hostnames without an exact allow-list match`; `rejects a blocked answer even when the first answer is public`; `rechecks target policy at delivery and records no response for a blocked target`; `matches exactly, ignoring case and IPv6 brackets`; `records a redirect as failure and only retries the original URL`; `dispatches asynchronously, aborts after five seconds and stops after five attempts for one event`; `signs exact UTF-8 bytes and records exponential retries in the paginated history`; `recovers a persisted lease only after expiry and delivers once with two dispatchers`; `allows only one of ten staff scans and emits one webhook without the code`; `returns the signing secret only at creation and paginates the webhook list`.
- [x] 6. Attendee search treats `%` and `_` literally; SQL binds user input. Evidence: `paginates literal case-insensitive name and email matches for staff`; `rg -n '\$\{' src` review found only fixed SQL fragments or internal column choices interpolated, not request values.
- [x] 7. CSV export neutralizes formulas, cover types come from PNG/JPEG bytes, and CSV over 1 MiB or 1,000 rows and covers over 5 MiB return 413. Evidence: `exports 10,000 tickets in every status, escapes spreadsheet formulas and omits codes`; `rejects bad CSV and enforces upload byte and data-row limits`; `serves only published covers and allows staff to upload and replace byte-sniffed images`; `accepts exactly 5 MiB and rejects larger files with 413`.
- [x] 8. Malformed JSON, wrong types and huge strings return 4xx, not 500. Evidence: `rejects malformed bodies on every write route and invalid inputs on routes without bodies`; `rejects missing multipart files, malformed uploads and non-image bytes`.
