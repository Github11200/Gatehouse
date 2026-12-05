# Final security review

| Prior finding | Status | Severity | File:line | Evidence / exploit | Minimal fix |
|---|---|---|---|---|---|
| SSRF filter misses special-use ranges | Not fixed overall (partial) | medium | `src/domain/ssrf.ts:17-50,70-85` | The earlier `192.0.0.1` case is now rejected, but verified `resolveSafe("2001:2::1", [])` and `resolveSafe("2001:10::1", [])` still succeed. An owner can create a webhook targeting one of these non-global IPv6 ranges; the dispatcher resolves and attempts the POST there. | Deny the remaining non-global IPv6 ranges, including `2001:2::/48` and ORCHID `2001:10::/28`/`2001:20::/28`, or use a maintained global-unicast classifier. |
| Login failure map can exhaust memory | Not fixed | medium | `src/routes/auth.ts:20-27,68-89` | With >10,000 distinct failed-login email addresses within the 60-second window, `sweepFailures` finds no expired entries and each request adds another map key; there is no hard cap. | Enforce a hard bound and global/IP throttling; evict or reject new keys when full. |
| NUL org ID returns 500 | Fixed | — | `src/app.ts:53-59` | PostgreSQL `22021` errors for a NUL-containing route parameter now return 404. Verified `GET /api/orgs/%00/webhooks` returns `404 {"error":{"code":"not_found",...}}` through `app.inject`. | — |
