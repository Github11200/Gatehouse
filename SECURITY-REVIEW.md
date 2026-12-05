# Final security review

| Prior finding | Status | Severity | File:line | Evidence / exploit | Minimal fix |
|---|---|---|---|---|---|
| SSRF filter misses non-global ranges | Not fixed (remaining bypass) | medium | `src/domain/ssrf.ts:40-46,70-85` | The new IPv6 allowlist rejects `2001:2::1`, but mapped-address handling returns early through `blockedIPv4`, which omits `SPECIAL_V4_24`. Verified `parseWebhookUrl("http://[::ffff:192.0.0.1]/")` followed by `resolveSafe(url.hostname, [])` accepts `::ffff:c000:1`; a webhook can therefore target this special-use destination. | Use the complete IPv4 classifier (including `SPECIAL_V4_24`) for mapped/compatible/NAT64/6to4 embedded addresses before allowing them. |
| Login failure map can exhaust memory | Fixed | — | `src/routes/auth.ts:20-28` | `MAX_TRACKED` is 100,000; before inserting a failure, `sweepFailures` evicts entries while `failures.size >= MAX_TRACKED`, keeping the map at or below the cap. | — |
| NUL org ID returns 500 | Fixed | — | `src/app.ts:53-59` | PostgreSQL `22021` errors for a NUL-containing route parameter now return 404. Verified `GET /api/orgs/%00/webhooks` returns `404 {"error":{"code":"not_found",...}}` through `app.inject`. | — |
