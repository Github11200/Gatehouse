# Addendum B — build handoff

Status snapshot for the next agent (human or AI). Read this top to bottom before touching code.
Spec: `/home/arch/Downloads/Addendum B - Promo codes, transfers, seats and fees.md`.
Checklist: `ACCEPTANCE.md` → sections `ADDENDUM B` (75 lines) and `SECURITY & CORRECTNESS INVARIANTS` (28 lines, SEC24–28 are the B gaps).

## How to run
```bash
cd /home/arch/Desktop/code/antler-hackathon
docker compose up -d testdb         # Postgres on 127.0.0.1:55432 (already up)
npm run typecheck                   # tsc --noEmit, must stay clean
npx vitest run <files>              # per-slice; the harness spins a fresh DB and applies schema.sql
npm test                            # full suite (excludes live/fuzz unless RUN_LIVE=1)
```

## Overall progress: ~25% of Addendum B

```
Foundation ............. DONE   config, error codes, webhook type, FULL schema (all B tables/cols)
Slice 1 fees & tax ..... ~90%   pricing wired through order/refund/cancel/event; WAITLIST + LEDGER left; no HTTP test yet
Slice 2 promo codes .... NOT STARTED
Slice 3 reserved seats . NOT STARTED
Slice 4 transfers ...... NOT STARTED
```

## COLLISION HAZARD — read before fanning out
Slices 2, 3, 4 all edit the SAME hot spots:
- `src/routes/orders.ts` → `createOrder` (promo redeem, seat hold, line validation)
- `src/present.ts` (already has the fields; unlikely to re-edit)
- `src/domain/pricing.ts` (slice 2 only: pass real discount)

Do NOT run three agents editing `createOrder` in parallel — they will clobber each other.
Safe parallelism: **slice 4 (transfers) is nearly disjoint** (new file `src/routes/tickets.ts`, no `createOrder` edit) and can run alongside slice 2 OR 3. Slices 2 and 3 should be sequential, or each in its own git worktree merged one at a time. Finish/commit slice 1 first — it is the shared base.

## Schema — ALL of Addendum B is already in `src/db/schema.sql` (applied, tested)
Additive `ALTER … IF NOT EXISTS` / `CREATE TABLE IF NOT EXISTS`, loaded only by `src/db/pool.ts`:
- `events.tax_rate_bps` int 0..2500 default 0
- `ticket_types.fee_cents` bigint default 0, `ticket_types.seated` bool default false
- `order_items.unit_discount_cents / unit_fee_cents / unit_tax_cents` default 0
- `orders.subtotal_cents / discount_cents / fees_cents / tax_cents` default 0, `orders.promo_code_id` text
- `tickets.fee_cents / tax_cents / refunded_cents` default 0, `tickets.seat` text, `tickets.transfer_count` int default 0
- `seats(id, ticket_type_id, label, label_lower, status available|held|sold, order_id, ticket_id)` — UNIQUE(ticket_type_id, label_lower). THE SEAT ROW IS THE LOCK POINT: `SELECT … FOR UPDATE` on it prevents double-sell.
- `promo_codes(id, event_id, code, discount_type, discount_value, max_redemptions, ticket_type_ids text[], starts_at, ends_at, active)` — UNIQUE(event_id, code).
- `promo_redemptions(id, promo_code_id, user_id, order_id, released bool)` — partial UNIQUE INDEX `(promo_code_id, user_id) WHERE NOT released` enforces "one redemption per user" at the DB level. Lock the `promo_codes` row + count `WHERE NOT released` for max_redemptions.

## Config — `src/config.ts` LIMITS (already added, use these, never hardcode)
`promoCodeMin/Max 4/32`, `promoCodePattern`, `discountPercentMin/Max 1/100`, `feeCentsMax 100_000_000`,
`taxRateBpsMax 2_500`, `seatsMax 5_000`, `seatLabelPattern /^[A-Za-z0-9-]{1,10}$/`, `transferMax 3`.
Error codes (in `src/errors.ts`): `invalid_promo_code`(400), `promo_code_taken`/`promo_code_exhausted`/`promo_code_already_used`/`max_redemptions_below_used`/`seat_unavailable`/`transfer_closed`/`transfer_limit_reached`(409).
Webhook type `ticket.transferred` added to `WEBHOOK_EVENT_TYPES`.

## Pricing — `src/domain/pricing.ts` (DONE, unit-tested in `test/unit/pricing.test.ts`)
The ONE place money is computed. Integer cents, no floats.
- `taxCents(base, bps)` = floor((base*bps + 5000)/10000)  ← nearest cent, halves up
- `priceUnit({price_cents, fee_cents, tax_rate_bps, discount_cents?})` → `{price_paid_cents, discount_cents, fee_cents, tax_cents}`
- `discountFor(price, 'percent'|'amount', value)` → per-unit discount (percent floors, amount caps at price)
- `orderTotals(lines)` → `{subtotal, discount, fees, tax, total}`, total = subtotal - discount + fees + tax
Slice 2 wires `discountFor` into `createOrder` and passes `discount_cents` into `priceUnit`. Everything downstream already reads the per-unit breakdown off `order_items`.

## Slice 1 — what's DONE
- `createOrder` (`src/routes/orders.ts`): prices every line via `priceUnit`/`orderTotals`, stores the breakdown on `orders` + `order_items`; `free` now means `total_cents === 0` (a price-0 ticket WITH a fee is not free).
- `issueTickets` (`src/domain/orders.ts`): freezes `price_paid`(=price-discount), `fee_cents`, `tax_cents` onto each ticket. `loadItems` selects the new unit columns.
- `refundTickets` (`src/domain/refunds.ts`): normal refund = `price_paid + tax` (fee kept); `includeFees=true` = `+ fee` (event cancel). Stamps `tickets.refunded_cents`; refund `amount_cents` = Σ that; ledger refund row = that sum.
- `cancel.ts`: passes `includeFees=true`.
- `events.ts`: `tax_rate_bps` on event create/PATCH, `fee_cents` on ticket-type create/PATCH. `presentTicketType`/`presentEvent`/`presentOrder`/`presentTicket` all carry the new fields (`src/present.ts`).

## Slice 1 — what's LEFT (do these to close slice 1)
1. **Waitlist** (`src/domain/waitlist.ts`): `promoteWaitlist` still inserts orders with only `total_cents` and `unit_price_cents`. Must price fee+tax like `createOrder` (read `tt.fee_cents`, `e.tax_rate_bps`; set `subtotal/fees/tax/total` on the order and `unit_fee/tax_cents` on the item). Promotions never use promo codes (discount 0).
2. **Ledger summary** (`src/routes/refunds.ts` GET `/ledger`): add `fees_cents` and `tax_cents` to `summary` (fees+tax charged and not refunded). Spec redefines `refunded_cents` = Σ `tickets.refunded_cents` over void tickets (currently Σ refund ledger rows — reconcile; they should match since refund rows now use the same amount). `gross_cents` = Σ total of every order ever paid.
3. **CSV import** (`src/domain/csv.ts` + its route): imported tickets must have price/fee/tax = 0. Column defaults give 0, but VERIFY the import path doesn't set price_cents from the ticket type. (Addendum §2 last bullet.)
4. **HTTP test** `test/fees-tax.test.ts`: order with taxed event + fee → assert subtotal/discount/fees/tax/total and per-ticket fee/tax; refund keeps fee; event-cancel refunds fee; price-0+fee not free.

## Slice 2 — promo codes (NOT STARTED)
Routes under `/api/orgs/{orgId}/events/{eventId}/promo-codes` (POST/GET/PATCH) — mirror team-authorized event routes in `events.ts` (`memberEvent`, `canCoverTeam`). New file `src/domain/promo.ts` + `src/routes/promo.ts` (register in `src/routes/index.ts`).
- Code: 4–32 `[A-Za-z0-9-]`, stored UPPER, unique per event (409 `promo_code_taken`), matched case-insensitively.
- PATCH only `max_redemptions`/`ends_at`/`active` (else 400); lowering max below current redemptions → 409 `max_redemptions_below_used`; no delete.
- Redeem in `createOrder`: optional `promo_code` in body. Lock `promo_codes` row FOR UPDATE; validate exists/active/in-window/applies-to-a-line-type (all four → 400 `invalid_promo_code`, SAME message); max_redemptions reached → 409 `promo_code_exhausted`; second order same user+code while first pending/paid → 409 `promo_code_already_used`. Insert `promo_redemptions` row (partial unique index is the backstop). Set `orders.promo_code_id`. Apply `discountFor` only to eligible ticket types.
- Release redemption (set `released=true`) on order expiry (`src/workers/expiry.ts`) and cancel (`orders.ts` cancel). NOT on refund.
- Idempotency: `promo_code` is part of the body hash (change `sha256({event_id, items})` → include `promo_code`). Different/absent code on replay → 409 `idempotency_conflict`. Replay must not insert a second redemption.
- `presentOrder` takes a `promoCode` arg already (pass the code string).

## Slice 3 — reserved seats (NOT STARTED)
- Ticket type create with `seats: [labels]` instead of `quantity` (both or neither → 400). Set `seated=true`, `quantity=len(seats)`, insert `seats` rows. `seats`/`quantity` on PATCH of a seated type → 400. Seats immutable.
- `remaining` for seated types = count of `available` seats (NOT `REMAINING_SQL`). Branch in `ticketTypes()`/`presentTicketType`.
- Seat map: `GET /api/events/{eventId}/ticket-types/{ttId}/seats` (published only) → paginated `{label, status}` in creation order.
- Order line for seated type sends `seats: [...]` not `quantity`. Validate: quantity-for-seated / seats-for-unseated / unknown label / dup seat in one order → 400 `validation_error`. Lock requested seat rows FOR UPDATE; any not available → 409 `seat_unavailable`, hold nothing. `max_per_order` counts seats. Idempotency: sort seats so order doesn't matter. Each ticket gets its `seat`; unseated → null.
- Waitlist: freed seat → first in line as pending order for that seat. CSV import of seated type → row error. Transfer keeps seat. Export gains `seat` column after `ticket_type`; check-in/attendee lists show seat.

## Slice 4 — transfers (NOT STARTED, most disjoint — safe to parallelize)
New file `src/routes/tickets.ts` (register in `index.ts`):
- `POST /api/tickets/{ticketId}/transfer` `{to_email}` by current holder → 200 `{ticket}`. `GET /api/tickets/{ticketId}` by current holder → 200.
- Holder = authed user whose email == `tickets.holder_email` (ci). Anyone else → 404 (incl. original buyer after transfer).
- Only `valid` ticket (void → 409 `ticket_void`, checked_in → 409 `ticket_checked_in`). Only while event published & not started (else 409 `transfer_closed`). `to_email` valid & != current (else 400). Max 3 transfers (4th → 409 `transfer_limit_reached`).
- Transfer: set `holder_email`, issue NEW `code` (`newTicketCode()`), `transfer_count += 1`; keep id/order/seat/money. Old code 404s on check-in. Lock the ticket row FOR UPDATE and re-check status → races resolve to exactly one winner.
- Fires `ticket.transferred` webhook: `data` = ticket WITHOUT code + `from_email` + `to_email`.
- Code visibility: after transfer only new holder + org owners/staff see new code. `GET /orders/{id}` & `/me/orders` show buyer every ticket but omit `code` for tickets someone else now holds (use `presentTicket(t, false)` when `holder_email != buyer`). Attendee lists/exports show current holder.

## Known test gap to fix during freeze hardening
SEC #9: "ticket codes never in webhook payloads" is only asserted behind env-gated e2e (`QA_WEBHOOK_URL`). Add an unconditional assertion in `test/webhooks.test.ts` — matters for the new `ticket.transferred` payload too.
