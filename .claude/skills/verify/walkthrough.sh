#!/usr/bin/env bash
# Drive the live Gatehouse API with curl + jq and print one TSV line per check.
# Usage: walkthrough.sh [main|expiry|webhook]   (default main)
#   main     happy path + every error path; needs the default env.
#   expiry   needs the app started with ORDER_HOLD_SECONDS=2.
#   webhook  needs WEBHOOK_ALLOWED_HOSTS=host.docker.internal and the app able to
#            reach the host (extra_hosts host.docker.internal:host-gateway).
# Env: BASE (default http://localhost:8080), OUT (evidence dir, default /tmp/gatehouse-verify),
#      HOOK_PORT (receiver port, default 18999).
# Exit status: 1 if any line is FAIL.
set -uo pipefail
BASE=${BASE:-http://localhost:8080}
OUT=${OUT:-/tmp/gatehouse-verify}
HOOK_PORT=${HOOK_PORT:-18999}
SECTION=${1:-main}
mkdir -p "$OUT"
LOG="$OUT/$SECTION.log"; : >"$LOG"
RESP="$OUT/.resp"
FAILS=0 N=0 ST="" R="" H=""
RUN=$(date +%s)$RANDOM

printf 'step\tmethod\tpath\texp_status\tstatus\texp_code\tcode\tresult\n'

line() { # step method path exp_status status exp_code code
  local res=PASS
  [[ "$4" == "$5" && "$6" == "$7" ]] || { res=FAIL; FAILS=$((FAILS+1)); }
  N=$((N+1))
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$res"
}

# req STEP METHOD PATH EXP_STATUS EXP_CODE TOKEN BODY [extra curl args...]
# Sets ST (status), R (body), H (response headers). EXP_CODE "-" means no error body expected.
req() {
  local step=$1 method=$2 path=$3 exp=$4 expcode=$5 tok=$6 body=$7; shift 7
  local args=(-s -o "$RESP" -D "$RESP.h" -w '%{http_code}' -X "$method" "$BASE/api$path")
  [[ -n "$tok" ]] && args+=(-H "Authorization: Bearer $tok")
  [[ -n "$body" ]] && args+=(-H 'Content-Type: application/json' --data-binary "$body")
  ST=$(curl "${args[@]}" "$@"); R=$(tr -d '\0' <"$RESP"); H=$(cat "$RESP.h")
  local code
  code=$(jq -r '.error.code // "-"' <"$RESP" 2>/dev/null) || code="-"
  [[ -n "$code" ]] || code="-"
  printf '### %s %s %s -> %s\n%s\n' "$step" "$method" "$path" "$ST" "$R" | head -c 4000 >>"$LOG"; echo >>"$LOG"
  line "$step" "$method" "$path" "$exp" "$ST" "$expcode" "$code"
}

# chk STEP DESCRIPTION EXPECTED ACTUAL  - assert on response content
chk() { line "$1" CHECK "$2" "$3" "$4" - -; }

j() { jq -r "$1" <<<"$R"; }

register() { # register PREFIX name -> sets ${PREFIX}_TOK ${PREFIX}_ID ${PREFIX}_EMAIL
  local email
  email="$(tr '[:upper:]' '[:lower:]' <<<"$1")-$RUN@example.com"
  req "register $1" POST /auth/register 201 - "" "{\"email\":\"$email\",\"password\":\"correct-horse-battery\",\"name\":\"$2\"}"
  printf -v "${1}_TOK" '%s' "$(j .token)"; printf -v "${1}_ID" '%s' "$(j .user.id)"; printf -v "${1}_EMAIL" '%s' "$email"
}

new_event() { # new_event TOK ORG TITLE EXTRA_JSON -> EID
  req "create event $3" POST "/orgs/$2/events" 201 - "$1" \
    "{\"title\":\"$3\",\"description\":\"d\",\"timezone\":\"America/Toronto\",\"starts_at_local\":\"2027-06-01T19:00\",\"ends_at_local\":\"2027-06-01T22:00\"$4}"
  EID=$(j .event.id)
}

png() { python3 -c 'import sys,zlib,struct
def c(t,d): return struct.pack(">I",len(d))+t+d+struct.pack(">I",zlib.crc32(t+d)&0xffffffff)
sys.stdout.buffer.write(b"\x89PNG\r\n\x1a\n"+c(b"IHDR",struct.pack(">IIBBBBB",1,1,8,2,0,0,0))+c(b"IDAT",zlib.compress(b"\x00\xff\x00\x00"))+c(b"IEND",b""))' >"$1"; }

main() {
  # --- auth
  register OWN Owner; register STAFF Staff; register BUY Buyer; register BUY2 Buyer2
  register X Outsider; register W Waiter; register R1 Rec1; register R2 Rec2; register R3 Rec3
  req "duplicate email (case)" POST /auth/register 409 email_taken "" "{\"email\":\"OWN-$RUN@EXAMPLE.com\",\"password\":\"correct-horse-battery\",\"name\":\"x\"}"
  req login POST /auth/login 200 - "" "{\"email\":\"$OWN_EMAIL\",\"password\":\"correct-horse-battery\"}"
  req "me" GET /me 200 - "$OWN_TOK" ""
  chk "me" "me.user has no password/token" "null" "$(j '.user.password_hash // .user.token // .user.password')"
  register TMP Temp
  req "logout" POST /auth/logout 204 - "$TMP_TOK" ""
  req "old token after logout" GET /me 401 unauthenticated "$TMP_TOK" ""
  req "missing token" GET /me 401 unauthenticated "" ""
  req "garbage token" GET /me 401 unauthenticated "garbage.$RUN" ""
  req "malformed JSON" POST /orgs 400 validation_error "$OWN_TOK" '{"name": "x", "slug":'

  # --- org, members, teams
  local SLUG="org-$RUN"
  req "org create" POST /orgs 201 - "$OWN_TOK" "{\"name\":\"Org\",\"slug\":\"$SLUG\"}"; ORG=$(j .org.id)
  req "duplicate slug" POST /orgs 409 slug_taken "$X_TOK" "{\"name\":\"Dup\",\"slug\":\"$SLUG\"}"
  req "other org create" POST /orgs 201 - "$X_TOK" "{\"name\":\"Other\",\"slug\":\"x-$RUN\"}"
  req "member add staff" POST "/orgs/$ORG/members" 201 - "$OWN_TOK" "{\"email\":\"$STAFF_EMAIL\",\"role\":\"staff\"}"
  req "team create" POST "/orgs/$ORG/teams" 201 - "$OWN_TOK" '{"name":"Toronto"}'; TEAM=$(j .team.id)
  req "child team create" POST "/orgs/$ORG/teams" 201 - "$OWN_TOK" "{\"name\":\"Music\",\"parent_team_id\":\"$TEAM\"}"; CHILD=$(j .team.id)
  chk "child team" "parent_team_id" "$TEAM" "$(j .team.parent_team_id)"
  req "team member add" POST "/orgs/$ORG/teams/$CHILD/members" 201 - "$OWN_TOK" "{\"user_id\":\"$STAFF_ID\",\"role\":\"member\"}"

  # --- event + ticket types
  new_event "$OWN_TOK" "$ORG" Main ",\"team_id\":\"$CHILD\",\"tax_rate_bps\":1300"; EV=$EID
  chk "event create" "team_id, tax_rate_bps, status" "$CHILD 1300 draft" "$(j '"\(.event.team_id) \(.event.tax_rate_bps) \(.event.status)"')"
  req "public detail of draft" GET "/events/$EV" 404 not_found "" ""
  req "ticket type GA" POST "/orgs/$ORG/events/$EV/ticket-types" 201 - "$OWN_TOK" '{"name":"GA","price_cents":2500,"fee_cents":300,"quantity":10}'; GA=$(j .ticket_type.id)
  req "seated ticket type" POST "/orgs/$ORG/events/$EV/ticket-types" 201 - "$OWN_TOK" '{"name":"Seats","price_cents":1000,"seats":["A1","A2","A3"]}'; SEAT=$(j .ticket_type.id)
  chk "seated ticket type" "seated quantity" "true 3" "$(j '"\(.ticket_type.seated) \(.ticket_type.quantity)"')"
  req "ticket type limited" POST "/orgs/$ORG/events/$EV/ticket-types" 201 - "$OWN_TOK" '{"name":"Limited","price_cents":500,"quantity":1}'; LIM=$(j .ticket_type.id)
  req "publish" POST "/orgs/$ORG/events/$EV/publish" 200 - "$STAFF_TOK" ""
  chk "publish" "status" published "$(j .event.status)"
  req "public list by org" GET "/events?org=$SLUG" 200 - "" ""
  chk "public list" "contains event" "$EV" "$(j ".items[] | select(.id==\"$EV\") | .id")"
  req "public detail" GET "/events/$EV" 200 - "" ""
  chk "public detail" "tax_rate_bps, GA fee_cents" "1300 300" "$(j "\"\(.event.tax_rate_bps) \(.ticket_types[] | select(.id==\"$GA\") | .fee_cents)\"")"

  # --- order, idempotency, payment
  local K1="k1-$RUN" OB="{\"items\":[{\"ticket_type_id\":\"$GA\",\"quantity\":2}]}"
  req "order create" POST "/events/$EV/orders" 201 - "$BUY_TOK" "$OB" -H "Idempotency-Key: $K1"; ORD=$(j .order.id)
  chk "order totals" "subtotal discount fees tax total status" "5000 0 600 728 6328 pending" \
    "$(j '"\(.order.subtotal_cents) \(.order.discount_cents) \(.order.fees_cents) \(.order.tax_cents) \(.order.total_cents) \(.order.status)"')"
  req "order replay" POST "/events/$EV/orders" 201 - "$BUY_TOK" "{\"items\":[{\"ticket_type_id\":\"$GA\",\"quantity\":1},{\"ticket_type_id\":\"$GA\",\"quantity\":1}]}" -H "Idempotency-Key: $K1"
  chk "order replay" "same order id" "$ORD" "$(j .order.id)"
  req "idempotency conflict" POST "/events/$EV/orders" 409 idempotency_conflict "$BUY_TOK" "{\"items\":[{\"ticket_type_id\":\"$GA\",\"quantity\":3}]}" -H "Idempotency-Key: $K1"
  req "missing Idempotency-Key" POST "/events/$EV/orders" 400 validation_error "$BUY_TOK" "$OB"
  req "pay declined" POST "/orders/$ORD/pay" 402 payment_declined "$BUY_TOK" '{"card_number":"4000000000000002"}'
  req "order after decline" GET "/orders/$ORD" 200 - "$BUY_TOK" ""
  chk "order after decline" status pending "$(j .order.status)"
  req "pay bad card" POST "/orders/$ORD/pay" 400 invalid_card "$BUY_TOK" '{"card_number":"1234"}'
  req "pay" POST "/orders/$ORD/pay" 200 - "$BUY_TOK" '{"card_number":"4242424242424242"}'
  chk "pay" "status, tickets" "paid 2" "$(j '"\(.order.status) \(.tickets|length)"')"
  chk "pay" "no full card number in body" "" "$(grep -o 4242424242424242 <<<"$R")"
  T1=$(j '.tickets[0].id'); T2=$(j '.tickets[1].id'); T1CODE=$(j '.tickets[0].code')
  req "double pay" POST "/orders/$ORD/pay" 409 invalid_order_state "$BUY_TOK" '{"card_number":"4242424242424242"}'
  req "GET order" GET "/orders/$ORD" 200 - "$BUY_TOK" ""
  req "staff GET order" GET "/orders/$ORD" 200 - "$STAFF_TOK" ""
  req "me/orders" GET /me/orders 200 - "$BUY_TOK" ""
  chk "me/orders" "contains order" "$ORD" "$(j ".items[] | select(.id==\"$ORD\") | .id")"
  req "me/tickets" GET /me/tickets 200 - "$BUY_TOK" ""
  chk "me/tickets" "ticket count" 2 "$(j '.items|length')"

  # --- cross-tenant + role errors
  req "cross-tenant org" GET "/orgs/$ORG" 404 not_found "$X_TOK" ""
  req "cross-tenant event" GET "/orgs/$ORG/events/$EV" 404 not_found "$X_TOK" ""
  req "cross-tenant order" GET "/orders/$ORD" 404 not_found "$X_TOK" ""
  req "cross-tenant ledger" GET "/orgs/$ORG/ledger" 404 not_found "$X_TOK" ""
  req "staff refund" POST "/orgs/$ORG/orders/$ORD/refunds" 403 forbidden "$STAFF_TOK" "{\"ticket_ids\":[\"$T2\"]}" -H "Idempotency-Key: sr-$RUN"
  req "staff ledger" GET "/orgs/$ORG/ledger" 403 forbidden "$STAFF_TOK" ""

  # --- promo codes
  req "promo create" POST "/orgs/$ORG/events/$EV/promo-codes" 201 - "$OWN_TOK" '{"code":"save10","discount_type":"percent","discount_value":10}'
  chk "promo create" "code upper-cased" SAVE10 "$(j .promo_code.code)"
  req "promo create single-use" POST "/orgs/$ORG/events/$EV/promo-codes" 201 - "$OWN_TOK" '{"code":"ONCE","discount_type":"amount","discount_value":500,"max_redemptions":1}'
  req "promo order" POST "/events/$EV/orders" 201 - "$BUY2_TOK" "{\"items\":[{\"ticket_type_id\":\"$GA\",\"quantity\":1}],\"promo_code\":\"Save10\"}" -H "Idempotency-Key: p1-$RUN"
  # 2500 - 250 = 2250; fee 300; tax round(2550 * 0.13) = 332 (331.5 rounds up); total 2882
  chk "promo order" "discount fees tax total" "250 300 332 2882" "$(j '"\(.order.discount_cents) \(.order.fees_cents) \(.order.tax_cents) \(.order.total_cents)"')"
  req "promo_code_already_used" POST "/events/$EV/orders" 409 promo_code_already_used "$BUY2_TOK" "{\"items\":[{\"ticket_type_id\":\"$GA\",\"quantity\":1}],\"promo_code\":\"SAVE10\"}" -H "Idempotency-Key: p2-$RUN"
  req "promo single-use order" POST "/events/$EV/orders" 201 - "$W_TOK" "{\"items\":[{\"ticket_type_id\":\"$GA\",\"quantity\":1}],\"promo_code\":\"ONCE\"}" -H "Idempotency-Key: p3-$RUN"
  req "promo_code_exhausted" POST "/events/$EV/orders" 409 promo_code_exhausted "$BUY2_TOK" "{\"items\":[{\"ticket_type_id\":\"$GA\",\"quantity\":1}],\"promo_code\":\"ONCE\"}" -H "Idempotency-Key: p4-$RUN"
  req "invalid_promo_code" POST "/events/$EV/orders" 400 invalid_promo_code "$BUY2_TOK" "{\"items\":[{\"ticket_type_id\":\"$GA\",\"quantity\":1}],\"promo_code\":\"NOPE\"}" -H "Idempotency-Key: p5-$RUN"

  # --- seats
  req "seated order" POST "/events/$EV/orders" 201 - "$BUY_TOK" "{\"items\":[{\"ticket_type_id\":\"$SEAT\",\"seats\":[\"A1\",\"A2\"]}]}" -H "Idempotency-Key: s1-$RUN"
  local SORD; SORD=$(j .order.id)
  req "seat_unavailable" POST "/events/$EV/orders" 409 seat_unavailable "$BUY2_TOK" "{\"items\":[{\"ticket_type_id\":\"$SEAT\",\"seats\":[\"a1\"]}]}" -H "Idempotency-Key: s2-$RUN"
  req "seat map" GET "/events/$EV/ticket-types/$SEAT/seats" 200 - "" ""
  chk "seat map" "statuses" "held,held,available" "$(j '[.items[].status]|join(",")')"
  req "pay seated order" POST "/orders/$SORD/pay" 200 - "$BUY_TOK" '{"card_number":"4242424242424242"}'
  chk "pay seated order" "ticket seats, total" "A1,A2 2260" "$(j '"\([.tickets[].seat]|sort|join(",")) \(.order.total_cents)"')"
  req "seat map after pay" GET "/events/$EV/ticket-types/$SEAT/seats" 200 - "" ""
  chk "seat map after pay" "statuses" "sold,sold,available" "$(j '[.items[].status]|join(",")')"

  # --- sold out + waitlist
  req "limited order" POST "/events/$EV/orders" 201 - "$BUY_TOK" "{\"items\":[{\"ticket_type_id\":\"$LIM\",\"quantity\":1}]}" -H "Idempotency-Key: l1-$RUN"
  req "sold_out" POST "/events/$EV/orders" 409 sold_out "$BUY2_TOK" "{\"items\":[{\"ticket_type_id\":\"$LIM\",\"quantity\":1}]}" -H "Idempotency-Key: l2-$RUN"
  req "waitlist not_sold_out" POST "/events/$EV/ticket-types/$GA/waitlist" 409 not_sold_out "$W_TOK" ""
  req "waitlist join" POST "/events/$EV/ticket-types/$LIM/waitlist" 201 - "$W_TOK" ""
  chk "waitlist join" position 1 "$(j .position)"
  req "waitlist join twice" POST "/events/$EV/ticket-types/$LIM/waitlist" 409 already_on_waitlist "$W_TOK" ""
  req "waitlist me" GET "/events/$EV/ticket-types/$LIM/waitlist/me" 200 - "$W_TOK" ""
  req "waitlist leave" DELETE "/events/$EV/ticket-types/$LIM/waitlist" 204 - "$W_TOK" ""
  req "waitlist me after leave" GET "/events/$EV/ticket-types/$LIM/waitlist/me" 404 not_found "$W_TOK" ""

  # --- transfers + check-in
  req "transfer" POST "/tickets/$T1/transfer" 200 - "$BUY_TOK" "{\"to_email\":\"$R1_EMAIL\"}"
  chk "transfer" "transfer_count, holder, code hidden from old holder" "1 $R1_EMAIL null" "$(j '"\(.ticket.transfer_count) \(.ticket.holder_email) \(.ticket.code)"')"
  req "new holder GET ticket" GET "/tickets/$T1" 200 - "$R1_TOK" ""
  T1NEW=$(j .ticket.code)
  chk "new holder GET ticket" "new code issued" true "$(j ".ticket.code != \"$T1CODE\" and .ticket.code != null")"
  req "new holder me/tickets" GET /me/tickets 200 - "$R1_TOK" ""
  chk "new holder me/tickets" "has ticket" "$T1" "$(j ".items[] | select(.id==\"$T1\") | .id")"
  req "old holder me/tickets" GET /me/tickets 200 - "$BUY_TOK" ""
  chk "old holder me/tickets" "ticket gone" "" "$(j ".items[] | select(.id==\"$T1\") | .id")"
  req "old holder GET ticket" GET "/tickets/$T1" 404 not_found "$BUY_TOK" ""
  req "buyer order hides new code" GET "/orders/$ORD" 200 - "$BUY_TOK" ""
  chk "buyer order hides new code" "code of transferred ticket" null "$(j ".tickets[] | select(.id==\"$T1\") | .code")"
  req "check-in old code" POST "/orgs/$ORG/events/$EV/check-in" 404 not_found "$STAFF_TOK" "{\"code\":\"$T1CODE\"}"
  req "check-in new code" POST "/orgs/$ORG/events/$EV/check-in" 200 - "$STAFF_TOK" "{\"code\":\"$T1NEW\"}"
  chk "check-in new code" status checked_in "$(j .ticket.status)"
  req "double check-in" POST "/orgs/$ORG/events/$EV/check-in" 409 already_checked_in "$STAFF_TOK" "{\"code\":\"$T1NEW\"}"
  req "transfer checked-in" POST "/tickets/$T1/transfer" 409 ticket_checked_in "$R1_TOK" "{\"to_email\":\"$R2_EMAIL\"}"
  req "transfer 1/3" POST "/tickets/$T2/transfer" 200 - "$BUY_TOK" "{\"to_email\":\"$R1_EMAIL\"}"
  req "transfer 2/3" POST "/tickets/$T2/transfer" 200 - "$R1_TOK" "{\"to_email\":\"$R2_EMAIL\"}"
  req "transfer 3/3" POST "/tickets/$T2/transfer" 200 - "$R2_TOK" "{\"to_email\":\"$R3_EMAIL\"}"
  req "transfer_limit_reached" POST "/tickets/$T2/transfer" 409 transfer_limit_reached "$R3_TOK" "{\"to_email\":\"$R1_EMAIL\"}"
  req "transfer to self" POST "/tickets/$T2/transfer" 400 validation_error "$R3_TOK" "{\"to_email\":\"$R3_EMAIL\"}"

  # --- refunds + ledger (paid: ORD total 6328 = 5000+600 fees+728 tax; seated 2260 = 2000+260 tax)
  req "refund" POST "/orgs/$ORG/orders/$ORD/refunds" 201 - "$OWN_TOK" "{\"ticket_ids\":[\"$T2\"]}" -H "Idempotency-Key: r1-$RUN"
  RF=$(j .refund.id)
  chk "refund" "amount (fee kept), order status" "2864 partially_refunded" "$(j '"\(.refund.amount_cents) \(.order.status)"')"
  req "refund replay" POST "/orgs/$ORG/orders/$ORD/refunds" 201 - "$OWN_TOK" "{\"ticket_ids\":[\"$T2\"]}" -H "Idempotency-Key: r1-$RUN"
  chk "refund replay" "same refund id" "$RF" "$(j .refund.id)"
  req "refund already void" POST "/orgs/$ORG/orders/$ORD/refunds" 409 already_refunded "$OWN_TOK" "{\"ticket_ids\":[\"$T2\"]}" -H "Idempotency-Key: r2-$RUN"
  req "refund checked-in" POST "/orgs/$ORG/orders/$ORD/refunds" 409 ticket_checked_in "$OWN_TOK" "{\"ticket_ids\":[\"$T1\"]}" -H "Idempotency-Key: r3-$RUN"
  req "transfer void ticket" POST "/tickets/$T2/transfer" 409 ticket_void "$R3_TOK" "{\"to_email\":\"$R1_EMAIL\"}"
  req "ledger" GET "/orgs/$ORG/ledger" 200 - "$OWN_TOK" ""
  chk "ledger" "gross refunded net fees tax" "8588 2864 5724 600 624" \
    "$(j '"\(.summary.gross_cents) \(.summary.refunded_cents) \(.summary.net_cents) \(.summary.fees_cents) \(.summary.tax_cents)"')"
  chk "ledger" "entries payment,refund" "payment:6328,payment:2260,refund:2864" "$(j '[.items[] | "\(.type):\(.amount_cents)"]|join(",")')"

  # --- CSV import/export
  printf 'email,name,ticket_type\n%s,Comp Guest,GA\nseat@example.com,Seat Guest,Seats\n' "$R2_EMAIL" >"$OUT/import.csv"
  req "csv import" POST "/orgs/$ORG/events/$EV/attendees/import" 200 - "$STAFF_TOK" "" -F "file=@$OUT/import.csv;type=text/csv"
  chk "csv import" "imported, error rows" "1 2" "$(j '"\(.imported) \([.errors[].row]|join(","))"')"
  req "csv export" GET "/orgs/$ORG/events/$EV/attendees.csv" 200 - "$STAFF_TOK" ""
  cp "$RESP" "$OUT/export.csv"
  chk "csv export" "content-type text/csv" yes "$(grep -qi '^content-type: text/csv' <<<"$H" && echo yes)"
  chk "csv export" "header" "ticket_id,email,name,ticket_type,seat,status,checked_in_at" "$(head -1 "$RESP" | tr -d '\r')"
  chk "csv export" "no ticket codes" "" "$(grep -oF "$T1NEW" "$RESP")"

  # --- cover
  png "$OUT/cover.png"
  req "cover upload" PUT "/orgs/$ORG/events/$EV/cover" 200 - "$STAFF_TOK" "" -F "file=@$OUT/cover.png;filename=x.txt;type=text/plain"
  req "cover get" GET "/events/$EV/cover" 200 - "" ""
  chk "cover get" "content-type image/png, bytes match" "yes" "$(grep -qi '^content-type: image/png' <<<"$H" && cmp -s "$RESP" "$OUT/cover.png" && echo yes)"
  printf 'GIF89a not an image' >"$OUT/not.png"
  req "cover non-image" PUT "/orgs/$ORG/events/$EV/cover" 400 unsupported_media_type "$STAFF_TOK" "" -F "file=@$OUT/not.png;type=image/png"

  # --- webhooks (registration only; delivery is the webhook section)
  # public IP literal: this laptop's resolver maps example.com to ::1, and waitlist.promoted never fires here
  req "webhook create" POST "/orgs/$ORG/webhooks" 201 - "$OWN_TOK" '{"url":"https://93.184.215.14/hook","events":["waitlist.promoted"]}'
  WH=$(j .webhook.id)
  chk "webhook create" "secret returned" true "$(j '(.secret|type)=="string" and (.secret|length)>0')"
  req "webhook list" GET "/orgs/$ORG/webhooks" 200 - "$OWN_TOK" ""
  chk "webhook list" "no secret field" "" "$(j '.items[] | .secret // empty')"
  req "webhook deliveries" GET "/orgs/$ORG/webhooks/$WH/deliveries" 200 - "$OWN_TOK" ""
  req "webhook loopback url" POST "/orgs/$ORG/webhooks" 400 validation_error "$OWN_TOK" '{"url":"http://127.0.0.1/","events":["order.paid"]}'
  req "webhook metadata url" POST "/orgs/$ORG/webhooks" 400 validation_error "$OWN_TOK" '{"url":"http://169.254.169.254/","events":["order.paid"]}'

  # --- transfer_closed on a draft event (comp ticket via CSV import)
  new_event "$OWN_TOK" "$ORG" Draft ""; local DEV=$EID
  req "draft ticket type" POST "/orgs/$ORG/events/$DEV/ticket-types" 201 - "$OWN_TOK" '{"name":"GA","price_cents":100,"quantity":5}'
  printf 'email,name,ticket_type\n%s,Comp,GA\n' "$R3_EMAIL" >"$OUT/draft.csv"
  req "draft csv import" POST "/orgs/$ORG/events/$DEV/attendees/import" 200 - "$OWN_TOK" "" -F "file=@$OUT/draft.csv"
  req "draft me/tickets" GET /me/tickets 200 - "$R3_TOK" ""
  local DT; DT=$(j ".items[] | select(.event_id==\"$DEV\") | .id")
  req "transfer_closed (draft)" POST "/tickets/$DT/transfer" 409 transfer_closed "$R3_TOK" "{\"to_email\":\"$R1_EMAIL\"}"

  # --- event cancel
  req "staff cancel event" POST "/orgs/$ORG/events/$EV/cancel" 403 forbidden "$STAFF_TOK" ""
  req "cancel event" POST "/orgs/$ORG/events/$EV/cancel" 200 - "$OWN_TOK" ""
  chk "cancel event" status cancelled "$(j .event.status)"
  req "order after cancel" GET "/orders/$ORD" 200 - "$BUY_TOK" ""
  chk "order after cancel" "status, all tickets void" "refunded true" "$(j '"\(.order.status) \(all(.tickets[]; .status=="void"))"')"
  req "ledger after cancel" GET "/orgs/$ORG/ledger" 200 - "$OWN_TOK" ""
  # cancel refunds T1 in full (3164), the seated order (2260) and also tops up T2's kept fee (300):
  # src/routes/cancel.ts reads "refunds everything paid, fees included" as net 0 after cancel.
  chk "ledger after cancel" "gross refunded net fees tax" "8588 8588 0 0 0" \
    "$(j '"\(.summary.gross_cents) \(.summary.refunded_cents) \(.summary.net_cents) \(.summary.fees_cents) \(.summary.tax_cents)"')"
  req "order on cancelled event" POST "/events/$EV/orders" 404 not_found "$BUY2_TOK" "{\"items\":[{\"ticket_type_id\":\"$GA\",\"quantity\":1}]}" -H "Idempotency-Key: c1-$RUN"
  req "public detail cancelled" GET "/events/$EV" 404 not_found "" ""
}

expiry() {
  register EXO Owner; register EXB Buyer
  req "org create" POST /orgs 201 - "$EXO_TOK" "{\"name\":\"Exp\",\"slug\":\"exp-$RUN\"}"; local O; O=$(j .org.id)
  new_event "$EXO_TOK" "$O" Expiry ""; local E=$EID
  req "ticket type" POST "/orgs/$O/events/$E/ticket-types" 201 - "$EXO_TOK" '{"name":"GA","price_cents":1000,"quantity":1}'; local TT; TT=$(j .ticket_type.id)
  req "publish" POST "/orgs/$O/events/$E/publish" 200 - "$EXO_TOK" ""
  req "order create" POST "/events/$E/orders" 201 - "$EXB_TOK" "{\"items\":[{\"ticket_type_id\":\"$TT\",\"quantity\":1}]}" -H "Idempotency-Key: e1-$RUN"
  local OID; OID=$(j .order.id)
  sleep 3
  req "pay expired order" POST "/orders/$OID/pay" 409 invalid_order_state "$EXB_TOK" '{"card_number":"4242424242424242"}'
  req "cancel expired order" POST "/orders/$OID/cancel" 409 invalid_order_state "$EXB_TOK" ""
  req "inventory released" GET "/events/$E" 200 - "" ""
  chk "inventory released" remaining 1 "$(j '.ticket_types[0].remaining')"
}

webhook() {
  local HOOKLOG="$OUT/hooks.jsonl"; : >"$HOOKLOG"
  # Receiver: logs every request, fails the first attempt of each event id (to prove retries keep the id).
  python3 - "$HOOK_PORT" "$HOOKLOG" <<'PY' &
import sys, json, base64, http.server
port, path = int(sys.argv[1]), sys.argv[2]
seen = set()
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        try: eid = json.loads(raw).get("id")
        except Exception: eid = None
        first = eid not in seen; seen.add(eid)
        with open(path, "a") as f:
            f.write(json.dumps({"headers": dict(self.headers), "body_b64": base64.b64encode(raw).decode(), "status": 500 if first else 200}) + "\n")
        self.send_response(500 if first else 200); self.end_headers()
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("0.0.0.0", port), H).serve_forever()
PY
  local RPID=$!
  trap "kill $RPID 2>/dev/null" EXIT
  sleep 0.5
  register WHO Owner; register WHB Buyer; register WHR Recipient
  req "org create" POST /orgs 201 - "$WHO_TOK" "{\"name\":\"Hooks\",\"slug\":\"wh-$RUN\"}"; local O; O=$(j .org.id)
  req "webhook create" POST "/orgs/$O/webhooks" 201 - "$WHO_TOK" \
    "{\"url\":\"http://host.docker.internal:$HOOK_PORT/hook\",\"events\":[\"order.paid\",\"order.refunded\",\"ticket.checked_in\",\"ticket.transferred\",\"event.cancelled\",\"waitlist.promoted\"]}"
  local SECRET WH; SECRET=$(j .secret); WH=$(j .webhook.id)
  new_event "$WHO_TOK" "$O" Hooks ""; local E=$EID
  req "ticket type" POST "/orgs/$O/events/$E/ticket-types" 201 - "$WHO_TOK" '{"name":"GA","price_cents":1000,"quantity":5}'; local TT; TT=$(j .ticket_type.id)
  req "publish" POST "/orgs/$O/events/$E/publish" 200 - "$WHO_TOK" ""
  req "order create" POST "/events/$E/orders" 201 - "$WHB_TOK" "{\"items\":[{\"ticket_type_id\":\"$TT\",\"quantity\":3}]}" -H "Idempotency-Key: w1-$RUN"
  local OID; OID=$(j .order.id)
  req "pay" POST "/orders/$OID/pay" 200 - "$WHB_TOK" '{"card_number":"4242424242424242"}'
  local TA TB CA; TA=$(j '.tickets[0].id'); TB=$(j '.tickets[1].id'); CA=$(j '.tickets[2].code')
  req "transfer" POST "/tickets/$TA/transfer" 200 - "$WHB_TOK" "{\"to_email\":\"$WHR_EMAIL\"}"
  req "new holder GET ticket" GET "/tickets/$TA" 200 - "$WHR_TOK" ""
  local CT; CT=$(j .ticket.code)
  req "check-in" POST "/orgs/$O/events/$E/check-in" 200 - "$WHO_TOK" "{\"code\":\"$CA\"}"
  req "refund" POST "/orgs/$O/orders/$OID/refunds" 201 - "$WHO_TOK" "{\"ticket_ids\":[\"$TB\"]}" -H "Idempotency-Key: w2-$RUN"
  req "cancel event" POST "/orgs/$O/events/$E/cancel" 200 - "$WHO_TOK" ""
  # 6 logical events (paid, transferred, checked_in, refunded, refunded-by-cancel, cancelled), each 500 then 200.
  local i; for i in $(seq 1 60); do [[ $(wc -l <"$HOOKLOG") -ge 12 ]] && break; sleep 0.5; done
  sleep 1
  req "deliveries" GET "/orgs/$O/webhooks/$WH/deliveries" 200 - "$WHO_TOK" ""
  chk "deliveries" "status codes seen" "200,500" "$(j '[.items[].status_code]|unique|map(tostring)|join(",")')"
  python3 - "$HOOKLOG" "$SECRET" "$CA" "$CT" >"$OUT/hooks-check.tsv" <<'PY'
import sys, json, base64, hmac, hashlib, collections
log, secret, codes = sys.argv[1], sys.argv[2], sys.argv[3:]
rows = [json.loads(l) for l in open(log)]
bad_sig, has_code, ids, types = 0, 0, collections.Counter(), collections.Counter()
for r in rows:
    h = {k.lower(): v for k, v in r["headers"].items()}
    raw = base64.b64decode(r["body_b64"])
    want = "sha256=" + hmac.new(secret.encode(), h["x-gatehouse-timestamp"].encode() + b"." + raw, hashlib.sha256).hexdigest()
    bad_sig += h.get("x-gatehouse-signature") != want
    body = json.loads(raw)
    text = raw.decode()
    has_code += '"code"' in text or any(c in text for c in codes)
    ids[body["id"]] += 1
    if r["status"] == 200: types[body["type"]] += 1
print(f"requests\t{len(rows)}")
print(f"bad_signatures\t{bad_sig}")
print(f"payloads_with_code\t{has_code}")
print(f"ids_seen_twice\t{sum(1 for v in ids.values() if v == 2)}/{len(ids)}")
print("types\t" + ",".join(f"{k}:{v}" for k, v in sorted(types.items())))
PY
  local c; c=$(cat "$OUT/hooks-check.tsv")
  chk "webhook signatures" "bad signatures" 0 "$(awk -F'\t' '$1=="bad_signatures"{print $2}' <<<"$c")"
  chk "webhook payloads" "payloads containing a ticket code" 0 "$(awk -F'\t' '$1=="payloads_with_code"{print $2}' <<<"$c")"
  chk "webhook retry" "ids delivered twice (500 then 200)" "6/6" "$(awk -F'\t' '$1=="ids_seen_twice"{print $2}' <<<"$c")"
  chk "webhook types" "delivered types" "event.cancelled:1,order.paid:1,order.refunded:2,ticket.checked_in:1,ticket.transferred:1" "$(awk -F'\t' '$1=="types"{print $2}' <<<"$c")"
}

case "$SECTION" in
  main|expiry|webhook) "$SECTION" ;;
  *) echo "usage: $0 [main|expiry|webhook]" >&2; exit 2 ;;
esac
echo "# $SECTION: $((N-FAILS))/$N PASS, $FAILS FAIL (log: $LOG)" >&2
[[ $FAILS -eq 0 ]]
