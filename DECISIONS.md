# Decisions

Judgment calls where SPEC.md is silent. Product lens: a simplified Luma-style event platform backend.

| Area | Decision | Why |
|---|---|---|
| Unknown body fields | Rejected with 400 `validation_error` (top-level JSON body keys). Query strings allow unknown keys. | Spec lists "unexpected fields" as malformed input; also blocks mass assignment (e.g. `role`, `status`). |
| Malformed JSON vs auth | A malformed body is reported only after the 401/404/403 checks. | Spec error precedence is 401, 404, 403, 400, 409. |
| Login rate limit | The 11th failed login for an email inside 60s, and every attempt after it until the window passes, returns 429. Failures are stored in Postgres; final decisions serialize per normalized email and use the database clock. | "More than 10 failed logins"; shared across app processes. |
| Tokens | Random 256-bit bearer tokens; only a SHA-256 hash is stored; 24h expiry; logout revokes. | Leaked DB rows can't be replayed as tokens. |
| Passwords | scrypt (N=16384, r=8, p=1, 16-byte salt). | Spec allows bcrypt/scrypt/argon2; scrypt is built into Node, no native dependency. |
| IDs | Prefixed 128-bit random (`evt_…`, `ord_…`). Ticket codes are 160-bit random. | Unguessable; prefix only aids debugging. |
| Cursors | HMAC-signed sequence numbers. A forged or foreign cursor returns 400. Signing key from `CURSOR_SECRET`, else random per process (cursors then die on restart). | "A cursor the server didn't issue returns 400". |
| Local times | Accept `YYYY-MM-DDTHH:mm` and `YYYY-MM-DDTHH:mm:ss`. | Spec example is minute precision; seconds are harmless. |
| Member add | Resolve the referenced email before validating the role. | 404 for an unknown existing-user email, even if the role is invalid. |
| Event row locks | `FOR NO KEY UPDATE`, never `FOR UPDATE`. Lock order: event -> ticket types (sorted) -> orders. | Order inserts take FK key-share locks on the event; this avoids deadlocks. |
| Webhook delivery | At-least-once. A crash after the receiver accepted but before we recorded success can resend the same event `id`. | Receivers dedupe on `id`, which is stable across retries. |
| CSV import `ticket_type` | Exact, case-sensitive match on the ticket type name. | Names are what organizers typed. |
| Ticket codes in responses | Returned to the buyer (order, /me/tickets) and in the check-in response; omitted from webhooks, attendee lists and CSV export. | Codes are entry credentials. |
| Email ownership / ticket-code exposure | The spec defines no email-verification flow, and `/me/tickets` returns tickets matched by `holder_email`. Known residual risk: a user who registers an address before its real owner can see complimentary tickets later issued to that address, including their codes. Not mitigated in code because any mitigation (email verification, or withholding codes from `/me/tickets`) would change spec-defined behaviour. | Accepted as a spec-inherent limitation; flagged for a future addendum that introduces verified identity. |
| Refund `ticket_ids` | Treated as a set; duplicate IDs are rejected with 400. | A ticket must not be refunded twice in one request. |
| Fully refunded order | A new refund attempt returns 409 `invalid_order_state`; replaying the original idempotency key returns its saved response. | State validation follows idempotency replay. |
| Waitlist start cutoff | The event-start cutoff applies when joining; existing entries may still be removed or queried afterward. | The cutoff prevents late joins without hiding existing list state. |
| Free waitlist promotion | Creates a paid order, issues its ticket, and emits `order.paid`; no ledger entry is written. | Free orders do not create payment ledger entries. |
| Expired pending orders | Present as expired once `expires_at` passes, even before the expiry worker updates the stored status. | A lapsed hold must not appear active while the sweep is pending. |
| Publishing webhooks | Publishing an event emits no webhook. | The defined webhook event types do not include event publication. |
| Sales bounds | Omitted sales bounds become null; explicitly supplied null is rejected. | Optional timestamps are omitted rather than nullable in request bodies. |
| Duplicate ticket-type names in CSV | Exact name match chooses the oldest matching ticket type. | CSV names are not required to be unique. |
| Database credentials | `docker-compose.yml` supplies `POSTGRES_USER`/`POSTGRES_PASSWORD`/`DATABASE_URL` defaults, overridable from the environment. The db service publishes no port, so the default password is only reachable inside the compose network. | Spec requires a bare `docker compose up` to start everything with config from env vars in `docker-compose.yml`; nothing in `src/` holds a credential. |
