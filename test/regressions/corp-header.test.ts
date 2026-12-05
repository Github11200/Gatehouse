import { expect, it } from "vitest";
import { setupEvent } from "../fixtures.js";
import { startTestApp } from "../helpers.js";

it("sets CORP to same-origin except for published event covers", async () => {
  const t = await startTestApp();
  try {
    const json = await t.api("GET", "/api/health");
    expect(json.headers.get("cross-origin-resource-policy")).toBe("same-origin");

    const error = await t.api("GET", "/api/not-found");
    expect(error.status).toBe(404);
    expect(error.headers.get("cross-origin-resource-policy")).toBe("same-origin");

    const { owner, eventId, orgId } = await setupEvent(t);
    const form = new FormData();
    form.set(
      "file",
      new Blob([Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR9sAAAAASUVORK5CYII=", "base64"))], { type: "image/png" }),
      "cover.png",
    );
    const upload = await fetch(`${t.url}/api/orgs/${orgId}/events/${eventId}/cover`, {
      method: "PUT",
      headers: { authorization: `Bearer ${owner.token}` },
      body: form,
    });
    expect(upload.status).toBe(200);

    const cover = await t.api("GET", `/api/events/${eventId}/cover`);
    expect(cover.status).toBe(200);
    expect(cover.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
  } finally {
    await t.close();
  }
});
