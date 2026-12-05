// Every value the spec (or an addendum) could change lives here.
export const LIMITS = {
  passwordMin: 10,
  passwordMax: 1024,
  tokenTtlSeconds: 24 * 60 * 60,
  loginFailureMax: 10,
  loginFailureWindowSeconds: 60,
  scryptMaxConcurrency: 16,
  // Bounds memory under a password-hash flood, but must stay well above the spec's burst
  // (50 concurrent clients, each registering at once): 429 here would fail honest clients.
  scryptMaxQueued: 1024,
  slugPattern: /^[a-z0-9-]{3,40}$/,
  pageDefault: 50,
  pageMax: 100,
  priceMax: 100_000_000,
  quantityMax: 1_000_000,
  maxPerOrderMax: 1000,
  maxPerOrderDefault: 10,
  idempotencyKeyMax: 255,
  idempotencyTtlSeconds: 24 * 60 * 60,
  csvMaxBytes: 1_048_576,
  csvMaxRows: 1000,
  csvEmailMax: 320,
  csvNameMax: 200,
  imageMaxDimension: 30_000,
  coverMaxBytes: 5_242_880,
  jsonBodyMaxBytes: 1_048_576,
  stringMax: 10_000,
  webhookTimeoutMs: 5000,
  webhookMaxAttempts: 5,
  teamMaxDepth: 5,
  // Addendum B — promo codes, fees/tax, reserved seats, transfers.
  promoCodeMin: 4,
  promoCodeMax: 32,
  promoCodePattern: /^[A-Za-z0-9-]{4,32}$/,
  discountPercentMin: 1,
  discountPercentMax: 100,
  feeCentsMax: 100_000_000,
  taxRateBpsMax: 2_500,
  seatsMax: 5_000,
  seatLabelPattern: /^[A-Za-z0-9-]{1,10}$/,
  transferMax: 3,
} as const;

export const CARDS = {
  success: "4242424242424242",
  declined: "4000000000000002",
} as const;

export const ROLES = ["owner", "staff"] as const;
export type Role = (typeof ROLES)[number];

export const TEAM_ROLES = ["lead", "member"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export const WEBHOOK_EVENT_TYPES = [
  "order.paid",
  "order.refunded",
  "ticket.checked_in",
  "waitlist.promoted",
  "event.cancelled",
  "ticket.transferred",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export interface Config {
  port: number;
  databaseUrl: string;
  orderHoldSeconds: number;
  webhookRetryBaseSeconds: number;
  webhookAllowedHosts: string[];
  cursorSecret: Buffer;
  cursorSecretConfigured: boolean;
  sweepIntervalMs: number;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (env.CURSOR_SECRET !== undefined && env.CURSOR_SECRET.length < 16) {
    console.warn("CURSOR_SECRET is set but shorter than 16 characters; use a longer secret in production");
  }
  return {
    port: intEnv(env, "PORT", 8080),
    databaseUrl,
    orderHoldSeconds: intEnv(env, "ORDER_HOLD_SECONDS", 600),
    webhookRetryBaseSeconds: intEnv(env, "WEBHOOK_RETRY_BASE_SECONDS", 2),
    webhookAllowedHosts: (env.WEBHOOK_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    cursorSecret: env.CURSOR_SECRET ? Buffer.from(env.CURSOR_SECRET) : Buffer.alloc(0),
    cursorSecretConfigured: Boolean(env.CURSOR_SECRET),
    sweepIntervalMs: intEnv(env, "SWEEP_INTERVAL_MS", 1000),
  };
}
