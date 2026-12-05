# Security review

| Severity | File:line | Concrete exploit (request -> response) | Minimal fix |
|---|---|---|---|
| medium | `src/domain/ssrf.ts:8-14,70-85` | An org owner creates a webhook with `url: "http://192.0.0.1/"`; `resolveSafe("192.0.0.1", [])` accepts it (`{ address: "192.0.0.1", family: 4 }`), and the dispatcher attempts a POST there when a subscribed event fires. Non-global special-use ranges such as `192.0.0.0/24` are not blocked. | Reject all non-global/special-use IPv4 and IPv6 destinations (including `192.0.0.0/24`) at creation and delivery. |
| medium | `src/routes/auth.ts:16,19-23,62-64` | Repeated `POST /api/auth/login` requests with distinct unknown email addresses and wrong passwords create a new `failures` entry each time. Expired entries are only pruned when that same key is tried again, so unique addresses accumulate for the process lifetime and can exhaust memory. | Bound the map and evict expired entries globally, or use a bounded shared rate limiter with global/IP limits. |
| low | `src/routes/webhooks.ts:42-48` | With a valid bearer token, `GET /api/orgs/%00/webhooks` reaches `requireOwner`/`roleIn` with a NUL-containing org ID; verified response is `500 {"error":{"code":"internal_error",...}}`. | Reject NUL-containing org IDs before membership queries, as other org routes do. |
