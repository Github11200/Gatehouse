import { describe, expect, it } from "vitest";
import { sniffImage } from "../../src/domain/image.js";
import { baselineJpeg } from "../image-fixtures.js";

describe("sniffImage", () => {
  it("recognizes well-formed PNG and JPEG images and rejects signatures with garbage", () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR9sAAAAASUVORK5CYII=", "base64");
    expect(sniffImage(png)).toBe("image/png");
    expect(sniffImage(Buffer.concat([png, Buffer.from("garbage")]))).toBeNull();
    const baseline = baselineJpeg;
    const progressive = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wgALCAACAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAv/aAAgBAQAAAAEf/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oACAEBAAAAEP8A/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=", "base64");
    expect(sniffImage(baseline)).toBe("image/jpeg");
    expect(sniffImage(progressive)).toBe("image/jpeg");
    expect(sniffImage(Buffer.concat([baseline, Buffer.from("garbage")]))).toBeNull();
    expect(sniffImage(Buffer.from("ffd8ff00ffd9", "hex"))).toBeNull();
    expect(sniffImage(Buffer.from("ffd8ffd9", "hex"))).toBeNull();
  });
  it("rejects incomplete signatures and other formats", () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from("89504e470d0a1a", "hex"), Buffer.from("ffd8", "hex"), Buffer.from("GIF89a"), Buffer.from("<svg></svg>"), Buffer.from("text")]) {
      expect(sniffImage(bytes)).toBeNull();
    }
  });
  it("rejects JPEGs with missing scan data or bytes after an early end marker", () => {
    const endMarker = baselineJpeg.subarray(-2);
    const missingScan = Buffer.concat([baselineJpeg.subarray(0, -3), endMarker]);
    const earlyEnd = Buffer.concat([baselineJpeg, Buffer.from([1]), endMarker]);
    expect(sniffImage(missingScan)).toBeNull();
    expect(sniffImage(earlyEnd)).toBeNull();
  });
  it("rejects PNG files without a nonempty IDAT", () => {
    const signature = Buffer.from("89504e470d0a1a0a", "hex");
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "ascii");
    ihdr.writeUInt32BE(1, 8);
    ihdr.writeUInt32BE(1, 12);
    ihdr.set([8, 6, 0, 0, 0], 16);
    const iend = Buffer.alloc(12);
    iend.writeUInt32BE(0, 0);
    iend.write("IEND", 4, "ascii");
    const emptyIdat = Buffer.alloc(12);
    emptyIdat.writeUInt32BE(0, 0);
    emptyIdat.write("IDAT", 4, "ascii");

    expect(sniffImage(Buffer.concat([signature, ihdr, iend]))).toBeNull();
    expect(sniffImage(Buffer.concat([signature, ihdr, emptyIdat, iend]))).toBeNull();
  });
});
