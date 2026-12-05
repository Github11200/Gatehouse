# Gatehouse latency benchmark

From the repo root on the laptop, use a **disposable, empty** Compose database. Port 8080 must be free; coordinate with anyone using the stack. To repeat, remove the previous run's volume before starting again.

```sh
npm ci
# For a previous disposable run only: docker compose down -v
docker compose up -d --build --wait
npx --no-install tsx test/perf/load.ts
# After collecting results/plans; deletes the Compose application DB volume:
docker compose down -v
```

`load.ts` creates two authenticated accounts and the org through the API, then pipes `seed.sql` into `docker compose exec -T db psql -U gatehouse -d gatehouse`. It checks for 100 published events, 10,000 tickets from 5,000 paid orders, 5,000 payment ledger entries and 500 live pending orders. The busiest event has 2,000 tickets, 1,600 of them on the hot type. Setup took 1.33 s in the repeat run.

Each scenario runs separately with 50 closed-loop workers, with one in-flight request per worker. There are 100 warmup requests and 1,000 measured requests per scenario. Timings are client-side wall time through the full response body, in ms; p50 and p95 use nearest rank over successful responses. All list requests use the default limit (50) with no cursor. Event detail rotates across 100 events; order detail rotates across 100 paid orders using the owner session. Attendees targets the busiest event. Orders use the buyer session, a fresh idempotency key for every request, and one paid ticket per order (resulting in a pending hold). The hot scenario uses one ticket type; spread rotates across all 200. Both write scenarios share the seed, so spread starts with the hot scenario's holds still live. The command exits nonzero on any errors (including warmup), or any p95 ≥ 500 ms.

## Results

Local i7-12700H (20 logical CPUs), Node 26.9.0 load client, Compose app on Node 24.23.0 and PostgreSQL 17.12. Two runs on fresh volumes. p50, p95 and max are from the repeat run; the first p95 is included to show run-to-run variation. Both runs had zero warmup and measured errors.

| Route | p50 | p95 | Max | Errors / 1,000 | First-run p95 |
|---|---:|---:|---:|---:|---:|
| `GET /api/events` | 26.97 | 37.66 | 48.45 | 0 | 102.56 |
| `GET /api/events/:eventId` | 7.97 | 16.00 | 28.06 | 0 | 70.03 |
| `GET /api/orders/:orderId` | 10.24 | 18.11 | 24.84 | 0 | 37.56 |
| `GET /api/orgs/:orgId/orders` | 30.22 | 35.68 | 42.32 | 0 | 45.22 |
| `GET /api/orgs/:orgId/events/:eventId/attendees` | 20.41 | 24.50 | 31.85 | 0 | 25.72 |
| `GET /api/orgs/:orgId/ledger` | 15.44 | 19.46 | 25.17 | 0 | 18.57 |
| `POST /api/events/:eventId/orders` (one hot type) | 369.88 | 384.22 | 402.04 | 0 | 433.13 |
| `POST /api/events/:eventId/orders` (200 types) | 38.91 | 64.46 | 81.56 | 0 | 51.49 |

## What limits each route

Single-query execution times below are from `EXPLAIN (ANALYZE, BUFFERS)` immediately after the first run, not HTTP timings. They do not include pool or lock queueing in the load test, DB round trips, or HTTP serialization and transfer. The run prints IDs to reuse in plans before tearing down the volume.

| Route | Main work |
|---|---|
| Public event list | `events_published` supplies 51 rows in sequence order (0.052 ms in PostgreSQL). The request still has to present, serialize and transfer 50 event objects. |
| Public event detail | Loads the event and computes availability for both ticket types. The busiest event's inventory query took 3.739 ms; it counts issued tickets and joins live holds for each type. Most events in the rotation are smaller. |
| Order detail | Session and owner membership checks, order and item lookups, and a two-ticket response. `tickets_order` and the two-row sort took 0.059 ms; the handler makes several DB round trips. |
| Org order list | Fetches 51 orders (0.058 ms for the page query), then batches item lookup and presents 50 orders with nested items. Session and membership checks also run. |
| Attendee list | Session, membership and event checks plus one page query (0.061 ms for 51 candidates, no search), then formats 50 tickets. It does not load all 2,000 attendees. |
| Ledger | Auth and owner checks, plus a bounded page and a whole-org aggregate. PostgreSQL scanned 5,000 rows for the summary and fetched 51 for the page in 1.348 ms combined. The full summary, not paging, is the part that grows with ledger size. |
| Hot create | The transaction locks the ticket-type row with `FOR UPDATE` and holds it through inventory checks and writes. With a 20-connection app pool, the repeat run sampled up to 19 PostgreSQL sessions waiting on the ticket-type lock; other requests can queue for a pool slot. The uncontended `LockRows` query took 0.098 ms. The locked inventory query took 2.483 ms after the first run: an index-only count over 1,600 tickets and a hash join of live pending orders (`orders_pending_expiry`) with type-specific items (`order_items_tt`). That query adds to lock hold time, but a single execution does not explain a 384–433 ms HTTP p95. |
| Spread create | Same validation, availability, idempotency and writes, but distributed row locks let multiple transactions proceed at once. Pooling, SQL round trips and commits remain; contention on one type no longer dominates. |

All routes met the strict 500 ms p95 target; no production query or index was changed.
