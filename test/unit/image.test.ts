import { describe, expect, it } from "vitest";
import { sniffImage } from "../../src/domain/image.js";

describe("sniffImage", () => {
  it("recognizes well-formed PNG and JPEG images and rejects signatures with garbage", () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR9sAAAAASUVORK5CYII=", "base64");
    expect(sniffImage(png)).toBe("image/png");
    expect(sniffImage(Buffer.concat([png, Buffer.from("garbage")]))).toBeNull();
    expect(sniffImage(Buffer.from("ffd8ff00ffd9", "hex"))).toBe("image/jpeg");
    expect(sniffImage(Buffer.from("ffd8ff00", "hex"))).toBeNull();
  });
  it("rejects incomplete signatures and other formats", () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from("89504e470d0a1a", "hex"), Buffer.from("ffd8", "hex"), Buffer.from("GIF89a"), Buffer.from("<svg></svg>"), Buffer.from("text")]) {
      expect(sniffImage(bytes)).toBeNull();
    }
  });
});
