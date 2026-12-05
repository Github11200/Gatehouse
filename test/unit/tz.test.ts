import { describe, expect, it } from "vitest";
import { isValidZone, localToUtc } from "../../src/domain/tz.js";

describe("isValidZone", () => {
  it.each(["America/Toronto", "Europe/London", "Etc/GMT+5", "UTC"])("accepts %s", (zone) => {
    expect(isValidZone(zone)).toBe(true);
  });

  it.each(["", "Mars/Base", "+05:00", "-04:00"])("rejects %j", (zone) => {
    expect(isValidZone(zone)).toBe(false);
  });
});

describe("localToUtc", () => {
  it("converts an ordinary Toronto wall-clock time to UTC", () => {
    expect(localToUtc("2027-01-15T10:00", "America/Toronto")).toEqual(
      new Date("2027-01-15T15:00:00.000Z"),
    );
  });

  it("preserves seconds", () => {
    expect(localToUtc("2027-07-15T10:00:42", "America/Toronto")).toEqual(
      new Date("2027-07-15T14:00:42.000Z"),
    );
  });

  it("rejects a time skipped by the spring DST transition", () => {
    expect(() => localToUtc("2027-03-14T02:30", "America/Toronto")).toThrow(
      expect.objectContaining({ code: "invalid_local_time" }),
    );
  });

  it.each([
    ["America/Toronto", "2027-11-07T01:30", "2027-11-07T05:30:00.000Z"],
    ["Europe/London", "2027-10-31T01:30", "2027-10-31T00:30:00.000Z"],
  ])("chooses the earlier instant during the fall overlap in %s", (zone, local, utc) => {
    expect(localToUtc(local, zone)).toEqual(new Date(utc));
  });

  it.each(["Mars/Base", "+05:00"])("rejects invalid zone %s", (zone) => {
    expect(() => localToUtc("2027-01-15T10:00", zone)).toThrow(
      expect.objectContaining({ code: "validation_error" }),
    );
  });

  it.each([
    "2027-01-15 10:00",
    "2027-01-15T10:00Z",
    "2027-01-15T10:00+05:00",
    "2027-01-15T10:00:00.000",
    "2027-01-15T24:00",
    "2027-02-30T10:00",
  ])("rejects invalid wall-clock input %s", (local) => {
    expect(() => localToUtc(local, "America/Toronto")).toThrow(
      expect.objectContaining({ code: "validation_error" }),
    );
  });
});
