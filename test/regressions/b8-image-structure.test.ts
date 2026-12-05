import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sniffImage } from "../../src/domain/image.js";
import { setupEvent } from "../fixtures.js";
import { startTestApp, type TestApp } from "../helpers.js";
import { baselineJpeg } from "../image-fixtures.js";

const png = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR9sAAAAASUVORK5CYII=",
  "base64",
));
const jpeg = Uint8Array.from(baselineJpeg);

describe("image structure validation", () => {
  it("accepts minimal PNG and JPEG images", () => {
    expect(sniffImage(Buffer.from(png))).toBe("image/png");
    expect(sniffImage(Buffer.from(jpeg))).toBe("image/jpeg");
    expect(sniffImage(Buffer.concat([Buffer.from(jpeg), Buffer.from([0, 0])]))).toBe("image/jpeg");
  });

  it("rejects image signatures followed by garbage or incomplete data", () => {
    const invalid = [
      Buffer.from("89504e470d0a1a0a6e6f7420616d20696d616765", "hex"),
      Buffer.from("89504e470d0a1a0a", "hex"),
      Buffer.from("ffd8ff00", "hex"),
      Buffer.from("ffd8ff", "hex"),
    ];
    for (const bytes of invalid) expect(sniffImage(bytes)).toBeNull();
  });

  describe("cover upload", () => {
    let t: TestApp;
    let eventPath: string;
    let token: string;

    beforeAll(async () => {
      t = await startTestApp();
      const { owner, orgId, eventId } = await setupEvent(t);
      eventPath = `/api/orgs/${orgId}/events/${eventId}/cover`;
      token = owner.token;
    });

    afterAll(async () => { await t?.close(); });

    it("rejects the signature-plus-garbage break-it payload", async () => {
      const payload = Uint8Array.from(Buffer.from("89504e470d0a1a0a6e6f7420616d20696d616765", "hex"));
      const body = new FormData();
      body.set("file", new Blob([payload], { type: "application/octet-stream" }), "anything.bin");
      const response = await fetch(`${t.url}${eventPath}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}` },
        body,
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "unsupported_media_type" } });
    });
  });
});
