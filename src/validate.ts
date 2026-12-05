import { z } from "zod";
import { LIMITS } from "./config.js";
import { invalid } from "./errors.js";

export const MALFORMED_JSON = Symbol("malformed-json");

// Parse untrusted input at the boundary. The first issue becomes a 400.
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  if (input === MALFORMED_JSON) throw invalid("Malformed JSON body");
  // Unknown top-level fields are rejected (spec: unexpected fields -> 4xx; also blocks mass assignment).
  const strict = (schema instanceof z.ZodObject ? schema.strict() : schema) as T;
  const r = strict.safeParse(input === undefined ? {} : input);
  if (!r.success) {
    const issue = r.error.issues[0];
    const path = issue?.path.join(".") || "body";
    throw invalid(`${path}: ${issue?.message ?? "invalid"}`);
  }
  return r.data;
}

const EmptyBody = z.strictObject({});
export const requireEmptyBody = (body: unknown): void => { parse(EmptyBody, body); };

export const str = (max: number = LIMITS.stringMax) => z.string().max(max);
export const nonEmpty = (max: number = LIMITS.stringMax) => z.string().trim().min(1).max(max);
export const int = (min: number, max: number) => z.number().int().min(min).max(max);
export const email = () => z.string().trim().max(320).email();
// UTC timestamp with an explicit zone (Z or offset).
export const utcTimestamp = () =>
  z.string().max(64).refine((s) => /(Z|[+-]\d{2}:\d{2})$/i.test(s) && !Number.isNaN(Date.parse(s)), "must be an ISO 8601 timestamp with zone");

// Query strings also carry pagination params, so unknown keys are allowed here.
export function parseQuery<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) throw invalid(`query: ${r.error.issues[0]?.message ?? "invalid"}`);
  return r.data;
}
