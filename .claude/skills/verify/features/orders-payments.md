# Orders and payments

## Sub-features
Order create (all-or-nothing, holds for `ORDER_HOLD_SECONDS`), `Idempotency-Key` replay and conflict, promo codes, seated lines, pay with the mock cards, expiry, refunds, ledger summary with `fees_cents` and `tax_cents`.

## How to get to it (user POV)
A buyer opens a published event, picks ticket types (or seats), and maybe enters a promo code. They get a pending order and pay with a card. Later the owner refunds tickets and reads the ledger.

## Driving it with curl
```sh
curl -s -XPOST $B/api/events/$EV/orders -H "Authorization: Bearer $T" -H 'Idempotency-Key: k1' \
  -H 'Content-Type: application/json' -d '{"items":[{"ticket_type_id":"'$TT'","quantity":2}],"promo_code":"SAVE10"}'
curl -s -XPOST $B/api/orders/$ORD/pay -H "Authorization: Bearer $T" -H 'Content-Type: application/json' -d '{"card_number":"4242424242424242"}'
curl -s -XPOST $B/api/orgs/$ORG/orders/$ORD/refunds -H "Authorization: Bearer $OWNER" -H 'Idempotency-Key: r1' \
  -H 'Content-Type: application/json' -d '{"ticket_ids":["'$TKT'"]}'
curl -s $B/api/orgs/$ORG/ledger -H "Authorization: Bearer $OWNER" | jq .summary
```

## Gotchas
- A pending order has `tickets: []`. Tickets, and their `seat` labels, appear only after payment.
- Tax is rounded per ticket, with halves rounded up. For example, (2250 + 300) × 13% = 331.5, which becomes 332.
- A refund keeps the fee. Cancelling the event later also returns that kept fee, so the order nets to 0 (`src/routes/cancel.ts`).
- On this laptop, `example.com` resolves to `::1`, so webhook URLs on it get 400. Use a public IP literal instead.
