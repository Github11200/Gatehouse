# Teams

## Sub-features
Nested teams (up to 5 levels), team members with role `lead` or `member`, events with `team_id`, staff visibility limited to the subtree, and leads who can refund, read the ledger and own webhooks.

## How to get to it (user POV)
An owner builds `Toronto > Music`, adds staff to Music, and files an event under Music. Staff in Music can manage that event. Staff in other teams get 404 for it.

## Driving it with curl
```sh
curl -s -XPOST $B/api/orgs/$ORG/teams -H "Authorization: Bearer $OWNER" -H 'Content-Type: application/json' -d '{"name":"Toronto"}'
curl -s -XPOST $B/api/orgs/$ORG/teams -H "Authorization: Bearer $OWNER" -H 'Content-Type: application/json' -d '{"name":"Music","parent_team_id":"'$TEAM'"}'
curl -s -XPOST $B/api/orgs/$ORG/teams/$CHILD/members -H "Authorization: Bearer $OWNER" -H 'Content-Type: application/json' -d '{"user_id":"'$STAFF_ID'","role":"member"}'
curl -s -XPOST $B/api/orgs/$ORG/events -H "Authorization: Bearer $OWNER" -H 'Content-Type: application/json' \
  -d '{"title":"E","description":"d","timezone":"UTC","starts_at_local":"2027-06-01T19:00","ends_at_local":"2027-06-01T22:00","team_id":"'$CHILD'"}'
```

## Gotchas
- Team member add takes `user_id`, not `email`, and the user must already be an org member (otherwise 404).
- A staff member in a team who isn't a lead gets 403 on refunds and the ledger, not 404, for events they cover.
- Staff in no team see every event. Adding a staff member to a team narrows what they can see.
