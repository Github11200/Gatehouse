-- Run via load.ts after its API calls create the organization and its owner.
BEGIN;

-- Match the app's URL-safe random ID format. UUID bytes avoid extra extensions.
CREATE FUNCTION pg_temp.url64(data bytea) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT rtrim(translate(encode(data, 'base64'), '+/', '-_'), '=');
$$;
CREATE FUNCTION pg_temp.perf_id(prefix text) RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT prefix || '_' || pg_temp.url64(uuid_send(gen_random_uuid()));
$$;

CREATE TEMP TABLE perf_events ON COMMIT DROP AS
SELECT n, pg_temp.perf_id('evt') AS id,
       date_trunc('day', now(), 'UTC') + make_interval(days => 30 + n, hours => 18) AS starts_at
FROM generate_series(1, 100) AS g(n);

INSERT INTO events (id, org_id, title, description, timezone, starts_at_local, ends_at_local, starts_at, ends_at, status)
SELECT id, :'org_id', 'Gatehouse Performance Event ' || n, 'An evening of live talks and music.', 'UTC',
       to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS'),
       to_char((starts_at + interval '3 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS'),
       starts_at, starts_at + interval '3 hours', 'published'
FROM perf_events ORDER BY n;

CREATE TEMP TABLE perf_types ON COMMIT DROP AS
SELECT e.n AS event_n, e.id AS event_id, tier, pg_temp.perf_id('tt') AS id,
       CASE tier WHEN 1 THEN 3500 ELSE 7500 END AS price
FROM perf_events e CROSS JOIN generate_series(1, 2) AS g(tier);

INSERT INTO ticket_types (id, event_id, name, price_cents, quantity, max_per_order)
SELECT id, event_id, CASE tier WHEN 1 THEN 'General Admission' ELSE 'VIP' END, price, 10000, 6
FROM perf_types ORDER BY event_n, tier;

CREATE TEMP TABLE perf_buyers ON COMMIT DROP AS
SELECT n, pg_temp.perf_id('usr') AS id, 'Buyer ' || n AS name,
       'buyer-' || n || '+' || lower(:'org_id') || '@example.test' AS email
FROM generate_series(1, 1000) AS g(n);

INSERT INTO users (id, email, email_lower, name, password_hash)
SELECT id, email, email, name, 'fixture-no-login' FROM perf_buyers ORDER BY n;

-- The busiest event has 2,000 tickets, 1,600 in General Admission. The other
-- 8,000 are spread across 99 events. Every paid order bought two tickets.
CREATE TEMP TABLE perf_orders ON COMMIT DROP AS
SELECT g.n, pg_temp.perf_id('ord') AS id, b.id AS user_id, b.email, b.name,
       tt.event_id, tt.id AS type_id, tt.price, CASE WHEN g.n <= 5000 THEN 2 ELSE 1 END AS qty,
       CASE WHEN g.n <= 5000 THEN now() - interval '1 day' + g.n * interval '1 second' ELSE now() END AS created_at
FROM generate_series(1, 5500) AS g(n)
JOIN perf_buyers b ON b.n = 1 + ((g.n - 1) % 1000)
JOIN perf_types tt ON tt.event_n = CASE
  WHEN g.n <= 1000 THEN 1 WHEN g.n <= 5000 THEN 2 + ((g.n - 1001) % 99) ELSE 1 + ((g.n - 5001) % 100) END
AND tt.tier = CASE WHEN g.n <= 1000 THEN 1 + (g.n > 800)::int ELSE 1 + (g.n % 7 = 0)::int END;

INSERT INTO orders (id, user_id, event_id, org_id, status, total_cents, expires_at, card_last4, paid_at, created_at, updated_at)
SELECT id, user_id, event_id, :'org_id', CASE WHEN n <= 5000 THEN 'paid' ELSE 'pending' END, qty * price,
       CASE WHEN n > 5000 THEN now() + interval '10 minutes' END,
       CASE WHEN n <= 5000 THEN '4242' END,
       CASE WHEN n <= 5000 THEN created_at END, created_at, created_at
FROM perf_orders ORDER BY n;

INSERT INTO order_items (order_id, ticket_type_id, quantity, unit_price_cents)
SELECT id, type_id, qty, price FROM perf_orders ORDER BY n;

INSERT INTO tickets (id, order_id, event_id, ticket_type_id, holder_email, holder_name, code, price_cents, created_at)
SELECT pg_temp.perf_id('tkt'), o.id, event_id, type_id, email, name,
       pg_temp.url64(uuid_send(gen_random_uuid()) || substring(uuid_send(gen_random_uuid()) FOR 4)), price, created_at
FROM perf_orders o CROSS JOIN LATERAL generate_series(1, o.qty) AS g(unit)
WHERE n <= 5000 ORDER BY n, unit;

INSERT INTO ledger_entries (id, org_id, order_id, type, amount_cents, created_at)
SELECT pg_temp.perf_id('led'), :'org_id', id, 'payment', qty * price, created_at
FROM perf_orders WHERE n <= 5000 ORDER BY n;

ANALYZE users, events, ticket_types, orders, order_items, tickets, ledger_entries;

SELECT json_build_object(
  'targets', (SELECT json_agg(json_build_object('eventId', event_id, 'typeId', id) ORDER BY event_n, tier) FROM perf_types),
  'orderIds', (SELECT json_agg(id ORDER BY n) FROM perf_orders WHERE n <= 5000 AND n % 50 = 0),
  'counts', json_build_object(
    'events', (SELECT count(*) FROM events WHERE org_id = :'org_id'),
    'tickets', (SELECT count(*) FROM tickets t JOIN events e ON e.id = t.event_id WHERE e.org_id = :'org_id'),
    'ledger', (SELECT count(*) FROM ledger_entries WHERE org_id = :'org_id'),
    'paid', (SELECT count(*) FROM orders WHERE org_id = :'org_id' AND status = 'paid'),
    'pending', (SELECT count(*) FROM orders WHERE org_id = :'org_id' AND status = 'pending' AND expires_at > now())
  )
);
COMMIT;
