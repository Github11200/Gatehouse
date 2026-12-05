# Decisions

Judgment calls where SPEC.md is silent. Product lens: a simplified Luma-style event platform backend.

| Area | Decision | Why |
|---|---|---|
| Unknown body fields | Rejected with 400 `validation_error` (top-level JSON body keys). Query strings allow unknown keys. | Spec lists "unexpected fields" as malformed input; also blocks mass assignment (e.g. `role`, `status`). |
| Malformed JSON vs auth | A malformed body is reported only after the 401/404/403 checks. | Spec error precedence is 401, 404, 403, 400, 409. |
| Login rate limit | The 11th failed login for an email inside 60s, and every attempt after it until the window passes, returns 429. Counted in memory per app process. | "More than 10 failed logins"; single app container. |
| Tokens | Random 256-bit bearer tokens; only a SHA-256 hash is stored; 24h expiry; logout revokes. | Leaked DB rows can't be replayed as tokens. |
| Passwords | scrypt (N=16384, r=8, p=1, 16-byte salt). | Spec allows bcrypt/scrypt/argon2; scrypt is built into Node, no native dependency. |
| IDs | Prefixed 128-bit random (`evt_…`, `ord_…`). Ticket codes are 160-bit random. | Unguessable; prefix only aids debugging. |
| Cursors | HMAC-signed sequence numbers. A forged or foreign cursor returns 400. Signing key from `CURSOR_SECRET`, else random per process (cursors then die on restart). | "A cursor the server didn't issue returns 400". |
| Local times | Accept `YYYY-MM-DDTHH:mm` and `YYYY-MM-DDTHH:mm:ss`. | Spec example is minute precision; seconds are harmless. |
| Member add | Whole body (email, role) is validated before looking up the user. | 400 for a bad role even if the email is unknown. |
| Event row locks | `FOR NO KEY UPDATE`, never `FOR UPDATE`. Lock order: event -> ticket types (sorted) -> orders. | Order inserts take FK key-share locks on the event; this avoids deadlocks. |
| Webhook delivery | At-least-once. A crash after the receiver accepted but before we recorded success can resend the same event `id`. | Receivers dedupe on `id`, which is stable across retries. |
| CSV import `ticket_type` | Exact, case-sensitive match on the ticket type name. | Names are what organizers typed. |
| Ticket codes in responses | Returned to the buyer (order, /me/tickets) and in the check-in response; omitted from webhooks, attendee lists and CSV export. | Codes are entry credentials. |
