const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniffImage(buf: Buffer): "image/png" | "image/jpeg" | null {
  if (buf.length >= PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    let offset = PNG_SIGNATURE.length;
    let hasIhdr = false;
    while (offset + 12 <= buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.toString("ascii", offset + 4, offset + 8);
      if (length > buf.length - offset - 12) return null;
      const end = offset + 12 + length;

      if (!hasIhdr) {
        if (length !== 13 || type !== "IHDR" || buf.readUInt32BE(offset + 8) === 0 || buf.readUInt32BE(offset + 12) === 0) return null;
        hasIhdr = true;
      } else if (type === "IHDR") {
        return null;
      }

      if (type === "IEND") return length === 0 && end === buf.length ? "image/png" : null;
      offset = end;
    }
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let end = buf.length;
    while (end > 0 && buf[end - 1] === 0) end--;
    if (end >= 4 && buf[end - 2] === 0xff && buf[end - 1] === 0xd9) return "image/jpeg";
  }
  return null;
}
