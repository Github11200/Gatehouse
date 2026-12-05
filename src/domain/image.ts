const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Classifies by magic bytes only: covers are stored and served, never decoded.
export function sniffImage(buf: Buffer): "image/png" | "image/jpeg" | null {
  if (buf.length >= PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  return null;
}

// Reads pixel dimensions from the file header only (no full decode).
// Returns null when the header cannot be read; callers treat a known
// dimension over the ceiling as invalid.
export function imageDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length >= PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    // IHDR is the first chunk: 8-byte signature, 4-byte length, 4-byte "IHDR",
    // then width and height as big-endian uint32.
    if (buf.length < 24) return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) return null;
      const marker = buf[offset + 1]!;
      // Standalone markers without a length payload.
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        offset += 2;
        continue;
      }
      const segLength = buf.readUInt16BE(offset + 2);
      // SOF markers carry the frame dimensions; skip DHT/JPG/DAC (0xc4/0xc8/0xcc).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        return { width, height };
      }
      offset += 2 + segLength;
    }
    return null;
  }
  return null;
}
