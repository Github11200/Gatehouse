# Transfers

## Sub-features
`POST /api/tickets/{id}/transfer` and `GET /api/tickets/{id}`. Code rotation, the 3-transfer limit, `transfer_closed` on draft or cancelled events, and code hiding in the buyer's order view.

## How to get to it (user POV)
A ticket holder gives a ticket to a friend by email. The friend logs in and sees it in `/api/me/tickets` with a new code. Staff check the friend in with that new code.

## Driving it with curl
```sh
curl -s -XPOST $B/api/tickets/$TKT/transfer -H "Authorization: Bearer $HOLDER" -H 'Content-Type: application/json' -d '{"to_email":"friend@example.com"}'
curl -s $B/api/tickets/$TKT -H "Authorization: Bearer $FRIEND" | jq -r .ticket.code     # the new code
curl -s -XPOST $B/api/orgs/$ORG/events/$EV/check-in -H "Authorization: Bearer $STAFF" -H 'Content-Type: application/json' -d '{"code":"'$NEW'"}'
```

## Gotchas
- The transfer response goes to the old holder, so it has no `code`. Read the new code as the new holder.
- `transfer_closed` needs a valid ticket on a non-published event. A comp ticket from CSV import on a draft event is the easy way to get one. On a cancelled or already started event you also get `transfer_closed` (checked before `ticket_void`), so `ticket_void` needs a published, not-started event.
- The old code returns 404 at check-in, the same as an unknown code.
