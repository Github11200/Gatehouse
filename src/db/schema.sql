-- Applied at startup under an advisory lock. Every statement is idempotent.
-- Ordering column: `seq` (bigserial) gives "oldest first" and backs opaque cursors.

CREATE TABLE IF NOT EXISTS app_secrets (
  name  text PRIMARY KEY,
  value bytea NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  seq           bigserial UNIQUE,
  email         text NOT NULL,
  email_lower   text NOT NULL UNIQUE,
  name          text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS orgs (
  id         text PRIMARY KEY,
  seq        bigserial UNIQUE,
  name       text NOT NULL,
  slug       text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS memberships (
  org_id     text NOT NULL REFERENCES orgs(id),
  user_id    text NOT NULL REFERENCES users(id),
  role       text NOT NULL CHECK (role IN ('owner', 'staff')),
  seq        bigserial UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS memberships_user ON memberships(user_id, seq);

CREATE TABLE IF NOT EXISTS teams (
  id             text PRIMARY KEY,
  org_id         text NOT NULL REFERENCES orgs(id),
  name           text NOT NULL,
  parent_team_id text,
  seq            bigserial UNIQUE,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, parent_team_id) REFERENCES teams(org_id, id)
);
CREATE INDEX IF NOT EXISTS teams_org ON teams(org_id, seq);
CREATE INDEX IF NOT EXISTS teams_parent ON teams(org_id, parent_team_id);

CREATE TABLE IF NOT EXISTS team_memberships (
  org_id     text NOT NULL,
  team_id    text NOT NULL,
  user_id    text NOT NULL,
  role       text NOT NULL CHECK (role IN ('lead', 'member')),
  seq        bigserial UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, team_id, user_id),
  FOREIGN KEY (org_id, team_id) REFERENCES teams(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, user_id) REFERENCES memberships(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS team_memberships_user ON team_memberships(org_id, user_id);
CREATE INDEX IF NOT EXISTS team_memberships_team ON team_memberships(org_id, team_id, seq);

CREATE TABLE IF NOT EXISTS events (
  id              text PRIMARY KEY,
  seq             bigserial UNIQUE,
  org_id          text NOT NULL REFERENCES orgs(id),
  title           text NOT NULL,
  description     text NOT NULL DEFAULT '',
  timezone        text NOT NULL,
  starts_at_local text NOT NULL,
  ends_at_local   text NOT NULL,
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'cancelled')),
  has_cover       boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
-- Addendum B: event-level tax rate in basis points (0..2500), frozen onto orders at creation.
ALTER TABLE events ADD COLUMN IF NOT EXISTS tax_rate_bps integer NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN IF NOT EXISTS team_id text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'events'::regclass AND conname = 'events_org_team_fkey') THEN
    ALTER TABLE events ADD CONSTRAINT events_org_team_fkey
      FOREIGN KEY (org_id, team_id) REFERENCES teams(org_id, id);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS events_org ON events(org_id, seq);
CREATE INDEX IF NOT EXISTS events_team ON events(org_id, team_id);
CREATE INDEX IF NOT EXISTS events_published ON events(seq) WHERE status = 'published';

CREATE TABLE IF NOT EXISTS event_covers (
  event_id   text PRIMARY KEY REFERENCES events(id),
  mime       text NOT NULL,
  data       bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ticket_types (
  id            text PRIMARY KEY,
  seq           bigserial UNIQUE,
  event_id      text NOT NULL REFERENCES events(id),
  name          text NOT NULL,
  price_cents   bigint NOT NULL,
  quantity      integer NOT NULL,
  max_per_order integer NOT NULL,
  sales_start   timestamptz,
  sales_end     timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- Addendum B: per-ticket service fee (0..100,000,000). Never discounted by promo codes.
ALTER TABLE ticket_types ADD COLUMN IF NOT EXISTS fee_cents bigint NOT NULL DEFAULT 0;
-- Addendum B: a seated ticket type draws from a fixed seat list instead of a raw quantity.
ALTER TABLE ticket_types ADD COLUMN IF NOT EXISTS seated boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS ticket_types_event ON ticket_types(event_id, seq);

CREATE TABLE IF NOT EXISTS orders (
  id          text PRIMARY KEY,
  seq         bigserial UNIQUE,
  user_id     text NOT NULL REFERENCES users(id),
  event_id    text NOT NULL REFERENCES events(id),
  org_id      text NOT NULL REFERENCES orgs(id),
  status      text NOT NULL CHECK (status IN ('pending', 'paid', 'cancelled', 'expired', 'partially_refunded', 'refunded')),
  total_cents bigint NOT NULL,
  expires_at  timestamptz,
  card_last4  text,
  paid_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, seq);
CREATE INDEX IF NOT EXISTS orders_org ON orders(org_id, seq);
CREATE INDEX IF NOT EXISTS orders_event ON orders(event_id);
CREATE INDEX IF NOT EXISTS orders_pending_expiry ON orders(expires_at) WHERE status = 'pending';
-- Addendum B: order money breakdown, frozen at creation. total_cents stays and equals
-- subtotal - discount + fees + tax. promo_code_id ties the order to its one redemption.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal_cents bigint NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_cents bigint NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS fees_cents     bigint NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tax_cents      bigint NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS promo_code_id  text;

CREATE TABLE IF NOT EXISTS order_items (
  order_id         text NOT NULL REFERENCES orders(id),
  ticket_type_id   text NOT NULL REFERENCES ticket_types(id),
  quantity         integer NOT NULL,
  unit_price_cents bigint NOT NULL,
  PRIMARY KEY (order_id, ticket_type_id)
);
-- Addendum B: per-unit money frozen at order creation. unit_price_cents stays the list price;
-- unit_discount/fee/tax capture the promo discount, service fee and tax for one ticket of this line.
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_discount_cents bigint NOT NULL DEFAULT 0;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_fee_cents bigint NOT NULL DEFAULT 0;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_tax_cents bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS order_items_tt ON order_items(ticket_type_id);

-- order_id is NULL for complimentary tickets from CSV import.
CREATE TABLE IF NOT EXISTS tickets (
  id             text PRIMARY KEY,
  seq            bigserial UNIQUE,
  order_id       text REFERENCES orders(id),
  event_id       text NOT NULL REFERENCES events(id),
  ticket_type_id text NOT NULL REFERENCES ticket_types(id),
  holder_email   text NOT NULL,
  holder_name    text NOT NULL DEFAULT '',
  code           text NOT NULL UNIQUE,
  status         text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'void', 'checked_in')),
  price_cents    bigint NOT NULL,
  checked_in_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tickets_order ON tickets(order_id);
CREATE INDEX IF NOT EXISTS tickets_event ON tickets(event_id, seq);
CREATE INDEX IF NOT EXISTS tickets_tt_status ON tickets(ticket_type_id, status);
CREATE INDEX IF NOT EXISTS tickets_holder ON tickets(lower(holder_email), seq);
-- Addendum B: price_cents keeps its meaning (the price paid). fee/tax are frozen alongside.
-- refunded_cents is the amount paid back for a void ticket (0 while valid).
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS fee_cents      bigint NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS tax_cents      bigint NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS refunded_cents bigint NOT NULL DEFAULT 0;
-- seat is the seat label for a seated ticket type, NULL for unseated. transfer_count caps at 3.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS seat           text;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS transfer_count integer NOT NULL DEFAULT 0;

-- scope is 'order' or 'refund'. A row with status_code NULL is in flight.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id      text NOT NULL REFERENCES users(id),
  scope        text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  status_code  integer,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, scope, key)
);

CREATE TABLE IF NOT EXISTS waitlist_entries (
  id             text PRIMARY KEY,
  seq            bigserial UNIQUE,
  ticket_type_id text NOT NULL REFERENCES ticket_types(id),
  user_id        text NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ticket_type_id, user_id)
);
CREATE INDEX IF NOT EXISTS waitlist_tt ON waitlist_entries(ticket_type_id, seq);

-- Addendum B: reserved seats. The seat row is the lock point for seat concurrency:
-- a buyer locks it FOR UPDATE, so a seat is never held or sold twice. order_id/ticket_id
-- point at whatever currently holds (pending order) or owns (issued ticket) the seat.
CREATE TABLE IF NOT EXISTS seats (
  id             text PRIMARY KEY,
  seq            bigserial UNIQUE,
  ticket_type_id text NOT NULL REFERENCES ticket_types(id),
  label          text NOT NULL,
  label_lower    text NOT NULL,
  status         text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'held', 'sold')),
  order_id       text REFERENCES orders(id),
  ticket_id      text REFERENCES tickets(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ticket_type_id, label_lower)
);
CREATE INDEX IF NOT EXISTS seats_tt ON seats(ticket_type_id, seq);
CREATE INDEX IF NOT EXISTS seats_order ON seats(order_id);

-- Addendum B: promo codes, unique per event. code is stored upper case; ticket_type_ids
-- empty means every ticket type. redemptions is derived from promo_redemptions.
CREATE TABLE IF NOT EXISTS promo_codes (
  id              text PRIMARY KEY,
  seq             bigserial UNIQUE,
  event_id        text NOT NULL REFERENCES events(id),
  code            text NOT NULL,
  discount_type   text NOT NULL CHECK (discount_type IN ('percent', 'amount')),
  discount_value  bigint NOT NULL,
  max_redemptions bigint,
  ticket_type_ids text[] NOT NULL DEFAULT '{}',
  starts_at       timestamptz,
  ends_at         timestamptz,
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, code)
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute
             WHERE attrelid = 'promo_codes'::regclass AND attname = 'max_redemptions'
               AND atttypid = 'integer'::regtype) THEN
    ALTER TABLE promo_codes ALTER COLUMN max_redemptions TYPE bigint;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS promo_codes_event ON promo_codes(event_id, seq);

-- One row per order that used a code. `released` flips true when the order expires or is
-- cancelled before payment, freeing the redemption; refunds never release it. The partial
-- unique index enforces "a user redeems a given code at most once" at the database level.
CREATE TABLE IF NOT EXISTS promo_redemptions (
  id            text PRIMARY KEY,
  seq           bigserial UNIQUE,
  promo_code_id text NOT NULL REFERENCES promo_codes(id),
  user_id       text NOT NULL REFERENCES users(id),
  order_id      text NOT NULL REFERENCES orders(id),
  released      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS promo_redemptions_once ON promo_redemptions(promo_code_id, user_id) WHERE NOT released;
CREATE INDEX IF NOT EXISTS promo_redemptions_code ON promo_redemptions(promo_code_id) WHERE NOT released;
CREATE UNIQUE INDEX IF NOT EXISTS promo_redemptions_order ON promo_redemptions(order_id);
CREATE INDEX IF NOT EXISTS seats_sold_ticket ON seats(ticket_id) WHERE status = 'sold';

-- Append-only. Nothing updates or deletes a ledger row.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id           text PRIMARY KEY,
  seq          bigserial UNIQUE,
  org_id       text NOT NULL REFERENCES orgs(id),
  order_id     text REFERENCES orders(id),
  type         text NOT NULL CHECK (type IN ('payment', 'refund')),
  amount_cents bigint NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_org ON ledger_entries(org_id, seq);

CREATE TABLE IF NOT EXISTS refunds (
  id           text PRIMARY KEY,
  seq          bigserial UNIQUE,
  order_id     text NOT NULL REFERENCES orders(id),
  amount_cents bigint NOT NULL,
  ticket_ids   text[] NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Pre-Addendum B orders charged only the subtotal, and refunds paid back the ticket price.
UPDATE orders SET subtotal_cents = total_cents
  WHERE total_cents > 0 AND subtotal_cents = 0 AND discount_cents = 0 AND fees_cents = 0 AND tax_cents = 0;
UPDATE tickets t SET refunded_cents = t.price_cents
  WHERE t.status = 'void' AND t.refunded_cents = 0 AND t.price_cents > 0 AND t.fee_cents = 0 AND t.tax_cents = 0
    AND EXISTS (SELECT 1 FROM refunds r WHERE r.order_id = t.order_id AND t.id = ANY(r.ticket_ids));

CREATE TABLE IF NOT EXISTS webhooks (
  id         text PRIMARY KEY,
  seq        bigserial UNIQUE,
  org_id     text NOT NULL REFERENCES orgs(id),
  url        text NOT NULL,
  events     text[] NOT NULL,
  secret     text NOT NULL,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- The creator remains identifiable even after leaving the organization.
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS lead_user_id text REFERENCES users(id);
-- Owner-created org-wide webhooks (lead_user_id IS NULL) are tied to their creator so they
-- can be soft-deleted when that owner is removed or demoted to staff.
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS created_by text REFERENCES users(id);
CREATE INDEX IF NOT EXISTS webhooks_org ON webhooks(org_id, seq);

-- One logical event per triggering action; body is the exact JSON delivered.
CREATE TABLE IF NOT EXISTS webhook_events (
  id         text PRIMARY KEY,
  org_id     text NOT NULL REFERENCES orgs(id),
  type       text NOT NULL,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Outbox: one row per (webhook, event). The dispatcher claims rows with SKIP LOCKED.
CREATE TABLE IF NOT EXISTS webhook_outbox (
  webhook_id      text NOT NULL REFERENCES webhooks(id),
  event_id        text NOT NULL REFERENCES webhook_events(id),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  done            boolean NOT NULL DEFAULT false,
  PRIMARY KEY (webhook_id, event_id)
);
CREATE INDEX IF NOT EXISTS webhook_outbox_due ON webhook_outbox(next_attempt_at) WHERE NOT done;

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id          text PRIMARY KEY,
  seq         bigserial UNIQUE,
  webhook_id  text NOT NULL REFERENCES webhooks(id),
  event_id    text NOT NULL REFERENCES webhook_events(id),
  attempt     integer NOT NULL,
  status_code integer,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_hook ON webhook_deliveries(webhook_id, seq);

-- Durable, cross-process login-failure throttling. One row per failed login attempt.
-- Rows older than loginFailureWindowSeconds are pruned opportunistically by the login path.
CREATE TABLE IF NOT EXISTS login_failures (
  email_lower text NOT NULL,
  failed_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_failures_email_time ON login_failures(email_lower, failed_at);
