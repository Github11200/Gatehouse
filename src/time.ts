// All response timestamps: UTC ISO 8601 with a Z suffix.
export const iso = (d: Date | string | null | undefined): string | null =>
  d == null ? null : new Date(d).toISOString();
