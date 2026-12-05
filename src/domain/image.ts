const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniffImage(buf: Buffer): "image/png" | "image/jpeg" | null {
  if (buf.length >= PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    let offset = PNG_SIGNATURE.length;
    let hasIhdr = false;
    let hasIdat = false;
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

      if (type === "IDAT" && length > 0) hasIdat = true;
      if (type === "IEND") return hasIhdr && hasIdat && length === 0 && end === buf.length ? "image/png" : null;
      offset = end;
    }
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let end = buf.length;
    while (end > 0 && buf[end - 1] === 0) end--;
    if (end < 4 || buf[end - 2] !== 0xff || buf[end - 1] !== 0xd9) return null;

    let offset = 2;
    let frameComponents = 0;
    let inScan = false;
    let hasScanData = false;
    while (offset < end) {
      if (buf[offset] !== 0xff) {
        if (!inScan) return null;
        hasScanData = true;
        offset++;
        continue;
      }

      while (offset < end && buf[offset] === 0xff) offset++;
      if (offset >= end) return null;
      const marker = buf[offset++];
      if (marker === 0x00) {
        if (!inScan) return null;
        hasScanData = true;
        continue;
      }
      if (marker >= 0xd0 && marker <= 0xd7) {
        if (!inScan) return null;
        continue;
      }
      if (marker === 0xd9) return offset === end && hasScanData ? "image/jpeg" : null;
      inScan = false;
      if (marker === 0xd8) return null;
      if (marker === 0x01) continue;
      if (offset + 2 > end) return null;

      const segmentLength = buf.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > end) return null;

      if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (segmentLength < 8) return null;
        const precision = buf[offset + 2];
        const components = buf[offset + 7];
        if (precision < 2 || precision > 16 ||
            buf.readUInt16BE(offset + 3) === 0 || buf.readUInt16BE(offset + 5) === 0 ||
            components === 0 ||
            segmentLength !== 8 + 3 * components) return null;
        frameComponents = components;
      }
      if (marker === 0xda) {
        if (segmentLength < 6) return null;
        const components = buf[offset + 2];
        if (components === 0 || components > frameComponents || segmentLength !== 6 + 2 * components) return null;
        inScan = true;
      }
      offset += segmentLength;
    }
  }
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
