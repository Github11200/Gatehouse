import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/errors.js";
import { parsePage, toPage } from "../../src/pagination.js";

const secret = Buffer.from("cursor-secret-for-b5-regression");

describe("opaque pagination cursors", () => {
  it("does not expose the global sequence number", () => {
    const seq = 123456789012345;
    const result = toPage(
      [{ seq }, { seq: seq + 1 }],
      { limit: 1, after: 0 },
      secret,
      (row) => row.seq,
    );

    expect(result.next_cursor).not.toContain(String(seq));
  });

  it("uses a fresh opaque cursor for the same sequence number", () => {
    const seq = 123456789012345;
    const rows = [{ seq }, { seq: seq + 1 }];
    const first = toPage(rows, { limit: 1, after: 0 }, secret, (row) => row.seq).next_cursor;
    const second = toPage(rows, { limit: 1, after: 0 }, secret, (row) => row.seq).next_cursor;

    expect(first).not.toBe(second);
    expect(first).not.toContain(String(seq));
    expect(second).not.toContain(String(seq));
  });

  it("rejects a tampered cursor with a 400 validation_error", () => {
    const cursor = toPage(
      [{ seq: 1 }, { seq: 2 }],
      { limit: 1, after: 0 },
      secret,
      (row) => row.seq,
    ).next_cursor!;
    const tampered = `${cursor[0] === "A" ? "B" : "A"}${cursor.slice(1)}`;

    let thrown: unknown;
    try {
      parsePage({ cursor: tampered }, secret);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ApiError);
    expect(thrown).toMatchObject({ status: 400, code: "validation_error" });
  });

  it("walks every item across pages", () => {
    const rows = Array.from({ length: 7 }, (_, index) => ({ seq: 100 + index }));
    const seen: number[] = [];
    let after = 0;
    let cursor: string | null = null;

    do {
      const page = cursor ? parsePage({ limit: "2", cursor }, secret) : { limit: 2, after };
      const result = toPage(
        rows.filter((row) => row.seq > page.after).slice(0, page.limit + 1),
        page,
        secret,
        (row) => row.seq,
      );
      seen.push(...result.items);
      cursor = result.next_cursor;
      if (cursor) after = parsePage({ cursor }, secret).after;
    } while (cursor);

    expect(seen).toEqual(rows.map((row) => row.seq));
  });
});
