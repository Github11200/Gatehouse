import { lookup } from "node:dns/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isAllowedHost, isBlockedAddress, parseWebhookUrl, resolveSafe } from "../../src/domain/ssrf.js";
import { ApiError } from "../../src/errors.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
const lookupMock = vi.mocked(lookup);

const disallowed = {
  code: "validation_error",
  message: "Webhook URL resolves to a disallowed address",
};

beforeEach(() => {
  lookupMock.mockReset();
});

describe("isBlockedAddress", () => {
  it.each([
    "127.255.255.254", "::1", "0.0.0.0", "0.255.255.255", "::",
    "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.255.255",
    "100.64.0.0", "100.127.255.255", "169.254.169.254", "fe80::1", "febf::1",
    "fc00::1", "fd00:ec2::254", "224.0.0.1", "239.255.255.255", "ff02::1",
    "240.0.0.1", "255.255.255.255", "198.18.0.0", "198.19.255.255",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "::7f00:1",
    "64:ff9b::a9fe:a9fe", "2002:7f00:1::", "2002:a9fe:a9fe::1234",
    "0:0:0:0:0:FFFF:7F00:0001", "fe80::1%eth0", "localhost", "not an IP", "",
  ])("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each([
    "8.8.8.8", "172.15.255.255", "172.32.0.0", "100.63.255.255", "100.128.0.0",
    "198.17.255.255", "198.20.0.0", "2001:4860::8888", "::ffff:8.8.8.8",
    "::8.8.8.8", "64:ff9b::808:808", "2002:808:808::",
  ])("allows %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));

  it.each(["2130706433", "0177.0.0.1", "0x7f000001"])("blocks normalized IPv4 literal %s", (host) => {
    expect(isBlockedAddress(new URL(`http://${host}/`).hostname)).toBe(true);
  });
});

describe("parseWebhookUrl", () => {
  it.each(["http://example.com/hook", "https://example.com/hook"])("accepts %s", (raw) => {
    expect(parseWebhookUrl(raw).href).toBe(raw);
  });

  it.each(["ftp://example.com/", "https://", "/hook", "http://user@example.com/", "https://:pass@example.com/"])(
    "rejects %s", (raw) => {
      expect(() => parseWebhookUrl(raw)).toThrow(expect.objectContaining({ code: "validation_error" }));
    },
  );

  it("accepts 2048 characters but rejects 2049", () => {
    const raw = "https://example.com/".padEnd(2048, "a");
    expect(parseWebhookUrl(raw).href).toBe(raw);
    expect(() => parseWebhookUrl(`${raw}a`)).toThrow(ApiError);
  });
});

describe("isAllowedHost", () => {
  it("matches exactly, ignoring case and IPv6 brackets", () => {
    expect(isAllowedHost("Receiver.Example", ["receiver.example"])).toBe(true);
    expect(isAllowedHost("[::1]", ["::1"])).toBe(true);
    expect(isAllowedHost("receiver.example.evil", ["receiver.example"])).toBe(false);
    expect(isAllowedHost("sub.receiver.example", ["receiver.example"])).toBe(false);
  });
});

describe("resolveSafe", () => {
  it("checks IP literals without DNS", async () => {
    await expect(resolveSafe("[::1]", [])).rejects.toMatchObject(disallowed);
    await expect(resolveSafe("[::1]", ["::1"])).resolves.toEqual({ address: "::1", family: 6 });
    await expect(resolveSafe("8.8.8.8", [])).resolves.toEqual({ address: "8.8.8.8", family: 4 });
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it("blocks localhost", async () => {
    lookupMock.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    await expect(resolveSafe("localhost", [])).rejects.toMatchObject(disallowed);
  });

  it("rejects a blocked answer even when the first answer is public", async () => {
    lookupMock.mockResolvedValue([{ address: "8.8.8.8", family: 4 }, { address: "::1", family: 6 }]);
    await expect(resolveSafe("receiver.example", [])).rejects.toMatchObject(disallowed);
  });

  it("resolves allowlisted hosts without blocking private answers", async () => {
    const answer = { address: "127.0.0.1", family: 4 };
    lookupMock.mockResolvedValue([answer]);
    await expect(resolveSafe("Receiver.Example", ["receiver.example"])).resolves.toEqual(answer);
    expect(lookupMock).toHaveBeenCalledWith("Receiver.Example", { all: true, verbatim: true });
  });

  it("returns the first answer when all are public", async () => {
    const first = { address: "2001:4860::8888", family: 6 };
    lookupMock.mockResolvedValue([first, { address: "8.8.8.8", family: 4 }]);
    await expect(resolveSafe("receiver.example", [])).resolves.toEqual(first);
  });

  it("fails closed on empty answers even for allowlisted hosts", async () => {
    lookupMock.mockResolvedValue([]);
    await expect(resolveSafe("receiver.example", ["receiver.example"])).rejects.toMatchObject(disallowed);
  });

  it("fails closed on lookup errors", async () => {
    lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(resolveSafe("receiver.example", [])).rejects.toMatchObject(disallowed);
  });
});

describe("special-use ranges from security review", () => {
  it.each(["192.0.0.1", "192.0.2.10", "198.51.100.7", "203.0.113.9", "192.88.99.1", "2001:db8::1", "2001::1", "100::1"])("blocks %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });
  it("still allows public addresses", () => {
    expect(isBlockedAddress("8.8.8.8")).toBe(false);
    expect(isBlockedAddress("2606:4700:4700::1111")).toBe(false);
  });
});

describe("IPv6 allowlist from final security review", () => {
  it.each(["2001:2::1", "2001:10::1", "2001:20::1", "2001:1ff::1", "3fff::1", "4000::1", "::2"])("blocks non-global %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });
  it.each(["2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450::1"])("allows global unicast %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe("IPv4 special ranges embedded in IPv6", () => {
  it.each(["::ffff:192.0.0.1", "::ffff:203.0.113.5", "64:ff9b::198.51.100.1", "2002:c000:0201::1", "::ffff:c000:1"])("blocks %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });
  it("allows a mapped public address", () => {
    expect(isBlockedAddress("::ffff:8.8.8.8")).toBe(false);
  });
});
