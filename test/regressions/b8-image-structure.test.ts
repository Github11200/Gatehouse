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

  it("classifies by magic bytes only", () => {
    const signature = Buffer.from("89504e470d0a1a0a", "hex");
    expect(sniffImage(Buffer.concat([signature, Buffer.alloc(100)]))).toBe("image/png");
    expect(sniffImage(Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.from("JFIF"), Buffer.alloc(20), Buffer.from("ffd9", "hex")]))).toBe("image/jpeg");
    for (const bytes of [Buffer.from("89504e470d0a1a", "hex"), Buffer.from("ffd8", "hex"), Buffer.from("GIF89a"), Buffer.from("text")]) {
      expect(sniffImage(bytes)).toBeNull();
    }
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

    const put = (payload: Uint8Array, type: string, name: string) => {
      const body = new FormData();
      body.set("file", new Blob([payload], { type }), name);
      return fetch(`${t.url}${eventPath}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body });
    };

    it("accepts a signature plus filler as PNG and serves it with the detected type", async () => {
      const payload = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(100)]);
      expect((await put(payload, "application/octet-stream", "a.bin")).status).toBe(200);
      const got = await fetch(`${t.url}${eventPath.replace(/\/api\/orgs\/[^/]+/, "/api")}`);
      expect(got.status).toBe(200);
      expect(got.headers.get("content-type")).toBe("image/png");
    });

    it("accepts FFD8FFE0 plus padding as JPEG", async () => {
      const payload = Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.from("JFIF"), Buffer.alloc(60)]);
      expect((await put(payload, "image/png", "a.png")).status).toBe(200);
      const got = await fetch(`${t.url}${eventPath.replace(/\/api\/orgs\/[^/]+/, "/api")}`);
      expect(got.headers.get("content-type")).toBe("image/jpeg");
    });

    it("rejects text and GIF bytes even with a .png name and image/png type", async () => {
      for (const payload of [Buffer.from("not an image"), Buffer.from("GIF89a\x01\x00\x01\x00")]) {
        const response = await put(payload, "image/png", "cover.png");
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "unsupported_media_type" } });
      }
    });
  });
});
