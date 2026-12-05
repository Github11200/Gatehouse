import { createHash, randomBytes } from "node:crypto";

// 128 random bits, URL-safe. Prefix only aids debugging; IDs stay opaque.
export const newId = (prefix: string) => `${prefix}_${randomBytes(16).toString("base64url")}`;

// Ticket codes and webhook secrets: 160 / 256 random bits.
export const newTicketCode = () => randomBytes(20).toString("base64url");
export const newSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;
export const newToken = () => randomBytes(32).toString("base64url");

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
