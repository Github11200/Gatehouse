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

Local i7-12700H (20 logical CPUs), Compose app on Node 24 and PostgreSQL 17, one run on a fresh volume on 2026-12-05, after the hot-path fix. Zero warmup and measured errors.

| Route | p50 | p95 | Max | Errors / 1,000 |
|---|---:|---:|---:|---:|
| `GET /api/events` | 27.91 | 36.57 | 44.22 | 0 |
| `GET /api/events/:eventId` | 11.40 | 16.36 | 20.87 | 0 |
| `GET /api/orders/:orderId` | 15.83 | 21.05 | 25.68 | 0 |
| `GET /api/orgs/:orgId/orders` | 40.03 | 53.48 | 62.43 | 0 |
| `GET /api/orgs/:orgId/events/:eventId/attendees` | 27.80 | 35.06 | 42.49 | 0 |
| `GET /api/orgs/:orgId/ledger` | 45.41 | 54.17 | 59.68 | 0 |
| `POST /api/events/:eventId/orders` (one hot type) | 198.94 | 231.79 | 236.28 | 0 |
| `POST /api/events/:eventId/orders` (200 types) | 25.66 | 35.40 | 50.53 | 0 |

Before the fix the hot type measured 384–433 ms p95 here.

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
| Hot create | Every order on the type waits on its row lock (`FOR UPDATE`) until the holder commits, so p95 is about 50 x the lock hold time. Sampling `pg_stat_activity` showed up to 19 of 20 pool sessions waiting on that lock. The holder's time went mostly to the stock query, which hash-joined every pending order in the database (4.5 ms with 15,322 pending orders), and to the commit's WAL flush. The stock query now looks up each item's order by primary key (1.8 ms, independent of other events), and order creation commits without waiting for the flush (DECISIONS.md). |
| Spread create | Same validation, availability, idempotency and writes, but distributed row locks let multiple transactions proceed at once. Pooling, SQL round trips and commits remain; contention on one type no longer dominates. |

All routes met the strict 500 ms p95 target; no production query or index was changed.
