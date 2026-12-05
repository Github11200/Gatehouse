# Final security review

| Prior finding | Status | Severity | File:line | Evidence / exploit | Minimal fix |
|---|---|---|---|---|---|
| SSRF filter misses non-global ranges | Fixed | — | `src/domain/ssrf.ts:35-46,70-85` | Mapped/compatible, NAT64, and 6to4 IPv4 embeddings now use the full `isBlockedAddress` check. Verified webhook URLs for `::ffff:192.0.0.1`, `::192.0.0.1`, `64:ff9b::c000:1`, and `2002:c000:1::` are rejected with `validation_error`; the earlier non-global IPv6 ranges are also rejected. | — |
| Login failure map can exhaust memory | Fixed | — | `src/routes/auth.ts:20-28` | `MAX_TRACKED` is 100,000; before inserting a failure, `sweepFailures` evicts entries while `failures.size >= MAX_TRACKED`, keeping the map at or below the cap. | — |
| NUL org ID returns 500 | Fixed | — | `src/app.ts:53-59` | PostgreSQL `22021` errors for a NUL-containing route parameter now return 404. Verified `GET /api/orgs/%00/webhooks` returns `404 {"error":{"code":"not_found",...}}` through `app.inject`. | — |
