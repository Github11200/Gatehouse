import { describe, expect, it } from "vitest";
import { createEvent, setupEvent, addMember } from "../fixtures.js";
import { startTestApp } from "../helpers.js";

describe("pagination cursor scope", () => {
  it("rejects a cursor from another list and continues on its original list", async () => {
    const t = await startTestApp();
    try {
      const { owner, orgId } = await setupEvent(t);
      await addMember(t, owner.token, orgId, "staff");
      await createEvent(t, owner.token, orgId);

      const firstPage = await t.api("GET", `/api/orgs/${orgId}/events?limit=1`, { token: owner.token });
      expect(firstPage.status).toBe(200);
      expect(firstPage.body.next_cursor).toEqual(expect.any(String));

      const membersPage = await t.api(
        "GET",
        `/api/orgs/${orgId}/members?limit=1&cursor=${encodeURIComponent(firstPage.body.next_cursor)}`,
        { token: owner.token },
      );
      expect(membersPage.status).toBe(400);
      expect(membersPage.body.error.code).toBe("validation_error");

      const nextEventsPage = await t.api(
        "GET",
        `/api/orgs/${orgId}/events?limit=1&cursor=${encodeURIComponent(firstPage.body.next_cursor)}`,
        { token: owner.token },
      );
      expect(nextEventsPage.status).toBe(200);
      expect(nextEventsPage.body.items).toHaveLength(1);
      expect(nextEventsPage.body.next_cursor).toBeNull();
    } finally {
      await t.close();
    }
  });
});
