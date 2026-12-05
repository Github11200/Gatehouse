import { describe, expect, it } from "vitest";
import { sniffImage } from "../../src/domain/image.js";

describe("sniffImage", () => {
  it("recognizes PNG and JPEG signatures with or without trailing bytes", () => {
    expect(sniffImage(Buffer.from("89504e470d0a1a0a", "hex"))).toBe("image/png");
    expect(sniffImage(Buffer.from("ffd8ff00", "hex"))).toBe("image/jpeg");
  });
  it("rejects incomplete signatures and other formats", () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from("89504e470d0a1a", "hex"), Buffer.from("ffd8", "hex"), Buffer.from("GIF89a"), Buffer.from("<svg></svg>"), Buffer.from("text")]) {
      expect(sniffImage(bytes)).toBeNull();
    }
  });
});
