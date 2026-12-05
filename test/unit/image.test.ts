import { describe, expect, it } from "vitest";
import { sniffImage } from "../../src/domain/image.js";
import { baselineJpeg } from "../image-fixtures.js";

describe("sniffImage", () => {
  it("recognizes PNG and JPEG by magic bytes", () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR9sAAAAASUVORK5CYII=", "base64");
    expect(sniffImage(png)).toBe("image/png");
    expect(sniffImage(baselineJpeg)).toBe("image/jpeg");
  });
  it("rejects incomplete signatures and other formats", () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from("89504e470d0a1a", "hex"), Buffer.from("ffd8", "hex"), Buffer.from("GIF89a"), Buffer.from("<svg></svg>"), Buffer.from("text")]) {
      expect(sniffImage(bytes)).toBeNull();
    }
  });
});
