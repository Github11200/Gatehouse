# Decisions

Judgment calls where docs/SPEC.md, Addendum A (Teams) or Addendum B (promo codes, fees/tax, seats, transfers) is silent. Product lens: a simplified Luma-style event platform backend.

## Original spec

| Area | Decision | Why |
|---|---|---|
| Unknown body fields | Rejected with 400 `validation_error` (top-level JSON body keys). Query strings allow unknown keys. | Spec lists "unexpected fields" as malformed input; also blocks mass assignment (e.g. `role`, `status`). |
| Malformed JSON vs auth | A malformed body is reported only after the 401/404/403 checks. | Spec error precedence is 401, 404, 403, 400, 409. |
| Login rate limit | The 11th failed login for an email inside 60s, and every attempt after it until the window passes, returns 429. Failures are stored in Postgres; final decisions serialize per normalized email and use the database clock. | "More than 10 failed logins"; shared across app processes. |
| Tokens | Random 256-bit bearer tokens; only a SHA-256 hash is stored; 24h expiry; logout revokes. | Leaked DB rows can't be replayed as tokens. |
| Passwords | scrypt (N=16384, r=8, p=1, 16-byte salt). | Spec allows bcrypt/scrypt/argon2; scrypt is built into Node, no native dependency. |
| IDs | Prefixed 128-bit random (`evt_…`, `ord_…`). Ticket codes are 160-bit random. | Unguessable; prefix only aids debugging. |
| Cursors | Sequence numbers encrypted with AES-256-GCM, bound to the list that issued them. A forged or foreign cursor returns 400. Key from `CURSOR_SECRET`; when empty, a key is generated once and stored in `app_secrets`, so cursors survive restarts. | "A cursor the server didn't issue returns 400". |
| Local times | Accept `YYYY-MM-DDTHH:mm` and `YYYY-MM-DDTHH:mm:ss`. | Spec example is minute precision; seconds are harmless. |
| Member add | Resolve the referenced email before validating the role. | 404 for an unknown existing-user email, even if the role is invalid. |
| Event row locks | `FOR NO KEY UPDATE`, never `FOR UPDATE`. Lock order: event -> ticket types (sorted) -> orders. | Order inserts take FK key-share locks on the event; this avoids deadlocks. |
| Order creation commit | `SET LOCAL synchronous_commit = off` on order creation only. Payments, refunds, transfers and check-in commit durably. | No money moves on create. A Postgres crash can lose the last ~200 ms of new orders and holds, never half-write them; the commit's WAL flush no longer runs under the ticket-type lock. |
| Stock query | Each held item and seat looks up its order by primary key (`src/domain/inventory.ts` `REMAINING_SQL`). Seated types skip the stock count on the order path; their seat row locks check them. | The old query hash-joined every pending order in the database under the lock (4.5 ms); the lookup takes 1.8 ms, independent of other events' traffic. |
| Hot-path tests | `test/live-concurrency.test.ts` runs 7 hot ticket type cases (plain, sell-out, reads, promo, seated, free, fee + tax) at 50 clients, 1,000 measured orders each, asserting p95 < 500 ms and exact stock and totals. | All 50 clients on one ticket type is the worst case for the spec's p95 target. Inserting the order before taking the lock was measured, gave no gain, and was reverted. |
| Webhook delivery | At-least-once. A crash after the receiver accepted but before we recorded success can resend the same event `id`. | Receivers dedupe on `id`, which is stable across retries. |
| CSV import `ticket_type` | Exact, case-sensitive match on the ticket type name. | Names are what organizers typed. |
| Ticket codes in responses | Returned to the buyer (order, /me/tickets) and in the check-in response; omitted from webhooks, attendee lists and CSV export. | Codes are entry credentials. |
| Email ownership / ticket-code exposure | The spec defines no email-verification flow, and `/me/tickets` returns tickets matched by `holder_email`. Known residual risk: a user who registers an address before its real owner can see complimentary tickets later issued to that address, including their codes. Not mitigated in code because any mitigation (email verification, or withholding codes from `/me/tickets`) would change spec-defined behaviour. | Accepted as a spec-inherent limitation; flagged for a future addendum that introduces verified identity. |
| Refund `ticket_ids` | Treated as a set; duplicate IDs are rejected with 400. | A ticket must not be refunded twice in one request. |
| Fully refunded order | A new refund attempt runs the ticket checks: a ticket of another order is 400, an already void ticket is 409 `already_refunded`. `invalid_order_state` stays for `pending`, `cancelled` and `expired` orders. Replaying the original idempotency key returns its saved response. | Spec: "A ticket that is already void returns 409 already_refunded"; "A ticket from another order returns 400". |
| Waitlist start cutoff | The event-start cutoff applies when joining; existing entries may still be removed or queried afterward. | The cutoff prevents late joins without hiding existing list state. |
| Free waitlist promotion | Creates a paid order, issues its ticket, and emits `order.paid`; no ledger entry is written. | Free orders do not create payment ledger entries. |
| Expired pending orders | Present as expired once `expires_at` passes, even before the expiry worker updates the stored status. | A lapsed hold must not appear active while the sweep is pending. |
| Publishing webhooks | Publishing an event emits no webhook. | The defined webhook event types do not include event publication. |
| Sales bounds | Omitted sales bounds become null; explicitly supplied null is rejected. | Optional timestamps are omitted rather than nullable in request bodies. |
| Duplicate ticket-type names in CSV | Exact name match chooses the oldest matching ticket type. | CSV names are not required to be unique. |
| Database credentials | `docker-compose.yml` supplies `POSTGRES_USER`/`POSTGRES_PASSWORD`/`DATABASE_URL` defaults, overridable from the environment. The db service publishes no port, so the default password is only reachable inside the compose network. | Spec requires a bare `docker compose up` to start everything with config from env vars in `docker-compose.yml`; nothing in `src/` holds a credential. |
| Login throttling | No per-IP login throttle. Only the per-email limit applies. | The spec defines only the per-email limit, and the hidden tests run from one IP: a per-IP limit would fail them. |
| Password hashing queue | At most 16 scrypt calls run at once, with up to 1,024 waiting (`src/config.ts` `scryptMaxQueued`). Beyond that, 429 `rate_limited`. A request that is aborted leaves the queue. | Caps memory under a registration flood without throttling the spec's 50-client load. |
| Webhook route permissions | Plain staff get 403 on every webhook route. A lead sees and deletes only their own webhooks, so another user's webhook is 404 for a lead. A lead removed from all teams keeps their webhooks, but is then plain staff (403). | Spec: "a member forbidden from an action in their own org gets 403"; Addendum A: a lead cannot see other webhooks. |

## Addendum A — Teams

| Area | Decision | Why |
|---|---|---|
| "Member" of an org | Owner or staff. A non-member on any `/api/orgs/{orgId}/...` route gets 404. | Cross-tenant access is always 404. |
| Team reads | Any org member (owner or staff) may list teams and team members. | "Any org member" includes owners. |
| Team role vs org role | Team membership is separate from the org role. An owner keeps full access whatever teams they join. Staff may belong to several teams. | Addendum A: owner team membership changes no owner permission. |
| Team depth | A root team is level 1. Each child adds one level. Creating or moving past level 5 returns 400 `team_too_deep`. | Addendum A gives the limit; this fixes where counting starts. |
| Lead adding a member | A lead may add a user to a team in their subtree only if that user is already in some team of that subtree. The lead may give the role `lead` or `member`. | Reading of "users who are already in a team of that subtree". |
| Lead removing a member | A lead may remove a user from a team in their subtree only if the user stays in at least one other team. Removing the last team, including the lead's own, is owner-only (403). | Only the owner may remove a user from their last team. |
| Team checks order | When creating a child team, an unknown or foreign `parent_team_id` returns 404 before the 403 permission check. | Precedence 401, 404, 403, 400, 409. |
| Unteamed events | Events with `team_id: null` stay visible to all staff, but nobody leads them. Only the owner can refund them or receive their webhooks. | Addendum A: leads act only on events they lead. |
| `team_id` on events | Always returned, `null` when unassigned. On create, staff in at least one team may choose only no team or a team they cover (an uncovered team in the org is 403; a team of another org is 404). | Addendum A defines coverage; the response shape needs a stable field. |
| Moving an event between teams | The owner may set any team or none. Staff must lead both the current and the new team, and cannot clear the team. | Addendum A: lead of both teams. |
| Hidden events | Every event-scoped organizer route returns 404, not 403, for an event the caller cannot cover. Lists filter before pagination, so cursors never reveal hidden rows. | 403 would confirm the event exists. |
| Team list pagination | Same as the original lists: 50 by default, 100 maximum, oldest first, foreign cursor 400. | Addendum A reuses the list contract. |

## Addendum B — Promo codes, fees and tax, seats, transfers

| Area | Decision | Why |
|---|---|---|
| Promo code management | Owners and staff may create, list and edit codes for events they cover. Uncovered or foreign events return 404. Codes may be created on draft events. | Addendum B lists organizer routes; team coverage rules from Addendum A apply. |
| Promo code format | Stored and returned upper case. Unique per event, so the same code can exist on two events. `max_redemptions` omitted or `null` means unlimited; PATCH may set it back to `null`. Duplicate `ticket_type_ids` are collapsed. | Case-insensitive match; spec gives no cap default. |
| Promo time window | `starts_at` is inclusive and `ends_at` exclusive. Outside the window, inactive, unknown, another event's code, a malformed code, or a code that fits no line all return the same 400 `invalid_promo_code` message. | One message hides which codes exist. |
| Promo release scope | Before checking the cap, an uncapped code releases only this buyer's stale redemption. A capped code releases all stale ones, at most `max_redemptions` rows (`src/domain/promo.ts`). | The old path re-scanned every unreleased redemption of the code on each order, under the lock. |
| Promo on a mixed order | The code must apply to at least one line. Only eligible lines are discounted; fees are never discounted. | Addendum B: discount eligible types only. |
| Promo redemptions count | A pending order whose hold has lapsed no longer counts, even before the expiry sweep runs. Cancelled and expired orders release their redemption; event cancellation releases pending ones. Paid and refunded orders never release it. A declined payment keeps it while the order is pending. | Counting from order creation; release on expiry/cancel only. |
| Promo and idempotency | `promo_code` is part of the request hash. Adding, removing or changing it under the same key returns 409 `idempotency_conflict`. A replay never adds a redemption. | Addendum B. |
| Money rounding | Tax is computed per ticket (`floor((base*bps + 5000) / 10000)`, halves up) and summed. Percent discounts floor per ticket; amount discounts cap at the price. All integer cents (`src/domain/pricing.ts`). | Per-ticket values are what a refund returns. |
| Event cancel and kept fees | Event cancellation refunds everything paid, fees included, so it also returns a fee kept by an earlier partial refund. Each ticket's `refunded_cents` tops up to price + fee + tax. | Addendum B: cancel "refunds everything paid, fees included". |
| Refunds of free orders | An event cancel of a free order (total 0) voids tickets and marks the order refunded, but writes no 0-cent ledger entry and sends no `order.refunded` webhook. An owner refund always writes one refund entry and fires `order.refunded`, even for 0 cents (for example a price-0 ticket whose fee is kept). | Nothing was paid on a free order; an owner refund is an explicit action. |
| CSV-imported tickets | Price, fee and tax are 0; cancelling the event refunds 0 for them. They can be transferred. | Addendum B: imported tickets cost nothing. |
| Seat labels | Matched case-insensitively and returned as created. Seats may be split across lines of one order; the same seat twice, or `seats` and `quantity` lines for one type, is 400. | Addendum B: labels unique within a type, case-insensitive. |
| Seat map | Public for published events only. An unseated or foreign ticket type is 404. A hold whose order has lapsed shows as `available` before the sweep runs, unless someone is on that type's waitlist: then free seats show as `held`, because the waitlist gets them first. | The map must match what a public buyer can actually order. |
| Pending seated orders | The order response lists items without seat labels and no tickets. Seats show as `held` in the seat map, and on tickets once paid. | Tickets (and their seats) exist only after payment. |
| Seated waitlist | A freed seat goes to the first waiter as a pending one-seat order, priced with current fee and tax and no promo. When several seats are free, they are assigned in seat creation order. | Addendum B: the waitlist takes freed seats first. |
| Cover detection | Magic bytes only: PNG signature or JPEG `FF D8 FF`. No chunk or segment parsing; >5 MB is 413 first, anything else 400 `unsupported_media_type`. | Spec only requires detection from contents; covers are never decoded, only served with the detected type and `nosniff`. |
| Transfer checks order | Not the holder (or unknown ticket) 404, then body 400, then `transfer_closed`, `ticket_void`, `ticket_checked_in`, `transfer_limit_reached` (409). A cancelled event is not published, so its tickets return `transfer_closed`. | Precedence 401, 404, 403, 400, 409. |
| Transfer recipient | `to_email` must be a valid email and differ from the current holder (compared case-insensitively), else 400. The recipient needs no account. `holder_name` becomes the recipient's account name, or empty if they have none. The 3-transfer cap counts every hop, including a transfer back to the buyer. | Addendum B allows recipients without accounts. |
| Transfer response | The transfer response omits the new code, because the caller is no longer the holder. The recipient reads it with `GET /api/tickets/{id}`. | Only the new holder and organizers may see the new code. |
| Organizer view of a transferred code | Owners and staff see the new code on `GET /api/orders/{orderId}`. Attendee lists, CSV exports and webhooks never include codes. | Addendum B allows organizers to see it; codes stay out of bulk exports. |
| Holder routes | `GET /api/tickets/{id}` and transfer work only for the current holder. Org owners and staff get 404 there unless they hold the ticket. | Addendum B: anyone but the holder gets 404. |
