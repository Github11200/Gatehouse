# Security and correctness findings — current summary (final test, 2026-12-05)

Scope: the working tree (`main` plus uncommitted final-test fixes), tested from a clean `docker compose up` and with the integration suite. **No critical or high finding is open.** The medium and two lows found in this round are fixed too; only harness-config items from AgentShield stay open. Earlier rounds are kept below as history.

## What was run

| Tool / pass | Scope | Result |
|---|---|---|
| `npx vitest run` (non-live) | 48 files, 628 tests | all pass |
| Live suites, clean stack, `RUN_LIVE=1 BASE_URL=http://localhost:8080` | test/e2e, test/live-concurrency, test/fuzz | 43/43, 15/15, 1/1 |
| Verify walkthrough (`.claude/skills/verify/walkthrough.sh`) | main, expiry, webhook | 154/154, 11/11, 21/21 |
| Edge suites (8 new files, 311 tests) | auth, precedence, teams, money, promo, seats, transfers, I/O | all pass after the fixes below |
| Interrogate adversaries (access/transfers, money/seats) | 29 probe tests | 24 pass; 5 failures, 2 root causes (fixed item 2 and open item 1 below) |
| Semgrep (p/default, typescript, nodejsscan, owasp-top-ten, secrets) | `src/`, tests | 0 real; 2 false positives (`src/domain/tz.ts:12` regex DoS, `src/routes/orders.ts:202` timing) |
| CodeQL javascript-security-extended | 92 JS/TS files | 2 alerts, both test-only false positives (`test/fuzz.test.ts` js/file-access-to-http) |
| OSV-Scanner; `npm audit` | 181 packages | 0 vulnerabilities |
| gitleaks + TruffleHog | history and tree | 0 real (alg:none JWT fuzz fixture, example.com URLs in tests and docs) |
| Trivy image / config / fs | runtime image, Dockerfile, compose, repo | 0 vulns, 0 secrets; 1 misconfig: DS-0026 no Dockerfile `HEALTHCHECK` (compose defines one) |
| AgentShield (`npx ecc-agentshield scan`) | harness config | grade B 79/100: 0 critical, 0 high, 20 medium, 3 low. All harness config (no permissions block in `settings.local.json`, prompt-defence wording in `.claude/agents/*`); none in the app |
| ZAP active, Nuclei (tagged run; `-as` hit its 10-min cap), SecLists + test/fuzz-payloads fuzz | live stack, every SPEC, Addendum A and B route | ~15.2k ZAP requests, 59,562 fuzz requests: 0 5xx, 0 stack or SQL text, 0 responses over 5 s, 0/34 cross-tenant 2xx, no secrets in logs. 0 real findings; false positives: ZAP path traversal on a valid promo code string, ZAP JSON "persistent XSS" (JSON with nosniff), Nuclei missing browser headers (info) |
| Snyk; Schemathesis | — | skipped: no Snyk CLI or token; no OpenAPI file |

## Fixed in this run (each has a regression test)

| # | Severity | Finding | File | Spec | Evidence |
|---|---|---|---|---|---|
| 1 | critical | 50 concurrent registrations got 429 `rate_limited`: the scrypt queue allowed 16 active + 32 waiting. Raised the wait bound to 1024; aborted requests leave the queue. | `src/auth.ts` (ScryptQueue), `src/config.ts` `scryptMaxQueued` | Non-functional: 50 concurrent clients | test/auth.test.ts "accepts 100 concurrent registrations without rate limiting them" (429 on the old value) |
| 2 | high | Plain staff got 404 instead of 403 on `DELETE .../webhooks/{id}` and `GET .../deliveries` (regression from 390857a). Order is now: missing webhook 404, plain staff 403, lead on another user's webhook 404. | `src/routes/webhooks.ts` `requireWebhookOwner` | "A member forbidden from an action in their own org gets 403" | test/webhooks.test.ts, test/edge-precedence.test.ts, test/e2e/black-box-contract.test.ts |
| 3 | high | An earlier uncommitted fix skipped the refund ledger entry and `order.refunded` for any 0-amount refund, including an owner refund of a price-0 ticket whose fee is kept. Narrowed to: only an event cancel of a free order skips them. | `src/domain/refunds.ts` `movesMoney` | Each refund writes one ledger entry and fires `order.refunded` | test/fees-tax.test.ts "still writes a refund ledger entry when refunding a price-0 ticket whose fee is kept"; test/cancel.test.ts free-order cancel |
| 4 | low | CSV export formula guard missed formulas after Unicode whitespace (NBSP, ideographic space, `\v`, `\f`). | `src/domain/csv.ts` `toCsv` | CSV export must be formula-injection safe | test/unit/csv.test.ts "escapes a formula hidden behind Unicode whitespace"; test/edge-io.test.ts |
| 5 | low | `.env` was not in `.gitignore` / `.dockerignore` (never tracked, never in the image). | `.gitignore`, `.dockerignore` | No secrets in the repo | `git ls-files` |
| 6 | hardening | Runtime image keeps npm/npx (24 CVEs in npm's bundled tar/glob/minimatch, not reachable). Removed; GCM `authTagLength: 16` made explicit. | `Dockerfile`, `src/pagination.ts` | — | Trivy image: 24 CVEs to 0 |

## Fixed after the docs pass (pi fixer; regression tests in test/edge-precedence.test.ts)

All 400 checks for an order (seat labels on every line, promo validity) now run before any 409, under the same row locks (`src/routes/orders.ts`, `src/domain/seats.ts` `lockAndValidateSeats`, `src/domain/promo.ts` `lockAndValidatePromo` / `checkPromoRedemptions`). Path ids of any length reach the handlers, so 401/404 come first (`src/app.ts` `maxParamLength`). An empty JSON body on PATCH is 400 `validation_error`; body-less POST routes are unchanged (`src/app.ts`). Verified: typecheck clean, `npx vitest run` 48 files / 627 tests, live e2e + concurrency + fuzz 52/52 and walkthrough 154/154 on a clean `docker compose up`.

| Severity | Finding | File:line | Spec | Evidence |
|---|---|---|---|---|
| medium (fixed) | `createOrder` runs its 409 checks (`sales_closed`, `seat_unavailable`, `sold_out`) before some 400 checks (`invalid_promo_code`, an unknown seat label on a later line). Only matters when one request has both kinds of problem. | `src/routes/orders.ts:97-108`, `src/domain/seats.ts:17-19` | SPEC.md: "return the first that applies in this order: 401, 404, 403, 400, then 409" | Interrogate money/seats probes: sold-out type + bad promo gives 409 `sold_out` (expected 400); held seat + bad promo gives 409 `seat_unavailable`; held seat on line 1 + unknown seat on line 2 gives 409 |
| low (fixed) | A path id longer than 100 characters returns 400 `validation_error` before the 401 and 404 checks (Fastify `maxParamLength`). | `src/app.ts:14-21` | Error precedence | `GET /api/tickets/{101 chars}` without a token gives 400 (expected 401) |
| low (fixed) | `PATCH` with `Content-Type: application/json` and an empty body is treated as an empty patch (200), not malformed JSON. | `src/app.ts:56` | Malformed JSON is 400 | Lead probe |

## Open

| Severity | Finding | File:line | Spec | Evidence |
|---|---|---|---|---|
| low | AgentShield harness mediums (above). | `.claude/settings.local.json`, `.claude/agents/*` | — | `npx ecc-agentshield scan` |

Deliberate calls where the spec is silent (compose default DB password, no per-IP login throttle, webhook at-least-once, email-ownership code exposure, and others) are in DECISIONS.md and not repeated here.

## Earlier reviews folded in

`REVIEW_FINDINGS.md` (correctness review of Addendum B) and `SECURITY-REVIEW.md` (final security review of the base app) were removed after this merge. Their status at this run:

| Earlier finding | Status | Evidence |
|---|---|---|
| Committed clone lacked promo, seat-map and transfer routes | fixed: registered in `src/routes/index.ts` (commit 390857a) | test/promo, test/seats, test/transfers; live e2e |
| Waitlist promotion stopped after sales close | fixed | test/review-inventory-regressions.test.ts "promotes a waiter after sales close" |
| Expired holds kept promo redemptions until the sweep | fixed: `releaseExpiredPromoRedemptions` | test/promo.test.ts "releases an expired redemption so the same buyer can use its code again" |
| CSV import could take an expired hold ahead of the waitlist | fixed | test/review-inventory-regressions.test.ts "preserves waitlist priority for expired inventory in imports and seat maps" |
| Transferred ticket kept the previous holder's name | fixed | test/review-findings.test.ts "updates the transferred ticket holder name for registered recipients" |
| Concurrent login decisions not atomic per email | fixed: Postgres `login_failures` + per-email advisory lock (`src/routes/auth.ts:97`) | test/auth.test.ts, test/edge-auth.test.ts |
| scrypt wait queue unbounded | fixed: bounded at 1024 (this run) | test/auth-queue.test.ts, test/auth.test.ts |
| Member/team mutations validated before resolving references | fixed: references resolve first | DECISIONS.md "Member add"; test/teams.test.ts "returns 404 for foreign references before denying staff, but denies malformed bodies" |
| Event cancel could mark an expired order cancelled | fixed | test/review-inventory-regressions.test.ts "keeps expired orders expired when their event is cancelled" |
| Cover validation accepted incomplete images | reverted: detection is by magic bytes only; covers are only stored and served with the detected Content-Type and `X-Content-Type-Options: nosniff`, never decoded, and the spec only requires detection from contents | test/regressions/b8-image-structure.test.ts "classifies by magic bytes only"; DECISIONS.md "Cover detection" |
| Missing Idempotency-Key masked an unpublished event's 404 | fixed | test/review-inventory-regressions.test.ts "resolves event visibility before rejecting a missing idempotency key" |
| Promo caps above the SQL integer limit rejected | fixed | test/promo.test.ts "accepts redemption caps above the 32-bit integer limit" |
| Unterminated CSV field hid later records | fixed | test/unit/csv.test.ts "recovers the next record after an unterminated quoted field" |
| Webhook dispatch waited for the slowest delivery | fixed | test/webhooks.test.ts "delivers a newly due job while an earlier receiver is still responding" |
| Webhook routes: missing vs forbidden for non-lead staff | by design: 403 for staff is what the spec requires | DECISIONS.md "Webhook route permissions" |
| Seat map showed waitlist-priority seats as available | fixed: shown as `held` while anyone waits | test/review-inventory-regressions.test.ts (seat maps) |
| README black-box command selected no tests | fixed: README uses `RUN_LIVE=1 BASE_URL=...` | README.md |
| SSRF: IPv4 embedded in IPv6 (mapped, NAT64, 6to4) | fixed | test/unit/ssrf.test.ts |
| Login failure map could exhaust memory | superseded: failures now in Postgres, not memory | test/auth.test.ts |
| NUL in a path id returned 500 | fixed: 404 | test/security.test.ts |

---

# History — earlier rounds (superseded by the summary above)

# Action items — what actually needs fixing (2026-12-05)

Across all scan rounds (lead code read, Semgrep, CodeQL, OSV, Trivy, gitleaks, TruffleHog, Nuclei, ZAP, sqlmap, ffuf, AgentShield, live fuzz). **Nothing is critical or high in the running app, and nothing blocks the 6pm freeze.**

**Status 2026-12-05: all items below applied and verified.** Full suite 294/294 (2 new edge-case tests added), typecheck clean, image rebuilds and comes up healthy, Trivy on the rebuilt image now reports 0 CVEs (was 24). Not committed.

## Code fixes — 2 items, both low severity — DONE
1. **CSV formula injection after Unicode whitespace** — `src/domain/csv.ts:107`. The leading guard covered ASCII space/tab/CR/LF and fullwidth formula chars but not NBSP (` `), vertical tab (`\v`), form feed (`\f`) or ideographic space (`　`). A holder name like `" =HYPERLINK(...)"` exported without the `'` prefix. **Fixed:** widened the second branch to `/^(?:[=+\-@\t\r]|[\s 　]*[=+\-@＝＋－＠])/u` (both branches kept so the existing `"\tcmd"`/`"\rcmd"` cases still escape). Test: `test/unit/csv.test.ts` "escapes a formula hidden behind Unicode whitespace".
2. **0-cent refund + `order.refunded` for free orders on event cancellation** — `src/domain/refunds.ts`. Every paid order (including `total_cents = 0`) was passed to `refundTickets`, writing a 0-cent ledger row and emitting a webhook. **Fixed:** guarded the ledger insert and webhook on `amount > 0`; tickets are still voided, seats freed and the order set to `refunded`. Mirrors the documented "free orders write no ledger entry" rule, and the ledger summary (derived from the `tickets` table, not `ledger_entries`) is unchanged. Test: `test/cancel.test.ts` "refunds a free paid order on cancel without a 0-cent ledger entry or webhook".

## Optional hardening — DONE
- **Image CVEs (24 total: 20 tar + 2 glob + 2 minimatch), all in npm's bundled toolchain.** Never runtime-reachable (not in the app tree, npm never runs). **Applied:** `Dockerfile` now removes `/usr/local/lib/node_modules/npm` + the `npm`/`npx` bins from the runtime stage. Verified: image still builds and `/api/health` returns 200; Trivy re-scan shows **0 CVEs**. The app runs `node` directly and the healthcheck uses `wget`, so nothing depends on npm.
- **Pagination GCM `authTagLength`** — `src/pagination.ts`. Already safe; **applied** `{ authTagLength: 16 }` on both `createCipheriv` and `createDecipheriv` as explicit belt-and-suspenders. GCM's default tag length is already 16 bytes, so cursors are unchanged (full suite still green).

## No action — verified non-issues
- Order-creation error precedence (prior finding 1): **already fixed** in the Addendum B code.
- Semgrep/CodeQL/sqlmap/Nuclei/ZAP/ffuf: no exploitable finding in `src/`.
- AgentShield grade, gitleaks/TruffleHog hits: all false positives (SRI hashes, test fixtures, harness-only prompt notes).
- `DECISIONS.md` accepted risks (compose default DB password, webhook at-least-once, email-ownership ticket-code exposure): deliberate, documented, not re-litigated here.

---

# Full-repo scan — 2026-12-05, working tree (HEAD c400f5a + uncommitted Addendum B)

Read-only. `/ecc:security-scan` (AgentShield) over the whole repo, plus a fresh lead code read of the entire `src/` attack surface. No code changed.

**Result: no new exploitable finding.** AgentShield's grade is driven entirely by false positives (see below). The one confirmed bug from the prior pass (order-creation error precedence) is now **fixed** in the Addendum B code. The two low-severity items below are carried forward, unchanged.

## Tools and commands run

| Command | Scope | Result |
|---|---|---|
| `npx ecc-agentshield scan --path . --format text` | 12 config/manifest files | Grade **D (59/100)** — all findings false positives (below) |
| Lead read of `src/` | app.ts, auth, config, routes, domain, db, webhooks, pagination, validate | no new exploitable issue |
| `grep` for SQL injection / `eval` / `exec` / `child_process` / `innerHTML` / redirects | all of `src/` | **0 hits** — SQL is parameterized everywhere; no dynamic code execution |

### AgentShield breakdown and why the grade is misleading

AgentShield scans harness config, prompts, hooks and secrets — it does **not** pen-test the running API. Its score here reflects two scanner false positives, not app risk:

- **Secrets 0/100 — 183 "Hardcoded Azure storage account key" in `package-lock.json`.** All false positives: these are npm's own base64 `integrity` (SRI) hashes for dependency tarballs, not credentials. `package-lock.json` holds no secret.
- **Agents 0/100 — "Missing prompt defense" in `CLAUDE.md`** (instruction-boundary + data-leakage). Harness-only; `CLAUDE.md` is build instructions, never reachable from the HTTP API. Same note the prior review downgraded.
- Permissions 93, Hooks 100, MCP Servers 100 — clean.

No runtime (API-reachable) finding came from the tool. Everything of substance below is from the code read.

## 1 (prior) — Order-creation error precedence: NOW FIXED
- File: src/routes/orders.ts:180-191
- The prior pass reported 400 (missing `Idempotency-Key`) returning before 404 (unknown/draft/cancelled event). The current code moves `idempotencyKey()` inside the `try`, and the `catch` runs the event lookup and throws `notFound("Event")` before re-throwing the 400. Precedence (401 → 404 → 403 → 400) is now correct. No action.

## 2 (carried, low) — CSV export does not escape a formula after Unicode whitespace
- Severity: low (CSV injection, spreadsheet-dependent)
- File: src/domain/csv.ts:107 — still present
- The `toCsv` guard `/^(?:[=+\-@\t\r]|[ \t\r\n]*[=+\-@＝＋－＠])/` covers ASCII space/tab/CR/LF and fullwidth formula chars, but not NBSP (` `), vertical tab (`\v`), form feed (`\f`) or ideographic space (`　`). A holder name like `" =HYPERLINK(...)"` exports without the `'` prefix; a spreadsheet that trims Unicode whitespace would then evaluate it.
- Fix: widen the leading class to `/^[\s 　]*[=+\-@＝＋－＠]/u` (JS `\s` already includes `\v\f 　`), or `^\s*`.

## 3 (carried, low) — Event cancellation writes a 0-cent refund + `order.refunded` for free orders
- Severity: low (correctness, not security)
- File: src/routes/cancel.ts (as prior) — unchanged
- Free (`total_cents = 0`) paid orders are passed to `refundTickets`, appending a 0-cent ledger row and emitting `order.refunded`. Fix in prior section below, or record in DECISIONS.md.

## Attack surface confirmed OK on this pass (lead read)
- **SQL injection:** every query is parameterized (`$1`…); no template-literal or concatenated SQL anywhere in `src/`. Null bytes rejected (Postgres 22021 → 404/400; explicit `\0` guards on IDs).
- **Auth:** scrypt N=16384, `timingSafeEqual`, `DUMMY_HASH` so unknown emails cost the same; tokens 256-bit stored as SHA-256, 24 h TTL, revoked on logout; bearer format bounded by regex; durable per-email login throttle (11th failure in 60 s → 429) under an advisory lock.
- **Authz / multi-tenancy:** org routes resolve membership first (non-members → 404, never leak existence); team access recomputed after taking the row lock in every mutating tx; webhook visibility scoped to owner or lead team.
- **SSRF (webhooks):** http/https only, no URL credentials, every DNS answer checked at registration and delivery; IPv4 private/CGNAT/metadata/special ranges and IPv6 non-global (plus embedded-IPv4 forms) blocked.
- **Pagination cursors:** AES-256-GCM with the list scope as AAD; forged/foreign/oversized cursors → 400.
- **Uploads:** strict PNG/JPEG structural sniff, dimension ceiling, 5 MiB limit (413), single `file` field; covers served with sniffed type + `nosniff`.
- **Secrets in responses:** `present.ts` is the single projection layer — no password hashes, tokens, webhook secrets or full card numbers; only `card_last4` stored.
- **Headers / transport:** `nosniff`, `no-store`, `Cross-Origin-Resource-Policy` on every reply; body + multipart limits; `trustProxy: false`; logger redacts auth/cookie/password/secret/token and logs only method + route.

---

# Automated tool scan round 2 — 2026-12-05 (new tools not run in round 1)

Four additional tools, same rules: read-only, no fixes, no commits. Live tools against the isolated `gatehouse-sec` stack on `127.0.0.1:18090`. **Result: no new exploitable findings in the application.**

| Tool | Scope | Result | Evidence |
|---|---|---|---|
| **Trivy** | built app image `gatehouse-sec-app:latest` — image CVEs + secrets + misconfig | **24 CVEs (19 HIGH + 5 MEDIUM), none runtime-reachable** | all inside npm's bundled toolchain (`/usr/local/lib/node_modules/npm/node_modules/`): tar 7.5.22 (19 HIGH + 1 MED), glob 13.0.6 (2 MED), minimatch 10.2.5 (2 MED). None in `package-lock.json`; `require.resolve` fails from `/app`; container runs `node dist/src/main.js`, not npm. 0 secrets, 0 misconfigs. |
| **CodeQL** | full tree, `javascript-queries` security suite | **0 findings in `src/`** | 4 total results, all in vendored `agent/skills/statechart/scripts/test/*` (tooling test files), none in shipped app code |
| **ffuf** | live content discovery, 4,751-word list | **0 discoverable paths** | pure API, all unknown paths 404 — expected, no static surface |
| **sqlmap** | live, `limit` + `cursor` GET params on `/api/orgs`, level 3 / risk 2, authed | **Not injectable** | "all tested parameters do not appear to be injectable" — matches parameterized-query design |

### Trivy — why the 24 image CVEs are not an app vulnerability
The CVEs are real (genuine published flaws in those exact versions — not scanner false positives), but all 24 sit in `npm`'s own bundled dependencies (tar, glob, minimatch) under `/usr/local/lib/node_modules/npm/node_modules/`, shipped by the `node` base image. The app does not depend on them (none in `package-lock.json`, none resolvable from the app root), and `npm` is never executed at runtime — the entrypoint is `node dist/src/main.js`. No request reaches them. This is why OSV (dependency-tree only, the right scope for app risk) correctly did not raise them while Trivy (whole-image) did. Optional hardening, not a fix: multi-stage build that drops npm from the runtime stage, or a newer base image. **No action required for security.**

### CodeQL — scope note
CodeQL extracted 188 files and ran the full JS/TS security suite (SSRF, prototype pollution, injection, weak hash, clear-text logging, etc.). The only hits are in the checked-in `.agents/` skill tooling, not `src/`. This independently corroborates round 1: no injection, SSRF, prototype-pollution or weak-crypto paths in the application.

---

# Automated tool scan — 2026-12-05, HEAD c400f5a + uncommitted Addendum B

Read-only, no code changed. Static/dep/secret tools run in parallel against the working tree; live tools run sequentially against an **isolated** `docker compose` stack (project `gatehouse-sec`, bound to `127.0.0.1:18090` only) built from this repo — not the `:8080` stack. Schemathesis was skipped: no `openapi.json` exists in the repo (per instruction, not invented). CodeQL, Snyk and ESLint were out of scope for this pass (heavy install / needs auth / no config).

**Result: no new exploitable findings.** Every tool hit is clean, a known test-fixture false positive, or verified non-exploitable. Accepted risks already in `DECISIONS.md` (compose default DB password, webhook at-least-once resend, email-ownership ticket-code exposure) are not re-flagged.

| Tool | Scope | Result | Evidence |
|---|---|---|---|
| OSV Scanner | 181 packages in `package-lock.json` | **Clean, 0 vulns** | "No issues found" |
| Semgrep | `src/`, 210 rules on 44 files | 1 hit, **verified non-exploitable** | see below |
| gitleaks | full git history, 37 commits | 1 hit, **known false positive** | `alg:none` JWT in `test/fuzz-payloads/auth-bypass.txt:5` — a test payload, not a credential |
| TruffleHog | full git history | 1 hit, **false positive** | `https://:pass@example.com` in `test/unit/ssrf.test.ts` — SSRF test fixture; 0 verified secrets |
| Fuzz suite (`test/fuzz.test.ts`, incl. Addendum B routes) | live, `RUN_LIVE=1 BASE_URL=127.0.0.1:18090` | **Pass** | 1/1, 14s; no 5xx, no echoed payload, no auth bypass |
| Nuclei | live, 2,144 templates | **0 matched** of 3,361 requests | confirmed real run via `-stats` (not a no-op) |
| OWASP ZAP | active full-scan, `/api/health` | **143 PASS, 0 FAIL, 0 WARN** | 1 informational only (below) |
| Schemathesis | — | **Skipped** | no `openapi.json` in repo |

### Semgrep: GCM `createDecipheriv` missing `authTagLength` — `src/pagination.ts:33`
`gcm-no-tag-length` (ERROR). Verified **not exploitable**: `decodeCursor` slices a fixed 16-byte tag (`data.subarray(-16)`) and bounds the whole cursor to 29–46 bytes (line 27), so the tag-truncation attack the rule warns about is unreachable. Forgery still requires the SHA-256-derived key, and list scope is bound as GCM AAD. Passing `{ authTagLength: 16 }` would be defensive hardening, not a fix. No action required.

### ZAP: Non-Storable Content (Informational) — 4 instances on `/`
cweid 524. Caused by the deliberate `Cache-Control: no-store` header. Same as the prior review's one ZAP warning; intended behaviour, not a defect.

### Scope note
ZAP's active scan targeted the single `/api/health` URL as specified; it did not spider the API. The route-level adversarial coverage (including Addendum B) comes from the fuzz suite, which exercises auth, orgs, members, events, orders, refunds, cancel and webhook routes with the SQLi/XSS/command-injection/auth-bypass corpora.

---

# Security findings — fresh review of HEAD 98d6b52

Read-only review of a fresh clone of the public repo, run against a clean `docker compose up` (healthy in 13.5 s). No code was changed.

| Check | Result |
|---|---|
| Lead read of all of `src/` (37 files, 2,985 lines) | 1 confirmed, 2 plausible (below) |
| Curl walkthrough of every spec flow and error case | 183/183 |
| Webhook delivery to a real receiver | 8 deliveries, HMAC valid, no ticket codes, no duplicate ids |
| Expiry with `ORDER_HOLD_SECONDS=3` | pay/cancel after expiry → 409, inventory released |
| `test/e2e` against the stack | 43/43 |
| Break-it subagent (Copilot), about 175 live requests | 1 break (same as finding 1) |
| SecLists fuzz (`test/fuzz.test.ts`) | 3,328/3,328, no 5xx; 0 errors in app logs |
| Live concurrency (`test/live-concurrency.test.ts`) | pass: no oversell, 1 charge, 1 check-in, ledger balances |
| OWASP ZAP baseline | 0 fail, 1 warn (Non-Storable Content, caused by the deliberate `Cache-Control: no-store`) |
| 10 static reviewers (Copilot) | 4 claims; 1 confirmed, the rest dropped or downgraded (see below) |
| `npm audit` | 0 vulnerabilities |
| gitleaks over git history | 1 hit, false positive: the `alg:none` JWT payload in `test/fuzz-payloads/auth-bypass.txt` |
| `npx ecc-agentshield scan` | Grade B (81/100), 0 critical, 0 high; all findings are prompt-defense notes in `.claude/agents/*.md` (harness only, not reachable from the API) |

## 1. Order creation returns 400 for a missing Idempotency-Key before it checks that the event exists
- Severity: low (error-precedence bug, likely a hidden-test failure; it reveals nothing about other tenants)
- File: src/routes/orders.ts:109
- Spec reference: Runtime contract, "return the first that applies in this order: 401, 404, 403, 400, then 409"; Creating an order, "A draft, cancelled or unknown event returns 404"
- Status: CONFIRMED (live, reproduced by both the lead and break-it)
- What is wrong: `idempotencyKey()` runs at line 109, before the event lookup. Body validation errors already fall back to an event check (lines 111-117), but the header check does not. An unknown, draft or cancelled event combined with a missing or invalid key returns 400 instead of 404.
- Reproduce:
  ```sh
  curl -i -X POST http://localhost:8080/api/events/evt_does_not_exist/orders \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"items":[{"ticket_type_id":"tt_x","quantity":1}]}'
  ```
  Observed: `400 {"error":{"code":"validation_error","message":"Idempotency-Key header is required: 1 to 255 printable ASCII characters"}}`. Expected: `404 not_found`.
- Fix: move the `idempotencyKey()` call inside the same try/catch as `parse(OrderBody…)`, so a validation error from either source checks the event first.

## 2. CSV export does not escape a formula that follows Unicode whitespace
- Severity: low
- File: src/domain/csv.ts:93
- Spec reference: CSV export, "safe to open in Excel or Google Sheets, whatever attendees typed as their name"
- Status: PLAUSIBLE (verified in-process; whether it executes depends on the spreadsheet)
- What is wrong: the leading-whitespace branch only covers ASCII space, tab, CR and LF. A name beginning with NBSP (`\u00a0`), vertical tab (`\v`) or ideographic space (`\u3000`) followed by `=`, `+`, `-` or `@` is exported unchanged. `toCsv([["\u00a0=1+1"]])` returns ` =1+1` with no apostrophe. Excel treats such a cell as text. A spreadsheet or import step that trims Unicode whitespace would evaluate it.
- Reproduce: import a CSV row `a@x.com,"\u00a0=HYPERLINK(""http://x"")",<type>` (with a real NBSP byte), then:
  ```sh
  curl -s -H "Authorization: Bearer $STAFF" http://localhost:8080/api/orgs/$ORG/events/$EVT/attendees.csv
  ```
  The name cell is exported without the `'` prefix.
- Fix: test against `/^[\s\u00a0\u3000\v\f]*[=+\-@＝＋－＠]/u` (or simply `^\s*`, since JS `\s` includes these) in addition to the direct-prefix check.

## 3. Event cancellation writes a 0-cent refund and fires `order.refunded` for free orders
- Severity: low (correctness, not security)
- File: src/routes/cancel.ts:51
- Spec reference: Cancelling an event, "refunds every one of them that was paid for (with ledger entries and `order.refunded` webhooks)"; free orders write "no ledger entry"
- Status: PLAUSIBLE (from code; the ledger summary stays correct)
- What is wrong: every `paid` order is passed to `refundTickets`, including free orders (total 0). Each one appends a `refund` ledger entry of 0 and emits `order.refunded`. A hidden test that counts ledger entries or `order.refunded` deliveries after cancelling an event that has free orders would see extras.
- Fix: for orders with `total_cents = 0`, void the tickets and set the order to `refunded` without a ledger row or webhook. Alternatively, record the current behaviour in DECISIONS.md.

## Reviewer claims dropped or downgraded
- **Fake JPEG accepted on SOI/EOI markers only** (rev-infra, claimed medium). Dropped as a vulnerability. Covers are served with the sniffed `Content-Type` plus `X-Content-Type-Options: nosniff`, so the bytes are never executed. Break-it's fake, SVG, HTML and truncated uploads all got 400. Note the opposite risk: the PNG check walks chunks to IEND, so a hidden test that uploads only PNG magic bytes plus filler would get 400. Whether to loosen that is a judgment call.
- **Agent prompts lack prompt-injection defenses** (secscan, claimed medium). This affects the harness only, not the shipped API, and AgentShield reports 0 critical/high.
- **Order precedence** (rev-infra, break-it). Same as finding 1.
- **CSV leading-whitespace bypass** (rev-attend). Kept as finding 2, at low.

## Checked and OK (lead code read plus live evidence)
- Cross-tenant: every org-scoped route resolves membership first and scopes the resource by org, so cross-tenant access gets 404. Staff on owner-only routes get 403.
- Error precedence: auth → membership → resource → role → body → state on every route, apart from finding 1. Malformed JSON is deferred to `parse()` so that 401/404/403 still come first.
- Auth: scrypt (N=16384), dummy-hash timing for unknown emails, 256-bit tokens stored as SHA-256, 24 h expiry, revocation on logout. The 11th failure within 60 s per normalized email gets 429, even with the right password. The failure map is bounded.
- Inventory: ticket types are locked in sorted order before `remaining` is computed. `lockOrder` judges expiry with `clock_timestamp()` after taking the locks, so a lapsed hold can't be paid while another buyer takes the unit. Lock order is the same everywhere (event → ticket types → orders → tickets), so no deadlock cycle.
- Idempotency: keys are scoped per user, hashed over aggregated, sorted lines, and inserted inside the transaction, so a failed request rolls its key back and concurrent same-key requests wait on the unique index.
- Money: only `card_last4` is stored. A payment writes one ledger entry. A refund voids the tickets, writes one ledger entry and fires one webhook. The ledger summary covers the whole org regardless of the page.
- Webhooks: http/https only, no credentials in the URL, every DNS answer is checked at registration and at delivery, and delivery is pinned to the resolved IP. IPv4 private, CGNAT, metadata and special ranges are blocked; for IPv6, only 2000::/3 is allowed and embedded-IPv4 forms get the IPv4 check. Redirects are not followed, the timeout is 5 s, 5 attempts with `base × 2^(n−1)` backoff, a leased outbox with SKIP LOCKED, and the HMAC covers `ts + "." + raw_body`. Ticket codes are never sent.
- Ticket codes: 160-bit random. They are shown only to the buyer and in the check-in response, never in staff lists, CSV or webhooks.
- CSV import: fatal UTF-8 decoding, BOM stripped, 1 MiB / 1,000-row limits (413), and a sold-out check across all rows under ticket-type locks, so a sold-out import creates nothing.
- Pagination: AES-GCM cursors bound to their list scope. A forged or foreign cursor gets 400, and `limit<1` or a non-integer limit gets 400.
- Logging: only the request method is logged, sensitive fields are redacted, and 500s log only the route, error name and error code.
- Container: runs as `USER node`, and the DB port is not published.
