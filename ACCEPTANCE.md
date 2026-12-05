# Gatehouse — Acceptance checklist

Source: `SPEC.md` and Addendum A (`Teams`). Owner: spec-guard. Nothing is done until its line is ticked with evidence (test name or command output).
Format: `ID` — route — input → expected status + error code. Error body is always `{"error":{"code","message"}}`.
Precedence when several problems apply: 401 → 404 → 403 → 400 → 409. Cross-tenant is always 404, never 403.

Ambiguities resolved (simplest reading; copy into `DECISIONS.md`):
- "Member" = owner or staff of that org. Non-member on any `/api/orgs/{orgId}/...` route → 404 `not_found`.
- Unauthenticated on an authenticated route → 401 before any lookup.
- Unknown JSON fields are ignored; wrong types / missing required fields → 400 `validation_error`.
- "Any org member" for team reads means both org owners and org staff.
- Team membership is independent from org role: an org owner remains an owner even if they belong to teams, and a staff member may belong to multiple teams.
- Root team is level 1. Descendants add one level; a team with no parent is a root team.
- "A lead can add users who are already in a team of that subtree" means the lead may add a user to a managed team only when that user already has at least one membership in the subtree (including a different team in it); the lead can set the new role to `lead` or `member`.
- Team/member list pagination follows the original pagination rules: 50 by default, 100 maximum, oldest first, cursor errors as `validation_error`.
- "Events they cover" are filtered by the full team subtree; events with `team_id: null` remain visible to all org staff, but nobody leads an unteamed event.
- `team_id` is returned on every event object, as `null` when the event is not assigned to a team.

---

## MUST-HAVE

### A. Runtime contract and ops
- [x] A1 — `docker compose up` from a clean checkout (no `.env`, no manual steps) → all services start. Evidence: lead report t112 — clean-start completed.
- [x] A2 — `GET /api/health` → 200 `{"status":"ok"}` within 60 s of `docker compose up`, on `localhost:8080`. Evidence: lead report t112 — health in 12.2 s.
- [x] A3 — create user+org+event+paid order, `docker compose restart` → all data still returned by GET routes. Evidence: lead report t112 — restart retained data.
- [x] A4 — `docker compose down -v` then `up` → empty state (previously registered email registers again → 201). Evidence: lead report t112 — down -v reset verified.
- [x] A5 — `docker-compose.yml` sets `ORDER_HOLD_SECONDS=600`, `WEBHOOK_RETRY_BASE_SECONDS=2`, `WEBHOOK_ALLOWED_HOSTS=` and the app reads all three (changing them changes behaviour). Evidence: `loads all three operational settings from the environment`; `releases inventory after the hold and refuses to pay or cancel the expired order`; `signs exact UTF-8 bytes and records exponential retries in the paginated history`.
- [x] A6 — every non-2xx response on every route → body `{"error":{"code":<spec code>,"message":<string>}}`, `Content-Type: application/json`. Evidence: `returns JSON error envelopes and JSON content types across representative error statuses`; `rejects malformed bodies on every write route and invalid inputs on routes without bodies`.
- [x] A7 — all timestamps in responses → UTC ISO 8601 ending in `Z`; all money fields integer cents. Evidence: `keeps response timestamps in UTC and money values as integer cents`; `creates a pending order, pays it, issues tickets and one ledger entry`; `merges event edits, recomputes UTC for a timezone change, and handles DST`.
- [x] A8 — IDs are opaque, non-sequential (random/UUID); guessing a neighbour ID → 404 `not_found`. Evidence: `issues distinct opaque IDs and ticket codes with at least 128 bits of random-byte capacity`; `rejects a modified opaque event ID as not found`.
- [x] A9 — malformed JSON body on any POST/PATCH → 400 `validation_error` (after 401/404/403 checks), never 500. Evidence: `rejects malformed bodies on every write route and invalid inputs on routes without bodies`; `checks auth and nested ownership before validating either valid JSON or malformed syntax`.
- [x] A10 — wrong types, huge strings (1 MB field), unexpected fields, arrays where objects expected → 4xx, never 500, app keeps running. Evidence: `rejects arrays and oversized JSON fields without taking the server down`; `rejects malformed bodies on every write route and invalid inputs on routes without bodies`.
- [x] A11 — no hardcoded credentials in repo; config only via env in `docker-compose.yml`. **Exception (owner decision):** `docker-compose.yml` keeps an internal-only default database password (`POSTGRES_PASSWORD:-gatehouse-local-only`), because a bare `docker compose up` must start everything; the db publishes no port. See DECISIONS.md "Database credentials". No credential in `src/`.

### B. Pagination (every list route)
- [x] B1 — any list route, no params → 200 `{items:[...], next_cursor}`, default 50 items, oldest first. Evidence: `paginates the public event list oldest-first, defaults to 50 and caps limits at 100`; `paginates oldest first and scopes public results to published events and the requested slug`; `paginates /me/orders oldest first`.
- [x] B2 — `?limit=500` → 200, treated as 100. Evidence: `paginates the public event list oldest-first, defaults to 50 and caps limits at 100`.
- [x] B3 — `?limit=0`, `?limit=-1`, `?limit=abc` → 400 `validation_error`. Evidence: `paginates the public event list oldest-first, defaults to 50 and caps limits at 100`; `rejects malformed bodies on every write route and invalid inputs on routes without bodies`.
- [x] B4 — `?cursor=<forged/garbage>` → 400 `validation_error`. Evidence: `paginates the public event list oldest-first, defaults to 50 and caps limits at 100`; `paginates oldest first and scopes public results to published events and the requested slug`.
- [x] B5 — following `next_cursor` to the end → every item exactly once, last page `next_cursor: null`. Evidence: `paginates the public event list oldest-first, defaults to 50 and caps limits at 100`; `paginates only the caller's orgs and includes their role in each`; `returns the signing secret only at creation and paginates the webhook list`.

### C. Auth
- [x] C1 — `POST /api/auth/register` `{email,password(10–1024),name}` → 201 `{user,token}`; `user` has no hash/token fields. Evidence: `registers, reads /me, logs out`; `stores scrypt hashes, enforces password bounds, expires sessions and resets the login window`.
- [x] C2 — `POST /api/auth/register` same email in different case → 409 `email_taken`. Evidence: `rejects duplicate email case-insensitively`.
- [x] C3 — `POST /api/auth/register` password 9 or 1025 chars, bad email, missing name → 400 `validation_error`. Evidence: `stores scrypt hashes, enforces password bounds, expires sessions and resets the login window`; `rejects malformed bodies on every write route and invalid inputs on routes without bodies`.
- [x] C4 — password stored as bcrypt/scrypt/argon2 hash (check DB), never plaintext. Evidence: `stores scrypt hashes, enforces password bounds, expires sessions and resets the login window`.
- [x] C5 — `POST /api/auth/login` correct creds (email any case) → 200 `{user,token}`. Evidence: `stores scrypt hashes, enforces password bounds, expires sessions and resets the login window`.
- [x] C6 — `POST /api/auth/login` wrong password vs unknown email → both 401 `unauthenticated`, identical message. Evidence: `login failure message is identical for unknown and known emails`.
- [x] C7 — `POST /api/auth/login` 11th failure for one email within 60 s → 429 `rate_limited`, even with correct password, until window passes; then 200. Evidence: `rate limits after 10 failures even with the right password`; `stores scrypt hashes, enforces password bounds, expires sessions and resets the login window`.
- [x] C8 — `GET /api/me` valid token → 200 `{user}`; no header / garbage / expired (>24 h) token → 401 `unauthenticated`. Evidence: `registers, reads /me, logs out`; `stores scrypt hashes, enforces password bounds, expires sessions and resets the login window`.
- [x] C9 — `POST /api/auth/logout` → 204; same token then on `GET /api/me` → 401 `unauthenticated`. Evidence: `registers, reads /me, logs out`.

### D. Orgs and members
- [x] D1 — `POST /api/orgs` `{name,slug}` → 201 `{org}`; creator is `owner`. Evidence: `creates an org with the creator as owner`.
- [x] D2 — `POST /api/orgs` slug with uppercase/`_`/space, <3 or >40 chars → 400 `validation_error`; duplicate → 409 `slug_taken`. Evidence: `rejects invalid org input and concurrent duplicate slugs`.
- [x] D3 — `GET /api/orgs` → 200 paginated, only caller's orgs, each with caller's `role`. Evidence: `paginates only the caller's orgs and includes their role in each`.
- [x] D4 — `GET /api/orgs/{orgId}` member → 200; non-member or unknown id → 404 `not_found`. Evidence: `applies 401, 404, 403 and 400 in order without crossing org boundaries`.
- [x] D5 — `GET /api/orgs/{orgId}/members` member → 200 paginated `{user,role}`; non-member → 404 `not_found`. Evidence: `adds, lists, promotes and removes a member`; `applies 401, 404, 403 and 400 in order without crossing org boundaries`.
- [x] D6 — `POST /api/orgs/{orgId}/members` owner `{email,role}` → 201 `{user,role}`; staff → 403 `forbidden`; non-member → 404 `not_found`. Evidence: `adds, lists, promotes and removes a member`; `applies 401, 404, 403 and 400 in order without crossing org boundaries`.
- [x] D7 — `POST /api/orgs/{orgId}/members` unregistered email → 404 `not_found`; already member (any role) → 409 `already_member`; bad role → 400 `validation_error`. Evidence: `rejects unknown emails, invalid roles and duplicate memberships`.
- [x] D8 — `PATCH /api/orgs/{orgId}/members/{userId}` owner `{role}` → 200 `{user,role}`; target not a member → 404 `not_found`. Evidence: `adds, lists, promotes and removes a member`.
- [x] D9 — `DELETE /api/orgs/{orgId}/members/{userId}` owner → 204; target not a member → 404 `not_found`. Evidence: `adds, lists, promotes and removes a member`.
- [x] D10 — `PATCH`/`DELETE` members demoting or removing the only owner (incl. self) → 409 `last_owner`. Evidence: `cannot remove or demote the only owner`; `allows only one of two owners to demote the other concurrently`.

### E. Events and ticket types
- [x] E1 — `POST /api/orgs/{orgId}/events` owner/staff valid body → 201 `{event}` status `draft`, local times + UTC `starts_at`/`ends_at`, `cover_url: null`. Evidence: `lets staff create a draft, add a ticket type and publish it once`.
- [x] E2 — `POST /api/orgs/{orgId}/events` non-member → 404 `not_found`; unknown timezone → 400 `validation_error`. Evidence: `checks auth and nested ownership before validating either valid JSON or malformed syntax`; `merges event edits, recomputes UTC for a timezone change, and handles DST`.
- [x] E3 — `POST /api/orgs/{orgId}/events` `starts_at_local=2027-03-14T02:30`, tz `America/Toronto` → 400 `invalid_local_time`. Evidence: `merges event edits, recomputes UTC for a timezone change, and handles DST`.
- [x] E4 — `POST /api/orgs/{orgId}/events` `starts_at_local=2027-11-07T01:30`, tz `America/Toronto` → 201, `starts_at=2027-11-07T05:30:00Z` (earlier occurrence). Evidence: `merges event edits, recomputes UTC for a timezone change, and handles DST`.
- [x] E5 — `POST`/`PATCH` event with `ends_at <= starts_at` → 400 `validation_error`. Evidence: `merges event edits, recomputes UTC for a timezone change, and handles DST`.
- [x] E6 — `GET /api/orgs/{orgId}/events` member → 200 all statuses; `GET .../events/{eventId}` → 200 `{event,ticket_types}` any status. Evidence: `checks cancelled state after input validation and keeps cancelled events private`; `lets staff create a draft, add a ticket type and publish it once`.
- [x] E7 — `PATCH /api/orgs/{orgId}/events/{eventId}` one field → 200 `{event}`, only that field changed. Evidence: `merges event edits, recomputes UTC for a timezone change, and handles DST`.
- [x] E8 — `POST .../events/{eventId}/publish` zero ticket types → 409 `no_ticket_types`; ≥1 → 200 `published`; again → 200 unchanged. Evidence: `lets staff create a draft, add a ticket type and publish it once`.
- [x] E9 — `POST .../events/{eventId}/cancel` owner → 200 `cancelled` (also for draft and already-started events); staff → 403 `forbidden`. Evidence: `cancels draft and started events with tenant and owner precedence`.
- [x] E10 — on a cancelled event: `PATCH` event, `publish`, `cancel`, `POST`/`PATCH` ticket type → 409 `event_cancelled`. Evidence: `checks cancelled state after input validation and keeps cancelled events private`; `cancels draft and started events with tenant and owner precedence`.
- [x] E11 — `POST .../events/{eventId}/ticket-types` valid → 201 `{ticket_type}`, `remaining = quantity`, `max_per_order` defaults to 10. Evidence: `lets staff create a draft, add a ticket type and publish it once`.
- [x] E12 — `POST .../ticket-types` `price_cents` <0 / >100000000 / non-int; `quantity` 0 or >1000000; `max_per_order` 0 or >1000 → 400 `validation_error`. Evidence: `validates merged sales windows and won't lower capacity below sold and live holds`.
- [x] E13 — `PATCH .../ticket-types/{ttId}` `quantity` below sold+held → 409 `quantity_below_sold`. Evidence: `validates merged sales windows and won't lower capacity below sold and live holds`.
- [x] E14 — `GET /api/events` no auth → 200 published only; `?org=<slug>` filters; unknown slug → 200 empty list. Evidence: `paginates oldest first and scopes public results to published events and the requested slug`.
- [x] E15 — `GET /api/events/{eventId}` published → 200 `{event,ticket_types}`; draft/cancelled/unknown → 404 `not_found`. Evidence: `paginates oldest first and scopes public results to published events and the requested slug`; `checks cancelled state after input validation and keeps cancelled events private`.
- [x] E16 — `GET /api/orgs/{orgB}/events/{eventIdOfOrgA}` as org B member → 404 `not_found`. Evidence: `checks auth and nested ownership before validating either valid JSON or malformed syntax`.
- [x] E17 — `POST .../cancel` on event with paid, checked-in, pending orders + waitlist → non-void tickets `void`, paid ones refunded (`refund` ledger rows + `order.refunded`), pending orders `cancelled`, waitlist emptied, `event.cancelled` fired. Evidence: `cancels the entire event without double-refunding or promoting its waitlist`.

### F. Orders and payments
- [x] F1 — `POST /api/events/{eventId}/orders` `{items}` + `Idempotency-Key` → 201 `{order,tickets}` `pending`, `expires_at = now + ORDER_HOLD_SECONDS`, `remaining` drops. Evidence: `creates a pending order, pays it, issues tickets and one ledger entry`; `releases inventory after the hold and refuses to pay or cancel the expired order`.
- [x] F2 — `POST /api/events/{eventId}/orders` no token → 401 `unauthenticated`; draft/cancelled/unknown event → 404 `not_found`. Evidence: `orders 401 before 404 before 400, and 404s unpublished events`.
- [x] F3 — `POST .../orders` missing/empty/>255-char/non-printable `Idempotency-Key` → 400 `validation_error`. Evidence: `sums lines per type against max_per_order and rejects bad input with 400`.
- [x] F4 — `POST .../orders` `ticket_type_id` of another event → 400 `validation_error`; quantity 0/negative/non-int → 400 `validation_error`. Evidence: `sums lines per type against max_per_order and rejects bad input with 400`.
- [x] F5 — `POST .../orders` two lines of one type summing > `max_per_order` → 400 `max_per_order_exceeded`. Evidence: `sums lines per type against max_per_order and rejects bad input with 400`.
- [x] F6 — `POST .../orders` any line > `remaining` → 409 `sold_out`, nothing held for any line. Evidence: `is all-or-nothing across lines when one is sold out`.
- [x] F7 — `POST .../orders` before `sales_start`, after `sales_end`, or after event start → 409 `sales_closed`. Evidence: `returns 409 sales_closed outside the sales window`.
- [x] F8 — `POST .../orders` total 0 → 201 status `paid`, tickets issued, no ledger entry. Evidence: `marks a free order paid immediately without a ledger entry`.
- [x] F9 — `POST /api/orders/{orderId}/pay` `card_number=4242424242424242` → 200 `paid`, one ticket per unit, one `payment` ledger entry = total, `order.paid` fired. Evidence: `creates a pending order, pays it, issues tickets and one ledger entry`.
- [x] F10 — `POST /api/orders/{orderId}/pay` `4000000000000002` → 402 `payment_declined`, order stays `pending`. Evidence: `keeps a declined order pending and rejects invalid cards with 400`.
- [x] F11 — `POST /api/orders/{orderId}/pay` any other / missing card → 400 `invalid_card`. Evidence: `keeps a declined order pending and rejects invalid cards with 400`.
- [x] F12 — `POST /api/orders/{orderId}/pay` non-pending order → 409 `invalid_order_state`. Evidence: `keeps a declined order pending and rejects invalid cards with 400`.
- [x] F13 — `pay` or `cancel` after `expires_at` (before any sweeper runs) → 409 `invalid_order_state`; order then `expired`, inventory released. Evidence: `releases inventory after the hold and refuses to pay or cancel the expired order`.
- [x] F14 — `POST /api/orders/{orderId}/cancel` own pending → 200 `cancelled`, inventory released at once; non-pending → 409 `invalid_order_state`. Evidence: `cancels a pending order, releasing inventory, and refuses to cancel twice`.
- [x] F15 — `pay`/`cancel` someone else's order: event-org owner/staff → 403 `forbidden`; anyone else → 404 `not_found`. Evidence: `404s strangers, 403s org staff paying a buyer's order, and lets staff view it without codes`.
- [x] F16 — `GET /api/orders/{orderId}` buyer or event-org owner/staff → 200 `{order,tickets}`; other user → 404 `not_found`. Evidence: `404s strangers, 403s org staff paying a buyer's order, and lets staff view it without codes`.
- [x] F17 — `GET /api/me/orders` → caller's orders only; `GET /api/me/tickets` → tickets with `holder_email` = caller email only. Evidence: `paginates /me/orders oldest first`; `creates a pending order, pays it, issues tickets and one ledger entry`.
- [x] F18 — `GET /api/orgs/{orgId}/orders` owner/staff → 200 org's orders only; non-member → 404 `not_found`. Evidence: `404s strangers, 403s org staff paying a buyer's order, and lets staff view it without codes`.
- [x] F19 — full card number never in DB, logs or responses; only `card_last4` appears. Evidence: `keeps passwords, tokens, webhook secrets and full cards out of logs and stores only card_last4`; `creates a pending order, pays it, issues tickets and one ledger entry`.
- [x] F20 — ticket `code` ≥128 bits random, non-sequential; `holder_email` defaults to buyer email. Evidence: `issues distinct opaque IDs and ticket codes with at least 128 bits of random-byte capacity`; `creates a pending order, pays it, issues tickets and one ledger entry`.

### G. Idempotency
- [x] G1 — `POST .../orders` same key + same body → same status + same body, no new order. Evidence: `replays the same response, treats split and reordered lines as the same body, 409s a different body`.
- [x] G2 — `POST .../orders` same key, lines reordered or split (`[{a,1},{a,1}]` vs `[{a,2}]`) → original response. Evidence: `replays the same response, treats split and reordered lines as the same body, 409s a different body`.
- [x] G3 — `POST .../orders` same key, different body → 409 `idempotency_conflict`. Evidence: `replays the same response, treats split and reordered lines as the same body, 409s a different body`.
- [x] G4 — `POST .../orders` first try with key fails (e.g. 409 `sold_out`), retry same key once possible → 201 (failed request doesn't use up the key). Evidence: `does not burn the key when the request fails`.
- [x] G5 — `POST .../orders` user B reuses user A's key → independent 201, new order (keys per user). Evidence: `replays the same response, treats split and reordered lines as the same body, 409s a different body`.
- [x] G6 — `POST .../refunds` same `Idempotency-Key` twice → same 201 response, refunded once. Evidence: `replays ten concurrent requests as one refund and rejects changed payloads`.

### H. Refunds and ledger
- [x] H1 — `POST /api/orgs/{orgId}/orders/{orderId}/refunds` owner `{ticket_ids}` + key → 201 `{refund,order}`; amount = Σ ticket prices; tickets `void`; inventory released. Evidence: `refunds nothing if any ticket fails and does not consume the failed key`; `balances the whole ledger during concurrent purchases and refunds, independently of pagination`.
- [x] H2 — `POST .../refunds` all tickets → order `refunded`; subset → `partially_refunded`. Evidence: `balances the whole ledger during concurrent purchases and refunds, independently of pagination`.
- [x] H3 — `POST .../refunds` staff → 403 `forbidden`; non-member → 404 `not_found`. Evidence: `enforces auth, tenant and owner precedence before validating refunds and ledger queries`.
- [x] H4 — `POST .../refunds` on `pending`/`cancelled`/`expired`/`refunded` order → 409 `invalid_order_state`. Evidence: `replays ten concurrent requests as one refund and rejects changed payloads`; `enforces auth, tenant and owner precedence before validating refunds and ledger queries`.
- [x] H5 — `POST .../refunds` ticket of another order → 400 `validation_error`; already void → 409 `already_refunded`; checked in → 409 `ticket_checked_in`; any failure → nothing refunded. Evidence: `refunds nothing if any ticket fails and does not consume the failed key`.
- [x] H6 — each refund writes exactly one `refund` ledger entry and fires `order.refunded`. Evidence: `replays ten concurrent requests as one refund and rejects changed payloads`; `balances the whole ledger during concurrent purchases and refunds, independently of pagination`.
- [x] H7 — `GET /api/orgs/{orgId}/ledger` owner → 200 `{items,next_cursor,summary}`; staff → 403 `forbidden`; non-member → 404 `not_found`. Evidence: `enforces auth, tenant and owner precedence before validating refunds and ledger queries`.
- [x] H8 — `GET .../ledger` `summary` `{gross_cents,refunded_cents,net_cents}` covers whole org on every page; `net = gross − refunded`. Evidence: `balances the whole ledger during concurrent purchases and refunds, independently of pagination`.
- [x] H9 — ledger entries are append-only: no UPDATE/DELETE path in code or DB. Evidence: `keeps ledger write paths append-only`.

### I. Waitlist
- [x] I1 — `POST /api/events/{eventId}/ticket-types/{ttId}/waitlist` when `remaining=0` → 201 `{position}`, starts at 1, FCFS. Evidence: `ranks by arrival, shifts after leave and promotes the next user on buyer cancel and expiry`.
- [x] I2 — `POST .../waitlist` when `remaining>0` → 409 `not_sold_out`; joining twice → 409 `already_on_waitlist`. Evidence: `rejects joining unsold, unpublished, mismatched and unauthenticated requests`.
- [x] I3 — `POST .../waitlist` draft/unknown event → 404 `not_found`; started event → 409 `sales_closed`. Evidence: `rejects joining unsold, unpublished, mismatched and unauthenticated requests`.
- [x] I4 — `GET .../waitlist/me` → 200 `{position}`; not on list → 404 `not_found`. Evidence: `ranks by arrival, shifts after leave and promotes the next user on buyer cancel and expiry`.
- [x] I5 — `DELETE .../waitlist` → 204, people behind move up; not on list → 404 `not_found`. Evidence: `ranks by arrival, shifts after leave and promotes the next user on buyer cancel and expiry`.
- [x] I6 — unit released (cancel/expiry/refund) → first in line gets `pending` 1-ticket order held `ORDER_HOLD_SECONDS`, removed from list, `waitlist.promoted` fired; price 0 → order `paid`. Evidence: `promotes one waitlisted user per refunded unit and issues free promoted tickets`; `ranks by arrival, shifts after leave and promotes the next user on buyer cancel and expiry`.
- [x] I7 — promoted order expires or is cancelled → next person promoted; inventory returns to public sale only when waitlist is empty. Evidence: `ranks by arrival, shifts after leave and promotes the next user on buyer cancel and expiry`.

### J. Check-in, attendees, CSV, covers
- [x] J1 — `POST /api/orgs/{orgId}/events/{eventId}/check-in` `{code}` valid → 200 `{ticket}` `checked_in` + `checked_in_at`; `ticket.checked_in` fired. Evidence: `allows only one of ten staff scans and emits one webhook without the code`.
- [x] J2 — `POST .../check-in` second time → 409 `already_checked_in`; void → 409 `ticket_void`; unknown code or other event's ticket → 404 `not_found`. Evidence: `returns 404 for unknown and other-event codes and 409 for a void ticket`.
- [x] J3 — `GET .../attendees` owner/staff → 200 paginated tickets with holder+status; `?q=` case-insensitive substring of name/email, `%` and `_` literal. Evidence: `paginates literal case-insensitive name and email matches for staff`.
- [x] J4 — `POST .../attendees/import` multipart `file` (`email,name,ticket_type`) → 200 `{imported, errors:[{row,reason}]}`; comp tickets, no order, no ledger; bad rows skipped. Evidence: `imports complimentary tickets and reports invalid rows using data row numbers`.
- [x] J5 — `POST .../attendees/import` needing more than `remaining` → 409 `sold_out`, nothing created. Evidence: `rejects an entire import if any type lacks inventory and serializes competing imports`.
- [x] J6 — `POST .../attendees/import` >1,048,576 bytes or >1,000 data rows → 413 `payload_too_large`. Evidence: `rejects bad CSV and enforces upload byte and data-row limits`.
- [x] J7 — `GET .../attendees.csv` → 200 `text/csv`, cols `ticket_id,email,name,ticket_type,status,checked_in_at`, every ticket in every status. Evidence: `exports 10,000 tickets in every status, escapes spreadsheet formulas and omits codes`.
- [x] J8 — `GET .../attendees.csv` with names starting `=`, `+`, `-`, `@`, tab, CR → neutralised (no formula injection); quotes/commas/newlines escaped. Evidence: `exports 10,000 tickets in every status, escapes spreadsheet formulas and omits codes`; `protects every string formula prefix, including quoted values`.
- [x] J9 — `PUT .../cover` PNG or JPEG (by magic bytes) → 200 `{cover_url}`; event `cover_url` set; new upload replaces old. Evidence: `serves only published covers and allows staff to upload and replace byte-sniffed images`.
- [x] J10 — `PUT .../cover` non-image named `.png` with `image/png` → 400 `unsupported_media_type`; >5,242,880 bytes → 413 `payload_too_large`. Evidence: `rejects missing multipart files, malformed uploads and non-image bytes`; `accepts exactly 5 MiB and rejects larger files with 413`.
- [x] J11 — `GET /api/events/{eventId}/cover` published → 200 bytes with correct `Content-Type`; draft or no cover → 404 `not_found`. Evidence: `serves only published covers and allows staff to upload and replace byte-sniffed images`.
- [x] J12 — check-in / attendees / import / export / cover by non-member → 404 `not_found`. Evidence: `checks user, membership and nested ownership before validating the code`; `returns 401 or tenant-safe 404 before parsing list queries or uploads`; `returns 401 or tenant-safe 404 before parsing uploads`.

### K. Webhooks
- [x] K1 — `POST /api/orgs/{orgId}/webhooks` owner `{url,events}` → 201 `{webhook,secret}`; staff → 403 `forbidden`; unknown event type → 400 `validation_error`. Evidence: `returns the signing secret only at creation and paginates the webhook list`; `validates malformed URLs and event lists`.
- [x] K2 — `GET .../webhooks` → 200 list, no secrets; `DELETE .../webhooks/{webhookId}` → 204. Evidence: `returns the signing secret only at creation and paginates the webhook list`; `stops pending retries after deletion`.
- [x] K3 — `POST .../webhooks` url scheme not http/https → 400 `validation_error`. Evidence: `validates malformed URLs and event lists`.
- [x] K4 — `POST .../webhooks` host resolving to loopback/private/link-local/`169.254.169.254`/IPv6 equivalents → 400 `validation_error`; re-checked at delivery (DNS rebinding) → not delivered. Evidence: `rejects private IPs and hostnames without an exact allow-list match`; `rejects a blocked answer even when the first answer is public`; `rechecks target policy at delivery and records no response for a blocked target`.
- [x] K5 — host listed in `WEBHOOK_ALLOWED_HOSTS` (exact, case-insensitive) → 201 and delivered. Evidence: `matches exactly, ignoring case and IPv6 brackets`; `dispatches asynchronously, aborts after five seconds and stops after five attempts for one event`.
- [x] K6 — delivery body `{id,type,created_at,data}`; `id` identical on retries; no ticket codes in `data`. Evidence: `signs exact UTF-8 bytes and records exponential retries in the paginated history`; `allows only one of ten staff scans and emits one webhook without the code`.
- [x] K7 — headers `X-Gatehouse-Timestamp` + `X-Gatehouse-Signature: sha256=HMAC_SHA256(secret, ts+"."+raw_body)` verify. Evidence: `signs exact UTF-8 bytes and records exponential retries in the paginated history`.
- [x] K8 — a slow webhook receiver does not block triggering API calls or other deliveries. Evidence: `dispatches asynchronously, aborts after five seconds and stops after five attempts for one event`; `delivers a newly due job while an earlier receiver is still responding`.
- [x] K9 — non-2xx, redirect (not followed), or >5 s → failure; up to 5 attempts total, waits `BASE × 2^(n−1)`. Evidence: `records a redirect as failure and only retries the original URL`; `dispatches asynchronously, aborts after five seconds and stops after five attempts for one event`; `signs exact UTF-8 bytes and records exponential retries in the paginated history`.
- [x] K10 — `GET .../webhooks/{webhookId}/deliveries` → 200 list of attempts, `status_code` (null if no response), `created_at`. Evidence: `signs exact UTF-8 bytes and records exponential retries in the paginated history`.

### L. Concurrency (scored: correctness under load)
- [x] L1 — oversell: `quantity=10`, 15 buyers parallel `POST /api/events/{eventId}/orders` 1 ticket each → exactly 10 × 201, 5 × 409 `sold_out`, `remaining=0`, never negative. Evidence: `15 buyers of 1 against quantity 10: exactly 10 succeed`.
- [x] L2 — oversell multi-qty: parallel orders of 3/4/5 units vs 10 → Σ held ≤ 10; losers 409 `sold_out` holding nothing. Evidence: `50 buyers of 2 against quantity 25: never oversells`.
- [x] L3 — double pay: 10 parallel `POST /api/orders/{orderId}/pay` same order → exactly 1 × 200, rest 409 `invalid_order_state`; one ledger entry; tickets issued once; one `order.paid`. Evidence: `pay fired 10 times charges once and issues tickets once`.
- [x] L4 — double check-in: 10 parallel `POST .../check-in` same code → exactly 1 × 200, rest 409 `already_checked_in`. Evidence: `allows only one of ten staff scans and emits one webhook without the code`.
- [x] L5 — idempotency race: 10 parallel `POST .../orders` same key+body → exactly one order in DB; all responses 201 with the same order id. Evidence: `the same Idempotency-Key fired 10 times creates one order`.
- [x] L6 — refund race: parallel `POST .../refunds` same tickets (same or different keys) → refunded once, one ledger entry, losers 409 `already_refunded` or replayed response. Evidence: `replays ten concurrent requests as one refund and rejects changed payloads`.
- [x] L7 — pay vs cancel vs expiry race on one order → exactly one terminal outcome; inventory and ledger consistent. Evidence: `settles concurrent pay/cancel requests at most once around order expiry` (both 409 is valid if the hold lapses first).
- [x] L8 — last-owner race: two owners `PATCH /api/orgs/{orgId}/members/{userId}` each other to staff at once → one 200, one 409 `last_owner`; ≥1 owner remains. Evidence: `allows only one of two owners to demote the other concurrently`.
- [x] L9 — ledger balance: after concurrent buy/pay/refund/event-cancel storm, `GET .../ledger` → `gross_cents` = Σ totals of all orders ever paid; `refunded_cents` = Σ prices of tickets voided by refund or event cancel; `net = gross − refunded`. Evidence: `balances the whole ledger during concurrent purchases and refunds, independently of pagination`; `balances the ledger when payment and refund race event cancellation`.
- [x] L10 — waitlist race: concurrent releases → each released unit promotes exactly one person; no double promotion, no oversell. Evidence: `promotes each concurrently released unit exactly once without overselling`.
- [x] L11 — webhook exactly-once: concurrent triggers + app restart mid-retry → exactly one logical delivery (same `id`) per subscribed webhook. Evidence: `recovers a persisted lease only after expiry and delivers once with two dispatchers`.

### M. Security and submission
- [x] M1 — no passwords, tokens, webhook secrets or card numbers in logs or in responses where not specified. Evidence: `keeps passwords, tokens, webhook secrets and full cards out of logs and stores only card_last4`.
- [x] M2 — `README.md` (architecture, how to run tests, known limitations), `HARNESS.md`, `DECISIONS.md` at repo root. Evidence: `contains the required submission and run-note artifacts`.
- [ ] M3 — repo public, first commit after 10:45 AM, final push before 7:00 PM, link emailed. **pending submission steps; commit/push/email not performed**

---

### T. Addendum A - Teams (must-have)
- [x] T1 — `POST /api/orgs/{orgId}/teams` with a valid name and no `parent_team_id` → 201 `{team}`; org owner succeeds. Evidence: `test/teams.test.ts` — `creates and lists teams`.
- [x] T2 — `POST /api/orgs/{orgId}/teams` for a child team: lead of the parent or any ancestor succeeds; staff without lead/ancestor authority → 403 `forbidden`; non-member/other-org org ID → 404 `not_found`. Evidence: `test/teams.test.ts` — `enforces lead subtree, first and last team rules for others and self` (ancestor child creation, unauthorized child, non-member 404); `returns 404 for foreign references before denying staff, but denies malformed bodies`.
- [x] T3 — `POST /api/orgs/{orgId}/teams` a root team by org staff (owner absent) → 403 `forbidden`; invalid/missing name → 400 `validation_error`. Evidence: `test/teams.test.ts` — `enforces lead subtree, first and last team rules for others and self`; `validates input and does not combine unrelated lead subtrees` (missing/blank name).
- [x] T4 — `GET /api/orgs/{orgId}/teams` by any org member → 200 paginated teams, each `{id,name,parent_team_id}`; non-member/unknown org → 404 `not_found`. Evidence: `test/teams.test.ts` — `creates and lists teams`; `paginates teams and members with scoped cursors`; `cascades memberships on team and org removal and isolates organizations`.
- [x] T5 — `PATCH /api/orgs/{orgId}/teams/{teamId}` name and/or `parent_team_id` by org owner → 200 `{team}`; staff → 403 `forbidden`; team belongs to another org → 404 `not_found`. Evidence: `test/teams.test.ts` — `enforces hierarchy, cycles, moved subtree depth and nonempty deletion`; `enforces lead subtree, first and last team rules for others and self`; `cascades memberships on team and org removal and isolates organizations`.
- [x] T6 — `DELETE /api/orgs/{orgId}/teams/{teamId}` by org owner → 204; staff → 403 `forbidden`; team belongs to another org → 404 `not_found`. Evidence: `test/teams.test.ts` — `cascades memberships on team and org removal and isolates organizations`.
- [x] T7 — `GET /api/orgs/{orgId}/teams/{teamId}/members` by any org member → 200 paginated `{user,role}`; team belongs to another org/unknown team → 404 `not_found`. Evidence: `test/teams.test.ts` — `paginates teams and members with scoped cursors`; `cascades memberships on team and org removal and isolates organizations`.
- [x] T8 — `POST /api/orgs/{orgId}/teams/{teamId}/members` with `{user_id,role}` where role is `lead` or `member` and `user_id` is an existing org member → 201 `{team_id,user,role}`; a valid-shaped ID for a user who is not a member of the org → 404 `not_found`; invalid role/body → 400 `validation_error`; precedence remains 401 → 404 → 403 → 400 → 409. Evidence: `test/teams.test.ts` — `enforces lead subtree, first and last team rules for others and self` (exact body, both roles, outsider and duplicate); `validates input and does not combine unrelated lead subtrees`; `returns 404 for foreign references before denying staff, but denies malformed bodies`; existing auth precedence suite.
- [x] T9 — Team member add/remove is owner/lead-authorized: owner can manage anywhere; a team lead or ancestor lead can manage teams in their subtree; staff without that right → 403 `forbidden`; teams of another org → 404 `not_found`. Evidence: `test/teams.test.ts` — `enforces lead subtree, first and last team rules for others and self`; `cascades memberships on team and org removal and isolates organizations` (foreign add/remove and unprivileged remove).
- [x] T10 — Lead can add a user only if that user already belongs to at least one team in the subtree; lead tries to add someone from outside the subtree or otherwise adds their first team membership → 403 `forbidden`. Evidence: `test/teams.test.ts` — `enforces lead subtree, first and last team rules for others and self`; `validates input and does not combine unrelated lead subtrees`.
- [x] T11 — Org owner is the only role that may add a user to their first team or remove a user from their last team; lead attempting either → 403 `forbidden`, including when the lead removes self. Evidence: `test/teams.test.ts` — `enforces lead subtree, first and last team rules for others and self`.
- [x] T12 — Adding an existing team member returns 409 `already_member` regardless of the requested role; removing a non-member returns 404 `not_found`. Evidence: `test/teams.test.ts` — `enforces lead subtree, first and last team rules for others and self`.
- [x] T13 — Removing a user from the org removes every team membership in that org; deleting a team removes every membership in that team. Evidence: `test/teams.test.ts` — `cascades memberships on team and org removal and isolates organizations`.
- [x] T14 — Org owner with team memberships retains full org access; owner team membership changes no owner permission. Evidence: `test/teams-events.test.ts` — `enforces ancestry, membership transitions, foreign teams and lead move boundaries`; `test/teams-privileges.test.ts` — `limits refunds and the complete ledger summary to led events`.
- [x] T15 — Staff who belong to no team retain existing full event access across the org, including event create/edit/publish/check-in/attendees/import/export/cover as applicable. Evidence: `test/teams-events.test.ts` — `enforces ancestry, membership transitions, foreign teams and lead move boundaries` (create/edit/publish assigned event before team membership, access returns after last-team removal); existing staff event-operation tests remain green in the 287-test suite; route coverage is centralized in `src/domain/teams.ts` and the event route guards.
- [x] T16 — Staff who belong to at least one team can see/manage only events they cover; covering means `team_id=null`, or the event team is in the subtree of at least one team they belong to. Evidence: `test/teams-events.test.ts` — `enforces ancestry, membership transitions, foreign teams and lead move boundaries`; `assigns, filters and moves events without exposing hidden ones`; `test/teams-nested.test.ts` — `filters nested event access before pagination without restricting buyers`.
- [x] T17 — Team `lead` additionally leads an event when the event team is in the subtree of a team where the user is `lead`; staff with `member` role has no lead-only access. A lead of a parent/ancestor does not lead sideways or up incorrectly. Evidence: `test/teams-privileges.test.ts` — `limits refunds and the complete ledger summary to led events` (child-led vs sibling/member/unteamed events); `test/teams-events.test.ts` — `assigns, filters and moves events without exposing hidden ones`.
- [x] T18 — Access never flows upward or sideways: a member of `Toronto > Music` cannot see events assigned to `Toronto` or `Toronto > Sports`; they can see events assigned to Music or deeper descendants, plus no-team events. Evidence: `test/teams-events.test.ts` — `enforces ancestry, membership transitions, foreign teams and lead move boundaries`.
- [x] T19 — Every route taking an event or anything inside it (orders, tickets, check-in, attendees, CSV, covers) returns 404 `not_found` for an event the staff member cannot cover; 403 is not used merely for team visibility. Evidence: `test/teams-events.test.ts` — `assigns, filters and moves events without exposing hidden ones` (event detail/edit/publish/cancel/cover upload/ticket types); `test/teams-nested.test.ts` — `filters nested event access before pagination without restricting buyers` (orders, check-in, attendees/import/CSV). Public `GET /api/events/{eventId}/cover` is unaffected per T21; there is no private cover GET.
- [x] T20 — Event lists, attendee lists, order lists and CSV exports are filtered with the same ordinary team coverage rule, with pagination applied after filtering; the ledger is more restrictive for leads, containing only entries for events they lead, while the summary covers only those same lead entries. Evidence: `test/teams-events.test.ts` — `assigns, filters and moves events without exposing hidden ones` (event list cursor after hidden event); `test/teams-nested.test.ts` — `filters nested event access before pagination without restricting buyers` (org order cursor after hidden order, per-event attendee/CSV routes return 404 when uncovered); `test/teams-privileges.test.ts` — `limits refunds and the complete ledger summary to led events`.
- [x] T21 — Public event routes and the buyer's own order/ticket routes are unaffected by teams. Evidence: `test/teams-events.test.ts` — `assigns, filters and moves events without exposing hidden ones`; `test/teams-nested.test.ts` — `filters nested event access before pagination without restricting buyers`.
- [x] T22 — Every event representation (private create/detail/list responses and public event detail/list responses) includes `team_id`, settable on create and update, and `null` means no team. Evidence: `test/teams-events.test.ts` — `enforces ancestry, membership transitions, foreign teams and lead move boundaries`; `assigns, filters and moves events without exposing hidden ones`.
- [x] T23 — `team_id` on event create/update must name a team in the same org; a team of another org or unknown team returns 404 `not_found`. Evidence: `test/teams-events.test.ts` — `enforces ancestry, membership transitions, foreign teams and lead move boundaries`; `assigns, filters and moves events without exposing hidden ones`.
- [x] T24 — On create, staff in at least one team may set `team_id` only to no team or a team whose events they cover; staff in no team may set any team in the org. Evidence: `test/teams-events.test.ts` — `enforces ancestry, membership transitions, foreign teams and lead move boundaries`; `assigns, filters and moves events without exposing hidden ones`.
- [x] T25 — Changing event `team_id` by org owner succeeds without a lead requirement and may set no team or any team in the org. Evidence: `test/teams-events.test.ts` — `assigns, filters and moves events without exposing hidden ones`.
- [x] T26 — Changing event `team_id` by staff succeeds only when the staff member leads both the event's current team and the new team; they cannot move an event to no team. Other staff get 403 `forbidden` only when they can see the event. Evidence: `test/teams-events.test.ts` — `enforces ancestry, membership transitions, foreign teams and lead move boundaries`; `assigns, filters and moves events without exposing hidden ones`.
- [x] T27 — A lead refund route succeeds only for orders/tickets in events they lead; a lead of no team or staff member who can see but does not lead the event cannot refund, and cross-team/cross-org order access remains 404/403 per T19. Evidence: `test/teams-privileges.test.ts` — `limits refunds and the complete ledger summary to led events` (led child succeeds; teamless/no-lead staff and member-team denials; sibling/cross-org 404).
- [x] T28 — `GET /api/orgs/{orgId}/ledger` allows org owners and leads; for a lead the `items` and `summary` contain only ledger entries for events they lead, paginated, while an owner sees the whole org as before. Evidence: `test/teams-privileges.test.ts` — `limits refunds and the complete ledger summary to led events`.
- [x] T29 — Lead with `POST/GET/DELETE /api/orgs/{orgId}/webhooks*` can manage only webhooks it owns; lead webhooks receive only triggering events for events they lead; owner webhooks receive all org events as before. Evidence: `test/teams-privileges.test.ts` — `lets leads manage only their own hooks and delivers only while they lead the event`.
- [x] T30 — Lead webhook created for a team remains owned by that lead after it fires; after team membership removal the webhook remains but receives no events until the lead leads events again. Evidence: `test/teams-privileges.test.ts` — `lets leads manage only their own hooks and delivers only while they lead the event`.
- [x] T31 — Lead cannot see or delete another lead's webhooks or deliveries; cross-team/cross-org IDs and unowned webhook IDs return 404 `not_found`. Evidence: `test/teams-privileges.test.ts` — `lets leads manage only their own hooks and delivers only while they lead the event` (other lead/owner deliveries and deletion 404; foreign-org IDs 404).
- [x] T32 — Root teams are level 1 and nested teams may reach level 5, inclusive; creating or moving any team beyond level 5 returns 400 `team_too_deep`. Evidence: `test/teams.test.ts` — `enforces hierarchy, cycles, moved subtree depth and nonempty deletion`.
- [x] T33 — PATCH setting a team's parent to itself or to a descendant returns 400 `team_cycle`; the team and its subtree remain unchanged. Evidence: `test/teams.test.ts` — `enforces hierarchy, cycles, moved subtree depth and nonempty deletion`.
- [x] T34 — Deleting a team with child teams or events returns 409 `team_not_empty`; empty leaf team with no events can be deleted. Evidence: `test/teams.test.ts` — `enforces hierarchy, cycles, moved subtree depth and nonempty deletion`.
- [x] T35 — New team error codes map exactly: 400 `team_too_deep`, 400 `team_cycle`, 409 `team_not_empty`, and 409 `already_member`; existing precedence remains 401 → 404 → 403 → 400 → 409. Evidence: `test/teams.test.ts` — `enforces hierarchy, cycles, moved subtree depth and nonempty deletion`; `enforces lead subtree, first and last team rules for others and self`; `returns 404 for foreign references before denying staff, but denies malformed bodies`; `cascades memberships on team and org removal and isolates organizations`.
- [x] T36 — Teams/members routes paginate by the original list contract, and their results remain ordered oldest first with the default 50 and limit max 100. Evidence: `test/teams.test.ts` — `paginates teams and members with scoped cursors` (oldest-first and cursor order); `defaults to 50 and caps at 100 for both team and member lists` (101-record pages).

## NICE-TO-HAVE
- [x] N1 — p95 < 500 ms at 50 concurrent clients on `GET /api/events`, `GET /api/events/{id}`, `GET /api/orders/{id}`, `GET /api/orgs/{orgId}/orders`, `GET .../attendees`, `GET .../ledger`, `POST .../orders` (100 events, 10k tickets, 5k ledger rows, default `limit`). Evidence: test/perf/README.md, two fresh-volume runs, 50 workers x 1,000 samples, 0 errors: every listed route p95 16-38 ms; order creation p95 64 ms spread, 384-433 ms when all 50 clients hit one ticket type (lock queueing).
- [x] N2 — seed script for the N1 dataset plus a p95 measurement. Evidence: `contains the required submission and run-note artifacts` (checks `test/perf/seed.sql` and `test/perf/load.ts`).
- [ ] N3 — early final commit (speed points; only counts at ≥80% hidden tests). **Final commit made once the gate is green; see git log.**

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
- [x] 4. Only `card_last4` is stored; logs omit full cards, passwords, tokens and webhook secrets; config comes from the environment with no hardcoded credentials. Evidence: `keeps passwords, tokens, webhook secrets and full cards out of logs and stores only card_last4`. Owner-approved exception: the internal-only database password default remains in Compose; see DECISIONS.md "Database credentials".
- [x] 5. HTTP(S) only; resolve and block unsafe targets at registration and delivery except exact case-insensitive allowed hosts; no redirects; asynchronous five-second deadline, at most five attempts with exponential backoff and one logical delivery; raw-body HMAC; no ticket codes; secret only on creation. Evidence: `validates malformed URLs and event lists`; `rejects private IPs and hostnames without an exact allow-list match`; `rejects a blocked answer even when the first answer is public`; `rechecks target policy at delivery and records no response for a blocked target`; `matches exactly, ignoring case and IPv6 brackets`; `records a redirect as failure and only retries the original URL`; `dispatches asynchronously, aborts after five seconds and stops after five attempts for one event`; `signs exact UTF-8 bytes and records exponential retries in the paginated history`; `recovers a persisted lease only after expiry and delivers once with two dispatchers`; `allows only one of ten staff scans and emits one webhook without the code`; `returns the signing secret only at creation and paginates the webhook list`.
- [x] 6. Attendee search treats `%` and `_` literally; SQL binds user input. Evidence: `paginates literal case-insensitive name and email matches for staff`; `rg -n '\$\{' src` review found only fixed SQL fragments or internal column choices interpolated, not request values.
- [x] 7. CSV export neutralizes formulas, cover types come from PNG/JPEG bytes, and CSV over 1 MiB or 1,000 rows and covers over 5 MiB return 413. Evidence: `exports 10,000 tickets in every status, escapes spreadsheet formulas and omits codes`; `rejects bad CSV and enforces upload byte and data-row limits`; `serves only published covers and allows staff to upload and replace byte-sniffed images`; `accepts exactly 5 MiB and rejects larger files with 413`.
- [x] 8. Malformed JSON, wrong types and huge strings return 4xx, not 500. Evidence: `rejects malformed bodies on every write route and invalid inputs on routes without bodies`; `rejects missing multipart files, malformed uploads and non-image bytes`.

---

## ADDENDUM B — Promo codes, fees/tax, reserved seats, transfers

Source: Addendum B (`Promo codes, transfers, seats and fees`). Owner: spec-guard. Same format, body and precedence as above (401 → 404 → 403 → 400 → 409, cross-tenant always 404). New organizer routes obey Addendum A team coverage: staff in teams may use them only for events they cover. New error codes: 400 `invalid_promo_code`; 409 `promo_code_taken`, `promo_code_exhausted`, `promo_code_already_used`, `max_redemptions_below_used`, `seat_unavailable`, `transfer_closed`, `transfer_limit_reached`.

### Promo codes
Verification: `test/promo.test.ts` covers organizer permissions, validation, redemptions before and after the expiry sweep, and idempotency; `test/seats.test.ts` verifies promotion without a promo code.
- [x] PB1 — `POST /api/orgs/{orgId}/events/{eventId}/promo-codes` owner/staff valid body → 201 `{promo_code}` with `id`, `redemptions` (0), `created_at`; non-member/foreign event → 404 `not_found`; staff without event coverage → 404 `not_found`.
- [x] PB2 — `GET /api/orgs/{orgId}/events/{eventId}/promo-codes` owner/staff → 200 paginated list (oldest first, default 50, max 100).
- [x] PB3 — `PATCH /api/orgs/{orgId}/events/{eventId}/promo-codes/{promoId}` any of `max_redemptions`/`ends_at`/`active` → 200 `{promo_code}`.
- [x] PB4 — `POST .../promo-codes` `code` 4–32 chars letters/digits/hyphens, matched case-insensitively, returned upper case; bad charset or length → 400 `validation_error`.
- [x] PB5 — `POST .../promo-codes` `code` duplicate within the event (case-insensitive) → 409 `promo_code_taken`.
- [x] PB6 — `POST .../promo-codes` missing/invalid `discount_type` (not `percent`/`amount`), or `discount_value` outside 1–100 for `percent` or below 1 for `amount` → 400 `validation_error`.
- [x] PB7 — `POST .../promo-codes` `ticket_type_ids` naming another event's ticket type → 400; omitted/empty means all ticket types of the event.
- [x] PB8 — `POST .../promo-codes` `ends_at` not after `starts_at` → 400 `validation_error`; `max_redemptions` below 1 → 400.
- [x] PB9 — `PATCH .../promo-codes/{promoId}` any field other than `max_redemptions`/`ends_at`/`active` (e.g. `code`, `discount_value`) → 400.
- [x] PB10 — `PATCH .../promo-codes/{promoId}` lowering `max_redemptions` below current `redemptions` → 409 `max_redemptions_below_used`.
- [x] PB11 — no delete route for promo codes; deactivation is `PATCH active:false`, and an inactive code is unusable.
- [x] PB12 — `POST /api/events/{eventId}/orders` `promo_code` that does not exist for this event → 400 `invalid_promo_code`.
- [x] PB13 — `POST .../orders` `promo_code` that is inactive → 400 `invalid_promo_code` (identical message to PB12/PB14/PB15).
- [x] PB14 — `POST .../orders` `promo_code` outside its `starts_at`/`ends_at` window → 400 `invalid_promo_code` (identical message).
- [x] PB15 — `POST .../orders` `promo_code` that applies to no ticket type in the order → 400 `invalid_promo_code` (identical message).
- [x] PB16 — `POST .../orders` `promo_code` that has reached `max_redemptions` → 409 `promo_code_exhausted`.
- [x] PB17 — `POST .../orders` same user, same code, when their first order is `pending` or was paid → 409 `promo_code_already_used` (one redemption per user per code).
- [x] PB18 — each order with a code counts as exactly one redemption regardless of ticket count, counted from order creation.
- [x] PB19 — order with a code expires or is cancelled before payment → redemption released (`redemptions` −1, user may use the code again).
- [x] PB20 — refund of a paid order with a code → redemption NOT released.
- [x] PB21 — `POST .../orders` same `Idempotency-Key` with a different `promo_code`, or with a code where the original had none → 409 `idempotency_conflict`; a true replay returns the original response and does not re-count the redemption.
- [x] PB22 — waitlist promotions never apply a promo code.

### Fees & tax
Verification: `test/fees-tax.test.ts` covers validation, frozen pricing, legacy data, and ledger/refunds; `test/unit/pricing.test.ts` covers rounding and discount formulas; `test/transfers.test.ts` covers an eligible discounted seat at checkout.
- [x] FT1 — ticket type `fee_cents` integer 0–100,000,000, defaults 0, settable on create and `PATCH`; out of range/non-int → 400 `validation_error`.
- [x] FT2 — event `tax_rate_bps` integer 0–2,500, defaults 0, settable on create and `PATCH`; out of range/non-int → 400 `validation_error`.
- [x] FT3 — each ticket stores `price_paid_cents`, `fee_cents`, `tax_cents` fixed at order creation; they never change afterwards.
- [x] FT4 — `price_paid_cents` = ticket type `price_cents` minus promo discount (eligible types only).
- [x] FT5 — `tax_cents` = `(price_paid_cents + fee_cents) × tax_rate_bps / 10000`, rounded to nearest cent with halves rounded up.
- [x] FT6 — promo discount per ticket = `floor(price_cents × discount_value / 100)` for `percent`, `min(discount_value, price_cents)` for `amount`, applied only to eligible ticket types.
- [x] FT7 — promo codes never discount `fee_cents`.
- [x] FT8 — order response returns `subtotal_cents`, `discount_cents`, `fees_cents`, `tax_cents`, `total_cents`, each summed over the order's tickets, with `total_cents = subtotal_cents − discount_cents + fees_cents + tax_cents`.
- [x] FT9 — an order is free (immediate `paid`, no ledger entry) only when `total_cents` is 0; a ticket with price 0 but a nonzero fee is not free and must be paid.
- [x] FT10 — changing a ticket type's price or fee, or an event's tax rate, never changes orders that already exist.
- [x] FT11 — public ticket type responses include `fee_cents`; public event responses include `tax_rate_bps`.
- [x] FT12 — tickets issued by CSV import have `price_paid_cents`, `fee_cents`, `tax_cents` all 0.
- [x] FT13 — a refund returns `price_paid_cents + tax_cents` per ticket; fees are not refunded.
- [x] FT14 — cancelling an event refunds `price_paid_cents + fee_cents + tax_cents` per ticket (fees included).
- [x] FT15 — each void ticket records cumulative `refunded_cents`; a refund's `amount_cents` is the sum of what that refund returns for each ticket.
- [x] FT16 — a `payment` ledger entry equals the order's `total_cents`.
- [x] FT17 — `GET .../ledger` `summary` gains `fees_cents` and `tax_cents`: fees and tax charged and not refunded.
- [x] FT18 — ledger `gross_cents` = total of every order ever paid; `refunded_cents` = sum of `refunded_cents` over every void ticket; `net_cents = gross_cents − refunded_cents`.

### Reserved seats
Verification: `test/seats.test.ts` covers seat inventory, waitlist, import, and check-in; `test/review-inventory-regressions.test.ts` covers waitlist priority before the expiry sweep; `test/transfers.test.ts` covers seat preservation, attendees, and export.
- [x] RS1 — `POST .../ticket-types` with `seats` (1–5,000 labels) → 201 `seated:true`, `quantity` = seat count, `remaining` = available seats.
- [x] RS2 — seat labels 1–10 chars letters/digits/hyphens, unique within the ticket type, matched case-insensitively, returned as created; bad/duplicate label → 400 `validation_error`.
- [x] RS3 — `POST .../ticket-types` sending both `seats` and `quantity`, or neither → 400.
- [x] RS4 — `PATCH .../ticket-types/{ttId}` with `seats` or `quantity` on a seated type → 400 (seats are immutable after create).
- [x] RS5 — ticket type responses include `seated` (`true`/`false`); unseated types report `seated:false`.
- [x] RS6 — `GET /api/events/{eventId}/ticket-types/{ttId}/seats` anyone, published event → 200 paginated `{label,status}` in creation order; draft/unknown event → 404 `not_found`.
- [x] RS7 — seat `status` is `available`/`held`/`sold`; seats freed by refund/expiry/cancellation become `available` again unless the waitlist takes them first.
- [x] RS8 — order line for a seated type sends `seats: [...]` instead of `quantity`; its quantity is the number of seats.
- [x] RS9 — order line sending `quantity` for a seated type, `seats` for an unseated type, an unknown label, or the same seat twice in one order → 400 `validation_error`.
- [x] RS10 — order where any requested seat is not available → nothing held, 409 `seat_unavailable`.
- [x] RS11 — `max_per_order` counts seats.
- [x] RS12 — idempotency: the order of seats within a line does not make the body different.
- [x] RS13 — each ticket of a seated type has a `seat` label; tickets of unseated types have `seat: null`.
- [x] RS14 — concurrent orders for overlapping seats → each seat goes to at most one order, no seat held or sold twice, every request gets a normal response (never 500 or timeout).
- [x] RS15 — waitlist: a freed seat goes to the first person in line as a `pending` order for that seat.
- [x] RS16 — CSV import rows for a seated ticket type are invalid and reported in `errors`, nothing created for them.
- [x] RS17 — a transferred ticket keeps its seat.
- [x] RS18 — check-in, attendee lists and CSV exports show each ticket's `seat`; the CSV export gains a `seat` column after `ticket_type`.

### Transfers
Verification: `test/transfers.test.ts` covers holder access, transfer limits, check-in/refund races, and webhook redaction.

- [x] TR1 — `POST /api/tickets/{ticketId}/transfer` by current holder `{to_email}` → 200 `{ticket}` with `holder_email=to_email`, `transfer_count` +1, the same `id`, order, seat and cost fields. The new code is available to the recipient via `GET`, per TR11.
- [x] TR2 — `GET /api/tickets/{ticketId}` by current holder → 200 `{ticket}`.
- [x] TR3 — transfer or `GET /api/tickets/{ticketId}` by anyone who is not the current holder (holder_email matched case-insensitively), including the original buyer after the ticket is passed on → 404 `not_found`.
- [x] TR4 — transfer of a void ticket → 409 `ticket_void`; of a checked-in ticket → 409 `ticket_checked_in` (only a `valid` ticket transfers).
- [x] TR5 — transfer when the event is not published or has already started → 409 `transfer_closed`.
- [x] TR6 — transfer with `to_email` not a valid email, or equal to the current holder's email → 400 (recipient needs no account).
- [x] TR7 — a 4th transfer of a ticket → 409 `transfer_limit_reached` (at most 3 transfers).
- [x] TR8 — after a transfer the old `code` stops working at once; check-in with the old code → 404 `not_found`.
- [x] TR9 — the new holder sees the ticket in `GET /api/me/tickets`; the previous holder no longer does.
- [x] TR10 — a transfer fires a `ticket.transferred` webhook whose `data` holds the ticket without its `code`, plus `from_email` and `to_email`.
- [x] TR11 — after a transfer only the new holder and the org's owners/staff may see the new `code`.
- [x] TR12 — `GET /api/orders/{orderId}` and `GET /api/me/orders` still show the buyer every ticket of their order but omit `code` for tickets now held by someone else, while still showing `holder_email`.
- [x] TR13 — attendee lists and CSV exports show the current holder.
- [x] TR14 — race transfer vs check-in with the old code → exactly one wins: either checked in and transfer → 409 `ticket_checked_in`, or transferred and check-in → 404.
- [x] TR15 — race transfer vs refund → exactly one wins: either void and transfer → 409 `ticket_void`, or transferred and then refunded.
- [x] TR16 — race two transfers of the same ticket → exactly one succeeds (200), the other → 404 (caller is no longer the holder).
- [x] TR17 — a refund of a transferred ticket still goes to the order's buyer; the ticket becomes `void` for its new holder.

## SECURITY & CORRECTNESS INVARIANTS

Each line restates an invariant from the hackathon security/correctness block. The parenthetical names the existing test that covers it, or marks it a gap. Precedence and cross-tenant rule as above.

- [ ] SEC1 — cross-tenant access is always 404, never 403. (covered: `test/orgs.test.ts` — `applies 401, 404, 403 and 400 in order without crossing org boundaries`; `test/security.test.ts`)
- [ ] SEC2 — error precedence is 401 → 404 → 403 → 400 → 409. (covered: `test/orgs.test.ts` — `applies 401, 404, 403 and 400 in order without crossing org boundaries`; `test/refunds.test.ts`, `test/cancel.test.ts`)
- [ ] SEC3 — IDs are opaque/unguessable and ticket codes carry ≥128 bits of randomness. (covered: `test/security.test.ts` — `issues distinct opaque IDs and ticket codes with at least 128 bits of random-byte capacity`)
- [ ] SEC4 — passwords stored only with bcrypt/scrypt/argon2, never plaintext. (covered: `test/security.test.ts` — `stores scrypt hashes, enforces password bounds, expires sessions and resets the login window`)
- [ ] SEC5 — login failure message is identical whether the email exists or not. (covered: `test/auth.test.ts` — `login failure message is identical for unknown and known emails`)
- [ ] SEC6 — more than 10 failed logins for one email in 60s → 429 even with the right password. (covered: `test/auth.test.ts` — `rate limits after 10 failures even with the right password`)
- [ ] SEC7 — tokens expire after 24h. (covered: `test/security.test.ts` — `stores scrypt hashes, enforces password bounds, expires sessions and resets the login window`)
- [ ] SEC8 — logout revokes tokens. (covered: `test/auth.test.ts` — `registers, reads /me, logs out`)
- [ ] SEC9 — never store or log full card numbers; only `card_last4`. (covered: `test/security.test.ts` — `keeps passwords, tokens, webhook secrets and full cards out of logs and stores only card_last4`)
- [ ] SEC10 — never log passwords, tokens or webhook secrets. (covered: `test/security.test.ts` — `keeps passwords, tokens, webhook secrets and full cards out of logs and stores only card_last4`)
- [ ] SEC11 — webhooks block SSRF at registration and at delivery (DNS rebinding). (covered: `test/webhooks.test.ts` — `rejects private IPs and hostnames without an exact allow-list match`, `rechecks target policy at delivery and records no response for a blocked target`; `test/unit/ssrf.test.ts`)
- [ ] SEC12 — webhooks allow only exact case-insensitive `WEBHOOK_ALLOWED_HOSTS` hosts. (covered: `test/webhooks.test.ts` — `matches exactly, ignoring case and IPv6 brackets`)
- [ ] SEC13 — webhooks never follow redirects. (covered: `test/webhooks.test.ts` — `records a redirect as failure and only retries the original URL`)
- [ ] SEC14 — webhook delivery has a 5s timeout. (covered: `test/webhooks.test.ts` — `dispatches asynchronously, aborts after five seconds and stops after five attempts for one event`)
- [ ] SEC15 — webhooks retry up to 5 attempts with exponential backoff. (covered: `test/webhooks.test.ts` — `dispatches asynchronously, aborts after five seconds and stops after five attempts for one event`, `signs exact UTF-8 bytes and records exponential retries in the paginated history`)
- [ ] SEC16 — webhooks deliver exactly once (one logical delivery per subscribed webhook, across restart). (covered: `test/webhooks.test.ts` — `recovers a persisted lease only after expiry and delivers once with two dispatchers`)
- [ ] SEC17 — webhooks sign HMAC-SHA256 of timestamp + '.' + raw body. (covered: `test/webhooks.test.ts` — `signs exact UTF-8 bytes and records exponential retries in the paginated history`)
- [x] SEC18 — webhooks never send ticket codes. (verified in `test/webhooks.test.ts`, `test/transfers.test.ts`, and `test/checkin.test.ts`)
- [ ] SEC19 — attendee search matches `%` and `_` literally via parameterised queries. (covered: `test/attendees.test.ts` — `paginates literal case-insensitive name and email matches for staff`; `test/security.test.ts`)
- [ ] SEC20 — CSV export is formula-injection safe. (covered: `test/attendees.test.ts` — `exports 10,000 tickets in every status, escapes spreadsheet formulas and omits codes`; `test/regressions/b7-csv-formula.test.ts`; `test/unit/csv.test.ts`)
- [ ] SEC21 — cover images validated by file contents, not filename. (covered: `test/covers.test.ts` — `serves only published covers and allows staff to upload and replace byte-sniffed images`; `test/unit/image.test.ts`; `test/regressions/b8-image-structure.test.ts`)
- [ ] SEC22 — CSV over 1MB or 1000 rows and covers over 5MB return 413. (covered: `test/attendees.test.ts` — `rejects bad CSV and enforces upload byte and data-row limits`; `test/covers.test.ts` — `accepts exactly 5 MiB and rejects larger files with 413`)
- [ ] SEC23 — malformed input returns 4xx, never 500. (covered: `test/security.test.ts` — `rejects malformed bodies on every write route and invalid inputs on routes without bodies`; `test/fuzz.test.ts`)
- [x] SEC24 — Addendum B: promo redemptions and seat holds never exceed their limits under concurrency. (verified in `test/promo.test.ts` and `test/seats.test.ts`)
- [x] SEC25 — Addendum B: a user never redeems a code twice, even when concurrent orders arrive. (verified in `test/promo.test.ts`)
- [x] SEC26 — Addendum B: a seat is never held or sold twice. (verified in `test/seats.test.ts`)
- [x] SEC27 — Addendum B: transfer races have exactly one winner; the loser fails as if the winner already happened. (verified in `test/transfers.test.ts`)
- [x] SEC28 — Addendum B: after a transfer only the new holder and org owners/staff can see the new code. (verified in `test/transfers.test.ts`)
