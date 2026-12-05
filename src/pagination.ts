import { createHmac, timingSafeEqual } from "node:crypto";
import { LIMITS } from "./config.js";
import { invalid } from "./errors.js";

// Lists order by the table's `seq` column. A cursor is an HMAC-signed seq,
// so a cursor the server didn't issue fails verification and returns 400.
export interface Page {
  limit: number;
  after: number;
}

function sign(secret: Buffer, seq: number): string {
  return createHmac("sha256", secret).update(`cursor:${seq}`).digest("base64url").slice(0, 22);
}

export function parsePage(query: unknown, secret: Buffer): Page {
  const q = (query ?? {}) as Record<string, unknown>;
  let limit: number = LIMITS.pageDefault;
  if (q.limit !== undefined) {
    if (typeof q.limit !== "string" || !/^-?\d+$/.test(q.limit)) throw invalid("limit must be an integer");
    const n = Number(q.limit);
    if (n < 1) throw invalid("limit must be at least 1");
    limit = Math.min(n, LIMITS.pageMax);
  }
  let after = 0;
  if (q.cursor !== undefined) {
    if (typeof q.cursor !== "string") throw invalid("Invalid cursor");
    const m = /^(\d{1,18})\.([A-Za-z0-9_-]{22})$/.exec(q.cursor);
    if (!m) throw invalid("Invalid cursor");
    const seq = Number(m[1]);
    const expected = Buffer.from(sign(secret, seq));
    const given = Buffer.from(m[2]);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw invalid("Invalid cursor");
    after = seq;
  }
  return { limit, after };
}

// rows must be fetched with `seq > page.after ORDER BY seq LIMIT page.limit + 1`.
export function toPage<R extends { seq: number }, T>(
  rows: R[],
  page: Page,
  secret: Buffer,
  present: (r: R) => T,
): { items: T[]; next_cursor: string | null } {
  const more = rows.length > page.limit;
  const slice = more ? rows.slice(0, page.limit) : rows;
  const last = slice[slice.length - 1];
  return {
    items: slice.map(present),
    next_cursor: more && last ? `${last.seq}.${sign(secret, last.seq)}` : null,
  };
}
