# Gatehouse correctness review

**Scope:** Build Spec, Addendum A (Teams), and Addendum B (promo codes, transfers, seats, and fees). Static findings refer to the working tree reviewed against `DECISIONS.md`. The clean-clone run is against committed `c400f5a` and does not include the uncommitted Addendum B implementation. Curl examples assume fixtures described in each finding and `BASE` set to the test API origin.

## High

1. **Committed clone is missing three scored Addendum B features.** `src/routes/index.ts` at `c400f5a` does not register promo, seat-map, or transfer routes. The Addendum B implementation for these features is present in the working tree only. Spec: Addendum B §§1, 3, 4. A clean checkout cannot manage or apply promo codes, reserve seats, or transfer tickets as specified. Example scored request: `curl -i "$BASE/api/events/$EVENT/ticket-types/$TYPE/seats"` on a published event. See clean-clone results below.

## Medium

2. **Waitlist promotion stops after sales close.** `src/domain/waitlist.ts:16–23`. Build Spec, Waitlist; Addendum B §3, Seats and other features. Cancellation, expiry, and refunds are required to promote the next waiter for each released unit. The guard skips promotion after `sales_end` or event start. For a sold-out event with a queued waiter, let `sales_end` pass before event start, then `curl -i -X POST "$BASE/api/orders/$ORDER/cancel" -H "Authorization: Bearer $BUYER"`. `curl -s "$BASE/api/me/orders" -H "Authorization: Bearer $WAITER"` should show the promoted order; the source implies none is created. Applies to seated and unseated types. Static.
3. **Expired holds still consume promo redemptions until the worker runs.** `src/domain/promo.ts:22–25,49–55`, `src/routes/promo.ts:98–99`, `src/workers/expiry.ts:12–19`. Addendum B §1, Using a code. An expired unpaid hold should release its redemption. Before the sweep, organizer responses still count the redemption and checkout can return `promo_code_already_used` or `promo_code_exhausted`. With spare inventory and the first `SAVE` order past `expires_at`, use `curl -i "$BASE/api/events/$EVENT/orders" -H "Authorization: Bearer $BUYER" -H "Idempotency-Key: $NEW_KEY" -H 'Content-Type: application/json' -d "{\"items\":[{\"ticket_type_id\":\"$TYPE\",\"quantity\":1}],\"promo_code\":\"SAVE\"}"`. Static.
4. **CSV imports can claim an expired hold ahead of the waitlist.** `src/routes/attendees.ts:136–146`, `src/domain/inventory.ts:3–12`. Build Spec, Waitlist and CSV import. Import locks the type but uses raw remaining capacity; an expired hold is excluded before its waitlist promotion runs. A one-row `curl -i "$BASE/api/orgs/$ORG/events/$EVENT/attendees/import" -H "Authorization: Bearer $STAFF" -F 'file=@attendees.csv'` can claim the only expired unit while a waiter is still queued. Static.
5. **Transferred tickets retain the previous holder's name.** `src/routes/tickets.ts:58–65`, `src/routes/attendees.ts:45–53,70`. Addendum B §4, Who sees the code; Build Spec, Attendees. Transfer updates `holder_email` without updating `holder_name`. After transferring to a registered user with a different name, `curl -s "$BASE/api/orgs/$ORG/events/$EVENT/attendees.csv" -H "Authorization: Bearer $STAFF"` returns the previous name beside the recipient's email, and search uses the previous name. Static.
6. **Concurrent login decisions are not atomic per email.** `src/routes/auth.ts:78–92`. Build Spec, Auth rate limiting. The final count, failure insert, and successful token issuance are separate operations. Multiple requests can pass the same count before another commits its failure. Make the final per-email decision atomic. Defensive source finding.
7. **The scrypt wait queue has no bound.** `src/auth.ts:14–32`. Build Spec, Non-functional requirements. Registration and login cap active hashes but retain unlimited waiting work. Bound queued jobs and drop canceled work. Defensive source finding.
8. **Member and team mutations validate before resolving referenced resources.** `src/routes/orgs.ts:97–105`, `src/routes/teams.ts:90–93,198–203`. Build Spec, Error precedence and Member rules; Addendum A, Managing teams. A validly formed but unregistered email plus invalid role returns 400 before checking the email; `DECISIONS.md:15` records that choice but the stated precedence puts 404 first. Team creation with an unknown parent and invalid name, or adding an unknown org member with an invalid team role, has the same ordering. Example with an owner: `curl -i "$BASE/api/orgs/$ORG/members" -H "Authorization: Bearer $OWNER" -H 'Content-Type: application/json' -d '{"email":"unregistered@example.test","role":"invalid"}'`. Static.
9. **Canceling an event can permanently mark an expired order as canceled.** `src/routes/cancel.ts:59–63`. Build Spec, Order expiry; `DECISIONS.md:25`. The bulk update includes every stored `pending` order, even if its hold already expired. Between expiration and the worker sweep, run `curl -i -X POST "$BASE/api/orgs/$ORG/events/$EVENT/cancel" -H "Authorization: Bearer $OWNER"`, then `curl -s "$BASE/api/orders/$ORDER" -H "Authorization: Bearer $BUYER"`. An order already effectively expired can change to `cancelled`. Static.
10. **Cover validation accepts incomplete image files.** `src/domain/image.ts:3–29`, `src/routes/covers.ts:44–46`. Build Spec, Cover images. PNG validation can finish without an image-data chunk; JPEG validation accepts marker pairs without a usable image frame. Non-image bytes should yield `400 unsupported_media_type`. Check with an ordinary truncated-image fixture: `curl -i -X PUT "$BASE/api/orgs/$ORG/events/$EVENT/cover" -H "Authorization: Bearer $STAFF" -F 'file=@incomplete.jpg'`. Static.

## Low

11. **Missing idempotency key masks an unpublished event's 404.** `src/routes/orders.ts:173–189`. Build Spec, Error precedence and Creating an order. Header validation runs before event lookup. `curl -i "$BASE/api/events/$UNKNOWN_EVENT/orders" -H "Authorization: Bearer $BUYER" -H 'Content-Type: application/json' -d '{"items":[]}'` is inferred to return `400 validation_error` rather than `404 not_found`. Static.
12. **Promo redemption caps reject valid integers above the SQL `integer` limit.** `src/routes/promo.ts:19–31`, `src/db/schema.sql:244`. Addendum B §1 only specifies a minimum of one. `curl -i -X PATCH "$BASE/api/orgs/$ORG/events/$EVENT/promo-codes/$PROMO" -H "Authorization: Bearer $OWNER" -H 'Content-Type: application/json' -d '{"max_redemptions":2147483648}'` is inferred to return 400. Static.
13. **An unterminated CSV field can hide subsequent valid records.** `src/domain/csv.ts:30–43,71`, `src/routes/attendees.ts:88–89,114–118`. Build Spec, CSV import. The rest of the file is treated as one malformed record, so apparently valid later records are never imported. Recovery is ambiguous because quoted multiline fields are valid; this is a lower-confidence conformance gap. `curl -i "$BASE/api/orgs/$ORG/events/$EVENT/attendees/import" -H "Authorization: Bearer $STAFF" -F 'file=@unterminated-then-valid.csv'`. Static.
14. **Webhook dispatch waits for the slowest request in a batch.** `src/workers/outbox.ts:133–141`. Build Spec, Webhook delivery and retry timing. Waiting for the entire batch before the next poll can delay independent ready jobs or retries behind unrelated five-second timeouts. A timing run with a controlled receiver would establish the impact. Static.
15. **Webhook permission checks distinguish an inaccessible hook from a missing one for non-lead staff.** `src/routes/webhooks.ts:32–37`. Build Spec, 404 for resources callers are not allowed to see; Addendum A, Leads. The existence check runs before the role check, but ownership runs after it. Apply visibility before authorization so non-owners only receive results consistent with visibility. Defensive source finding.
16. **Seat map briefly advertises waitlist-priority inventory as available.** `src/routes/events.ts:293–295`, `src/routes/orders.ts:103`. Addendum B §3, Seat map and Waitlist. Between hold expiry and the promotion sweep, `curl -s "$BASE/api/events/$EVENT/ticket-types/$TYPE/seats"` can show `available` even though queued users have priority and public orders are refused. Static.
17. **The README's black-box test command selects no tests.** `README.md:82–87`, `vitest.config.ts:4–10,19–22`. Build Spec, Submission §3. Observed from the clean clone: `npx vitest run test/e2e/` exits 1 because the suite is opt-in. `RUN_LIVE=1` is required in addition to `BASE_URL`.

## Synthesis notes

- The two Thermos reviewers and the blast-radius reviewer overlapped on promo expiry and waitlist behavior; the findings are listed once. Blast-radius review traced cancellation fee recovery, seated waitlist handoff, transfer lock ordering, buyer code filtering, and lead webhook selection. Those checks established source-level data flow only.
- Excluded: top-level unknown fields are rejected by `src/validate.ts:8–12`; an idempotent free-order replay returns the original snapshot with an old code that transfer revokes, with no evidence of disclosure of the new code; organizer code visibility before transfer is not required by Addendum B; its buyer-specific omission rule still applies to buyer views.
- Transfer versus refund may legitimately return two successes when transfer wins first and refund follows. Addendum B §4 explicitly allows that serialized outcome. The race invariant is a consistent final ticket and a single refund, plus `ticket_void` if refund wins first.
- `@create-verification-skill` was used to select the Compose/HTTP verification approach. No verification skill was generated in this report-only task.

## Clean-clone checks: committed `c400f5a`

The requested `/tmp/gatehouse-fresh` and port 8080 were already in use. Phase 0 used `/tmp/opencode.DBHgit` and a new Compose project on a loopback port. `docker compose down -v` targeted only that project. After `docker compose up -d --build --wait`, `GET /api/health` returned `200 {"status":"ok"}` in 17 seconds. The worker then used 5-second holds for the expiry test and explicitly allowed its local webhook receiver to verify HMAC. The readiness measurement was taken before those overrides.

| Check | Request under `/api` | Observed status and error code |
|---|---|---|
| Register; duplicate in different case; login | `POST /auth/register` (twice); `POST /auth/login` | 201; 409 `email_taken`; 200 |
| Malformed JSON | `POST /auth/register` with `{` | 400 `validation_error` |
| Create org; duplicate slug | `POST /orgs` (twice) | 201; 409 `slug_taken` |
| Add org member; create team; add team member | `POST /orgs/$ORG/members`, `/orgs/$ORG/teams`, `/orgs/$ORG/teams/$TEAM/members` | 201 each |
| Create event and general type; publish | `POST /orgs/$ORG/events`, `/orgs/$ORG/events/$EVENT/ticket-types`, `/orgs/$ORG/events/$EVENT/publish` | 201; 201; 200 |
| Create and replay identical order | `POST /events/$EVENT/orders` (same `Idempotency-Key`) | 201 twice |
| Bad mock card; accepted mock card; pay twice | `POST /orders/$ORDER/pay` | 400 `invalid_card`; 200; 409 `invalid_order_state` |
| Check in and scan again | `POST /orgs/$ORG/events/$EVENT/check-in` | 200; 409 `already_checked_in` (original code) |
| Refund a separate paid order; read ledger | `POST /orgs/$ORG/orders/$ORDER/refunds`; `GET /orgs/$ORG/ledger` | 201; 200 |
| Order sold-out type; join waitlist | `POST /events/$EVENT/orders`; `POST /events/$EVENT/ticket-types/$TYPE/waitlist` | 409 `sold_out`; 201 |
| Pay expired order | `POST /orders/$ORDER/pay` after hold elapsed | 409 `invalid_order_state` |
| CSV import and export | `POST /orgs/$ORG/events/$EVENT/attendees/import`; `GET /orgs/$ORG/events/$EVENT/attendees.csv` | 200 each |
| Upload and fetch cover | `PUT /orgs/$ORG/events/$EVENT/cover`; `GET /events/$EVENT/cover` | 200 each; returned PNG bytes matched fixture |
| Webhook signature | `POST /orgs/$ORG/webhooks`, then an `order.paid` trigger | 201; receiver verified HMAC-SHA256 of timestamp and raw body |
| Promo creation | `POST /orgs/$ORG/events/$EVENT/promo-codes` | 404 `not_found`, expected 201 |
| Create seated type | `POST /orgs/$ORG/events/$EVENT/ticket-types` with `seats` | 400 `validation_error`, expected 201 |
| Seat map | `GET /events/$EVENT/ticket-types/$TYPE/seats` | 404 `not_found`; seated fixture could not be created |
| Promo/seated checkout; occupied seat | `POST /events/$EVENT/orders` with `promo_code` and/or `seats` | 400 `validation_error` with a general type; valid seat fixture and `seat_unavailable` blocked |
| Transfer | `POST /tickets/$TICKET/transfer` | 404 `not_found`, expected 200 for current holder; transferred-ticket check-in blocked |
| Cross-tenant and wrong role | Source review of authorization guards | No live request recorded |

Ordinary curl commands for the missing committed features:

```sh
curl -i "$BASE/api/orgs/$ORG/events/$EVENT/promo-codes" -H "Authorization: Bearer $OWNER" -H 'Content-Type: application/json' -d '{"code":"SAVE10","discount_type":"percent","discount_value":10}'
curl -i "$BASE/api/orgs/$ORG/events/$EVENT/ticket-types" -H "Authorization: Bearer $OWNER" -H 'Content-Type: application/json' -d '{"name":"Seated","price_cents":1000,"seats":["A1","A2"]}'
curl -i "$BASE/api/events/$EVENT/ticket-types/$TYPE/seats"
curl -i "$BASE/api/events/$EVENT/orders" -H "Authorization: Bearer $BUYER" -H "Idempotency-Key: $NEW_KEY" -H 'Content-Type: application/json' -d "{\"items\":[{\"ticket_type_id\":\"$TYPE\",\"seats\":[\"A1\"]}],\"promo_code\":\"SAVE10\"}"
curl -i "$BASE/api/tickets/$TICKET/transfer" -H "Authorization: Bearer $BUYER" -H 'Content-Type: application/json' -d '{"to_email":"recipient@example.test"}'
```

**Vitest:** Bare `npx vitest run test/e2e/` selected no tests: the committed default config excludes `test/e2e/**`. A scratch config enabled that directory, pointed the tests at the isolated stack's port, and selected ordinary contract cases. **26 passed, 17 skipped, 0 failed**, across three files. This is a filtered run.

## Dependency, history, and concurrency checks

- `npm audit --json` on the committed clone: exit 0, zero vulnerabilities reported.
- Gitleaks v8.30.1, redacted full-history scan of 37 reachable commits: one `jwt` match, `test/fuzz-payloads/auth-bypass.txt:5` in `e5e0ae360bdb10e44dd4c875a234a218006b8815`. The match is in a test payload; credential validity was not established. The scan exited 1.

| Committed-clone race | Observed |
|---|---|
| 50 buyers for 10 tickets | 10 × 201; 40 × 409 `sold_out`; remaining 0. The ten winning orders paid and issued ten tickets. |
| 20 payments on one three-ticket order | 1 × 200; 19 × 409 `invalid_order_state`; exactly three tickets and one payment ledger row. |
| 20 scans with the same code | 1 × 200; 19 × 409 `already_checked_in`. |
| Ledger after normal refund | Gross/refunded/net: `35000/0/35000` cents before, `35000/2500/32500` after one 201 refund. |
| Promo, seat and transfer races | Blocked on committed `c400f5a`; no valid feature fixtures. |

The committed-clone races used authorized fixtures on the same project as Phase 0. The separate live concurrency Vitest file was also excluded by the default config, so an external scratch driver generated the requested request counts.

### Working-tree runtime checks

After the committed-clone run, a separate scratch build copied the working tree's `src/` into the committed build context. Only the isolated project's app was rebuilt; it used the same test port and DB volume. The running container matched the rebuilt image and returned `200` from `/api/health`.

| Addendum B check | Observed |
|---|---|
| Promo on seated checkout | 201. Subtotal 501, discount 250, fee 50, tax 30, total 331 cents. Pay 200; ticket kept its original seat label `A1`. |
| Try to order the occupied seat | 409 `seat_unavailable`. |
| Transfer and scan the recipient's new code | Transfer 200, recipient ticket read 200, check-in 200. The new code differed from the old one. |
| Two buyers, one promo redemption left | 1 × 201; 1 × 409 `promo_code_exhausted`. |
| Two simultaneous orders from the same promo user | 1 × 201; 1 × 409 `promo_code_already_used`. |
| Overlapping seat orders | 1 × 201; 1 × 409 `seat_unavailable`. |
| Two transfers of the same ticket | In each of five runs, 1 × 200 and 1 × 404 `not_found`. |
| Transfer versus scan with the old code | In each of five runs, transfer 200 and scan 404 `not_found`. The check-in-wins branch was not observed. |
| Transfer versus refund | In each of five runs, transfer 200 followed by refund 201, with a void ticket visible to the new holder. This is the permitted transfer-wins outcome; the refund-wins branch was not observed. |

These checks exercised the Addendum B functionality missing from `c400f5a`. The passing race runs do not settle the expiry-window or visibility findings above.
