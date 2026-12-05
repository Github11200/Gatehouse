import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { LIMITS } from "./config.js";
import { invalid } from "./errors.js";

// Lists order by `seq`; cursors encrypt it so its global value is not exposed.
// The list's scope is GCM associated data: a cursor only decrypts on the list that issued it.
export interface Page {
  limit: number;
  after: number;
}

function cursorKey(secret: Buffer): Buffer {
  return createHash("sha256").update("gatehouse:pagination-cursor\0").update(secret).digest();
}

function encodeCursor(secret: Buffer, seq: number, scope: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cursorKey(secret), iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(scope, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(String(seq), "utf8"), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString("base64url");
}

function decodeCursor(secret: Buffer, cursor: string, scope: string): number {
  if (!/^[A-Za-z0-9_-]{39,62}$/.test(cursor)) throw invalid("Invalid cursor");
  const data = Buffer.from(cursor, "base64url");
  if (data.toString("base64url") !== cursor || data.length < 29 || data.length > 46) {
    throw invalid("Invalid cursor");
  }

  let plaintext: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", cursorKey(secret), data.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(scope, "utf8"));
    decipher.setAuthTag(data.subarray(-16));
    plaintext = Buffer.concat([
      decipher.update(data.subarray(12, -16)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw invalid("Invalid cursor");
  }

  if (!/^\d{1,18}$/.test(plaintext)) throw invalid("Invalid cursor");
  return Number(plaintext);
}

export function parsePage(query: unknown, secret: Buffer, scope = ""): Page {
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
    after = decodeCursor(secret, q.cursor, scope);
  }
  return { limit, after };
}

// rows must be fetched with `seq > page.after ORDER BY seq LIMIT page.limit + 1`.
export function toPage<R extends { seq: number }, T>(
  rows: R[],
  page: Page,
  secret: Buffer,
  present: (r: R) => T,
  scope = "",
): { items: T[]; next_cursor: string | null } {
  const more = rows.length > page.limit;
  const slice = more ? rows.slice(0, page.limit) : rows;
  const last = slice[slice.length - 1];
  return {
    items: slice.map(present),
    next_cursor: more && last ? encodeCursor(secret, last.seq, scope) : null,
  };
}
