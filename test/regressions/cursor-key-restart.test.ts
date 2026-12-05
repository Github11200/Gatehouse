import { describe, expect, it } from "vitest";
import { createOrg } from "../fixtures.js";
import { register, startTestApp } from "../helpers.js";

describe("pagination cursor key persistence", () => {
  it("accepts a cursor from another app instance using the same database", async () => {
    const first = await startTestApp();
    let second: Awaited<ReturnType<typeof startTestApp>> | undefined;
    try {
      const owner = await register(first);
      await createOrg(first, owner.token);
      await createOrg(first, owner.token);

      const firstPage = await first.api("GET", "/api/orgs?limit=1", { token: owner.token });
      expect(firstPage).toMatchObject({
        status: 200,
        body: { items: [expect.any(Object)], next_cursor: expect.any(String) },
      });

      second = await startTestApp({ DATABASE_URL: first.config.databaseUrl });
      const nextPage = await second.api(
        "GET",
        `/api/orgs?limit=1&cursor=${encodeURIComponent(firstPage.body.next_cursor)}`,
        { token: owner.token },
      );

      expect(nextPage).toMatchObject({
        status: 200,
        body: { items: [expect.any(Object)], next_cursor: null },
      });
    } finally {
      await second?.close();
      await first.close();
    }
  });
});
