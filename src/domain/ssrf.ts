import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ApiError } from "../errors.js";

const MAX_URL_LENGTH = 2048;
const DISALLOWED_ADDRESS = "Webhook URL resolves to a disallowed address";

function blockedIPv4(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19));
}

// Special-use /24 blocks that are never valid public destinations.
const SPECIAL_V4_24 = new Set(["192.0.0", "192.0.2", "192.88.99", "198.51.100", "203.0.113"]);

export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split(".").map(Number);
    return blockedIPv4(a, b) || SPECIAL_V4_24.has(ip.split(".").slice(0, 3).join("."));
  }
  if (family !== 6 || ip.includes("%")) return true;

  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const [head, tail] = canonical.split("::");
  const words = head ? head.split(":") : [];
  if (tail !== undefined) {
    const suffix = tail ? tail.split(":") : [];
    words.push(...Array<string>(8 - words.length - suffix.length).fill("0"), ...suffix);
  }
  const [a, b, c, d, e, f, g, h] = words.map((word) => Number.parseInt(word, 16));
  // IPv6 forms that embed an IPv4 address get the full IPv4 check.
  const v4 = (hi: number, lo: number) => isBlockedAddress(`${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`);

  if ((a & 0xffc0) === 0xfe80 || (a & 0xfe00) === 0xfc00 || (a & 0xff00) === 0xff00) {
    return true;
  }
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0 || f === 0xffff)) {
    return v4(g, h);
  }
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) {
    return v4(g, h);
  }
  if (a === 0x2002) return v4(b, c);
  // Allowlist: only global unicast 2000::/3, minus 2001::/23 (IETF protocol
  // assignments: Teredo, benchmarking, ORCHID) and the documentation ranges.
  if ((a & 0xe000) !== 0x2000) return true;
  if (a === 0x2001 && (b < 0x0200 || b === 0x0db8)) return true;
  if (a === 0x3fff && b < 0x1000) return true; // 3fff::/20 documentation (RFC 9637)
  return false;
}

export function parseWebhookUrl(raw: string): URL {
  if (raw.length > MAX_URL_LENGTH) {
    throw new ApiError("validation_error", `Webhook URL must be at most ${MAX_URL_LENGTH} characters`);
  }
  const url = URL.parse(raw);
  if (!url?.hostname || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new ApiError("validation_error", "Webhook URL must be a valid HTTP or HTTPS URL");
  }
  if (url.username || url.password) {
    throw new ApiError("validation_error", "Webhook URL must not contain credentials");
  }
  return url;
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

export function isAllowedHost(hostname: string, allowed: string[]): boolean {
  const host = stripBrackets(hostname).toLowerCase();
  return allowed.some((entry) => stripBrackets(entry) === host);
}

export async function resolveSafe(hostname: string, allowed: string[]): Promise<{ address: string; family: 4 | 6 }> {
  const host = stripBrackets(hostname);
  const family = isIP(host);
  const exempt = isAllowedHost(host, allowed);
  let answers: { address: string; family: number }[];
  try {
    answers = family ? [{ address: host, family }] : await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ApiError("validation_error", DISALLOWED_ADDRESS);
  }
  const first = answers[0];
  if (!first || (first.family !== 4 && first.family !== 6)
    || (!exempt && answers.some(({ address }) => isBlockedAddress(address)))) {
    throw new ApiError("validation_error", DISALLOWED_ADDRESS);
  }
  return { address: first.address, family: first.family };
}
