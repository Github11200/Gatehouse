import { DateTime, IANAZone } from "luxon";
import { ApiError } from "../errors.js";

export function isValidZone(zone: string): boolean {
  return /^[A-Za-z]/.test(zone) && IANAZone.isValidZone(zone);
}

export function localToUtc(local: string, zone: string): Date {
  if (!isValidZone(zone)) {
    throw new ApiError("validation_error", "Expected an IANA time zone");
  }
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}(?::\d{2})?$/.test(local)) {
    throw new ApiError("validation_error", "Expected YYYY-MM-DDTHH:mm or YYYY-MM-DDTHH:mm:ss");
  }

  const time = DateTime.fromISO(local, { zone });
  if (!time.isValid) {
    throw new ApiError("validation_error", "Invalid local date or time");
  }

  const wallTime = local.length === 16 ? `${local}:00` : local;
  if (time.toISO({ includeOffset: false, suppressMilliseconds: true }) !== wallTime) {
    throw new ApiError("invalid_local_time", "Local time does not exist in this time zone");
  }

  return new Date(Math.min(...time.getPossibleOffsets().map((candidate) => candidate.toMillis())));
}
