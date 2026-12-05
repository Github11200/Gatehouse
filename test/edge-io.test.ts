import { once } from "node:events";
import { lookup } from "node:dns/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parseCsv } from "../src/domain/csv.js";
import { buyTickets, createEvent, createOrg, order, pay, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";
import { baselineJpeg } from "./image-fixtures.js";

// DNS passes through to the real resolver except for names in fakeDns, so the
// allow-list and delivery-time DNS re-check can be tested without a network.
vi.mock("node:dns/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns/promises")>();
  return { ...real, lookup: vi.fn(real.lookup) };
});
const lookupMock = vi.mocked(lookup);
const fakeDns = new Map<string, string>();
const realLookup = lookupMock.getMockImplementation()!;
beforeEach(() => {
  lookupMock.mockImplementation(((host: string, opts: unknown) => {
    const answer = fakeDns.get(host.toLowerCase());
    if (answer !== undefined) return Promise.resolve([{ address: answer, family: answer.includes(":") ? 6 : 4 }]);
    return (realLookup as any)(host, opts);
  }) as any);
});

let t: TestApp;
let bare: TestApp;
let fx: Awaited<ReturnType<typeof setupEvent>>;
const header = "email,name,ticket_type\r\n";

beforeAll(async () => {
  fakeDns.set("receiver.gh-test", "127.0.0.1");
  fakeDns.set("sub.receiver.gh-test", "127.0.0.1");
  t = await startTestApp({ WEBHOOK_ALLOWED_HOSTS: " 127.0.0.1 , Receiver.GH-Test", WEBHOOK_RETRY_BASE_SECONDS: "0.2" });
  bare = await startTestApp();
  fx = await setupEvent(t, [{ name: "GA" }]);
});
afterAll(async () => { await t?.close(); await bare?.close(); });

async function multipart(path: string, method: string, bytes: string | Uint8Array<ArrayBuffer>, opts: { filename?: string; type?: string; field?: string; token?: string } = {}) {
  const form = new FormData();
  form.set(opts.field ?? "file", new Blob([bytes], { type: opts.type ?? "text/csv" }), opts.filename ?? "attendees.csv");
  const res = await fetch(t.url + path, { method, body: form, headers: { authorization: `Bearer ${opts.token ?? fx.owner.token}` } });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body };
}

async function freshEvent(types: Parameters<typeof createEvent>[3] = [{ name: "GA" }], publish = true) {
  const { eventId, ticketTypes } = await createEvent(t, fx.owner.token, fx.orgId, types, publish);
  return { eventId, ticketTypes, base: `/api/orgs/${fx.orgId}/events/${eventId}` };
}

const importCsv = (base: string, csv: string | Uint8Array<ArrayBuffer>, opts?: Parameters<typeof multipart>[3]) => multipart(`${base}/attendees/import`, "POST", csv, opts);
const attendeeCount = async (base: string) => (await t.api("GET", `${base}/attendees?limit=100`, { token: fx.owner.token })).body.items.length;

describe("CSV import", () => {
  it("accepts exactly 1,000 data rows (with a trailing CRLF)", async () => {
    const { base } = await freshEvent([{ name: "GA", quantity: 1000, max_per_order: 10 }]);
    const rows = Array.from({ length: 1000 }, (_, i) => `p${i}@example.com,P${i},GA`).join("\r\n");
    const r = await importCsv(base, header + rows + "\r\n");
    expect(r).toMatchObject({ status: 200, body: { imported: 1000, errors: [] } });
  });

  it("rejects 1,001 valid data rows with 413 and creates nothing", async () => {
    const { base } = await freshEvent([{ name: "GA", quantity: 2000 }]);
    const rows = Array.from({ length: 1001 }, (_, i) => `p${i}@example.com,P${i},GA`).join("\r\n");
    expect(await importCsv(base, header + rows)).toMatchObject({ status: 413, body: { error: { code: "payload_too_large" } } });
    expect(await attendeeCount(base)).toBe(0);
  });

  it("accepts a header-only file as an empty import", async () => {
    const { base } = await freshEvent();
    expect(await importCsv(base, header)).toMatchObject({ status: 200, body: { imported: 0, errors: [] } });
  });

  it("rejects a file without a header row with 400 and creates nothing", async () => {
    const { base } = await freshEvent();
    expect(await importCsv(base, "a@example.com,A,GA\r\nb@example.com,B,GA")).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    expect(await attendeeCount(base)).toBe(0);
  });

  it("rejects an empty file with 400", async () => {
    const { base } = await freshEvent();
    expect(await importCsv(base, "")).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  });

  it("rejects a header with an extra column with 400", async () => {
    const { base } = await freshEvent();
    expect(await importCsv(base, "email,name,ticket_type,notes\r\na@example.com,A,GA,x")).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  });

  it("reports data rows with extra or missing columns and still imports the valid ones", async () => {
    const { base } = await freshEvent();
    const r = await importCsv(base, header + "a@example.com,A,GA,extra\r\nb@example.com,B\r\nc@example.com,C,GA");
    expect(r).toMatchObject({ status: 200, body: { imported: 1, errors: [{ row: 1, reason: expect.any(String) }, { row: 2, reason: expect.any(String) }] } });
  });

  it("tolerates a blank line between rows without failing the import", async () => {
    const { base } = await freshEvent();
    const r = await importCsv(base, header + "a@example.com,A,GA\r\n\r\nb@example.com,B,GA\r\n");
    expect(r.status).toBe(200);
    expect(r.body.imported).toBe(2);
    expect(await attendeeCount(base)).toBe(2);
  });

  it("accepts LF-only line endings with a BOM", async () => {
    const { base } = await freshEvent();
    const r = await importCsv(base, "﻿email,name,ticket_type\na@example.com,A,GA\nbad-email,B,GA\nc@example.com,C,GA\n");
    expect(r).toMatchObject({ status: 200, body: { imported: 2, errors: [{ row: 2, reason: expect.any(String) }] } });
  });

  it("does not count invalid rows against remaining inventory", async () => {
    const { base } = await freshEvent([{ name: "GA", quantity: 1 }]);
    const r = await importCsv(base, header + "nope,X,GA\r\na@example.com,A,GA\r\nb@example.com,B,Missing\r\nc@example.com,,GA");
    expect(r).toMatchObject({ status: 200, body: { imported: 1, errors: [{ row: 1 }, { row: 3 }, { row: 4 }] } });
  });

  it("imports exactly the remaining inventory and rejects one more with 409 sold_out", async () => {
    const { base, eventId, ticketTypes } = await freshEvent([{ name: "GA", quantity: 3 }]);
    const buyer = await register(t);
    await buyTickets(t, buyer.token, eventId, ticketTypes[0].id, 1);
    expect(await importCsv(base, header + "a@example.com,A,GA\r\nb@example.com,B,GA\r\nc@example.com,C,GA"))
      .toMatchObject({ status: 409, body: { error: { code: "sold_out" } } });
    expect(await attendeeCount(base)).toBe(1);
    expect(await importCsv(base, header + "a@example.com,A,GA\r\nb@example.com,B,GA")).toMatchObject({ status: 200, body: { imported: 2 } });
    expect(await attendeeCount(base)).toBe(3);
  });

  it("issues complimentary tickets with price 0, no order and no ledger entry", async () => {
    const { base } = await freshEvent([{ name: "GA", price_cents: 5000 }]);
    const before = await t.api("GET", `/api/orgs/${fx.orgId}/ledger`, { token: fx.owner.token });
    expect((await importCsv(base, header + "comp@example.com,Comp,GA")).body.imported).toBe(1);
    const list = await t.api("GET", `${base}/attendees`, { token: fx.owner.token });
    expect(list.body.items).toMatchObject([{ holder_email: "comp@example.com", price_cents: 0, order_id: null, status: "valid" }]);
    const after = await t.api("GET", `/api/orgs/${fx.orgId}/ledger`, { token: fx.owner.token });
    expect(after.body.summary).toEqual(before.body.summary);
  });

  it("rejects a JSON (non-multipart) body with 400", async () => {
    const { base } = await freshEvent();
    expect(await t.api("POST", `${base}/attendees/import`, { token: fx.owner.token, body: { file: header + "a@example.com,A,GA" } }))
      .toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  });

  it("rejects a raw text/csv body with 400", async () => {
    const { base } = await freshEvent();
    const r = await t.api("POST", `${base}/attendees/import`, { token: fx.owner.token, body: header + "a@example.com,A,GA", headers: { "content-type": "text/csv" } });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } });
    expect(await attendeeCount(base)).toBe(0);
  });

  it("rejects multipart without a field named file with 400", async () => {
    const { base } = await freshEvent();
    expect(await importCsv(base, header + "a@example.com,A,GA", { field: "csv" })).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    expect(await attendeeCount(base)).toBe(0);
  });
});

describe("CSV export", () => {
  const dangerous = [
    "=1+1", "+SUM(A1)", "-2+3", "@cmd", "\t=1", "\r=1", "＝1+1", "＋1", "－1", "＠x",
    " =1", "　=1", "\v=1", "\f=1", " =1", "  +1",
    "=HYPERLINK(\"http://evil.example/?a,b\",\"Click\")",
  ];

  it("escapes every formula prefix in imported names and keeps the rest of the value", async () => {
    const { base } = await freshEvent([{ name: "GA", quantity: 100 }]);
    const quote = (v: string) => /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
    const csv = header + dangerous.map((name, i) => `f${i}@example.com,${quote(name)},GA`).join("\r\n");
    expect(await importCsv(base, csv)).toMatchObject({ status: 200, body: { imported: dangerous.length, errors: [] } });
    const res = await t.api("GET", `${base}/attendees.csv`, { token: fx.owner.token });
    expect(res.status).toBe(200);
    const rows = parseCsv(res.body);
    const nameCol = rows[0]!.indexOf("name");
    const emailCol = rows[0]!.indexOf("email");
    for (const [i, name] of dangerous.entries()) {
      const row = rows.find((r) => r[emailCol] === `f${i}@example.com`);
      expect(row?.[nameCol], JSON.stringify(name)).toBe("'" + name);
    }
  });

  it("escapes a formula in a registered buyer's name on purchased tickets", async () => {
    const { base, eventId, ticketTypes } = await freshEvent();
    const evil = await register(t, "=IMPORTXML(\"http://evil.example\",\"//a\")");
    await buyTickets(t, evil.token, eventId, ticketTypes[0].id, 1);
    const rows = parseCsv((await t.api("GET", `${base}/attendees.csv`, { token: fx.owner.token })).body);
    const nameCol = rows[0]!.indexOf("name");
    expect(rows).toHaveLength(2);
    expect(rows[1]![nameCol]!.startsWith("'=")).toBe(true);
  });

  it("round-trips quotes, commas, newlines and non-ASCII names without escaping them", async () => {
    const { base } = await freshEvent();
    const names = ['Ada "The Countess" Lovelace, Jr.', "Line one\nLine two", "Zoë 李 🎟️", "O'Brien"];
    const csv = header + names.map((n, i) => `r${i}@example.com,"${n.replaceAll('"', '""')}",GA`).join("\r\n");
    expect((await importCsv(base, csv)).body).toMatchObject({ imported: names.length, errors: [] });
    const rows = parseCsv((await t.api("GET", `${base}/attendees.csv`, { token: fx.owner.token })).body);
    const nameCol = rows[0]!.indexOf("name");
    expect(rows.slice(1).map((r) => r[nameCol])).toEqual(names);
  });

  it("exports only the header for an event with no tickets", async () => {
    const { base } = await freshEvent();
    const res = await t.api("GET", `${base}/attendees.csv`, { token: fx.owner.token });
    expect(res.status).toBe(200);
    const rows = parseCsv(res.body);
    expect(rows).toHaveLength(1);
    for (const col of ["ticket_id", "email", "name", "ticket_type", "status", "checked_in_at"]) expect(rows[0]).toContain(col);
  });
});

describe("cover images", () => {
  const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR9sAAAAASUVORK5CYII=", "base64"));
  const jpeg = Uint8Array.from(baselineJpeg);
  const gif = Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==", "base64"));
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>');
  const html = new TextEncoder().encode("<!doctype html><script>alert(document.cookie)</script>");
  const putCover = (base: string, bytes: Uint8Array<ArrayBuffer>, filename: string, type: string) =>
    multipart(`${base}/cover`, "PUT", bytes, { filename, type });

  it("reports cover_url null for an event without a cover, publicly and to the org", async () => {
    const { eventId, base } = await freshEvent();
    expect(await t.api("GET", `/api/events/${eventId}`)).toMatchObject({ status: 200, body: { event: { cover_url: null } } });
    expect(await t.api("GET", base, { token: fx.owner.token })).toMatchObject({ status: 200, body: { event: { cover_url: null } } });
    expect((await fetch(`${t.url}/api/events/${eventId}/cover`)).status).toBe(404);
  });

  it("accepts a PNG named .gif with Content-Type image/gif and serves it as image/png", async () => {
    const { eventId, base } = await freshEvent();
    expect(await putCover(base, png, "cover.gif", "image/gif")).toEqual({ status: 200, body: { cover_url: `/api/events/${eventId}/cover` } });
    const res = await fetch(`${t.url}/api/events/${eventId}/cover`);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
  });

  it("accepts a JPEG named .png with Content-Type text/plain and serves it as image/jpeg", async () => {
    const { eventId, base } = await freshEvent();
    expect((await putCover(base, jpeg, "cover.png", "text/plain")).status).toBe(200);
    const res = await fetch(`${t.url}/api/events/${eventId}/cover`);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(jpeg);
  });

  for (const [label, bytes] of [["GIF", gif], ["SVG", svg], ["HTML", html]] as const) {
    it(`rejects ${label} bytes named .png with image/png as 400 unsupported_media_type`, async () => {
      const { eventId, base } = await freshEvent();
      expect(await putCover(base, bytes, "cover.png", "image/png")).toMatchObject({ status: 400, body: { error: { code: "unsupported_media_type" } } });
      expect((await t.api("GET", `/api/events/${eventId}`)).body.event.cover_url).toBeNull();
    });
  }

  it("rejects non-image bytes named .png and keeps serving the previous cover", async () => {
    const { eventId, base } = await freshEvent();
    expect((await putCover(base, jpeg, "a.jpg", "image/jpeg")).status).toBe(200);
    expect(await putCover(base, new TextEncoder().encode("GIF89a not a png"), "b.png", "image/png")).toMatchObject({ status: 400, body: { error: { code: "unsupported_media_type" } } });
    const res = await fetch(`${t.url}/api/events/${eventId}/cover`);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(jpeg);
  });

  it("rejects an empty file with 400", async () => {
    const { base } = await freshEvent();
    const r = await putCover(base, new Uint8Array(0), "empty.png", "image/png");
    expect(r.status).toBe(400);
    expect(["unsupported_media_type", "validation_error"]).toContain(r.body.error.code);
  });

  it("rejects a JSON (non-multipart) body with 400", async () => {
    const { base } = await freshEvent();
    expect(await t.api("PUT", `${base}/cover`, { token: fx.owner.token, body: { file: "iVBORw0KGgo=" } }))
      .toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  });

  it("serves a JPEG then a PNG after replacement with matching Content-Type and bytes", async () => {
    const { eventId, base } = await freshEvent();
    for (const [bytes, mime] of [[jpeg, "image/jpeg"], [png, "image/png"]] as const) {
      expect((await putCover(base, bytes, "x.bin", "application/octet-stream")).status).toBe(200);
      const res = await fetch(`${t.url}/api/events/${eventId}/cover`);
      expect(res.headers.get("content-type")).toBe(mime);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    }
  });

  it("keeps a draft event's cover private even with an org token", async () => {
    const { eventId, base } = await freshEvent([{ name: "GA" }], false);
    expect((await putCover(base, png, "c.png", "image/png")).status).toBe(200);
    const res = await fetch(`${t.url}/api/events/${eventId}/cover`, { headers: { authorization: `Bearer ${fx.owner.token}` } });
    expect(res.status).toBe(404);
  });
});

describe("webhook URL rules at registration", () => {
  let owner: Awaited<ReturnType<typeof register>>;
  let hooks: string;
  beforeAll(async () => {
    owner = await register(bare);
    hooks = `/api/orgs/${await createOrg(bare, owner.token)}/webhooks`;
  });

  const blocked = [
    "http://127.0.0.1/hook", "https://127.0.0.1:8443/hook", "http://localhost/hook", "http://LOCALHOST:3000/", "http://localhost./",
    "http://0.0.0.0/", "http://10.0.0.1/", "http://10.255.255.255/", "http://172.16.0.1/", "http://172.31.255.255/", "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/", "http://metadata.google.internal/computeMetadata/v1/",
    "http://[::1]/", "http://[fd00::1]/", "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:169.254.169.254]/", "http://[::]/",
    "http://2130706433/", "http://0177.0.0.1/", "http://0x7f.0.0.1/", "http://0x7f000001/", "http://127.1/", "http://017700000001/",
    "ftp://example.com/", "file:///etc/passwd", "gopher://example.com/", "javascript:alert(1)", "data:text/plain,hi",
    "http://user:pass@example.com/", "not a url", "",
  ];
  for (const url of blocked) {
    it(`rejects ${JSON.stringify(url)} with 400`, async () => {
      const r = await bare.api("POST", hooks, { token: owner.token, body: { url, events: ["order.paid"] } });
      expect(r).toMatchObject({ status: 400, body: { error: { code: "validation_error", message: expect.any(String) } } });
    });
  }

  it("rejects a hostname that resolves to a private address", async () => {
    fakeDns.set("internal.gh-test", "10.1.2.3");
    expect(await bare.api("POST", hooks, { token: owner.token, body: { url: "http://internal.gh-test/", events: ["order.paid"] } }))
      .toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  });

  it("creates nothing when registration is rejected", async () => {
    expect((await bare.api("GET", hooks, { token: owner.token })).body.items).toEqual([]);
  });
});

describe("WEBHOOK_ALLOWED_HOSTS", () => {
  const create = (url: string) => t.api("POST", `/api/orgs/${fx.orgId}/webhooks`, { token: fx.owner.token, body: { url, events: ["order.paid"] } });
  const cleanup = async (r: { status: number; body: any }) => {
    if (r.status === 201) await t.api("DELETE", `/api/orgs/${fx.orgId}/webhooks/${r.body.webhook.id}`, { token: fx.owner.token });
  };

  it("exempts a listed hostname regardless of case in config and URL", async () => {
    for (const url of ["http://receiver.gh-test/hook", "http://RECEIVER.GH-TEST:9000/hook"]) {
      const r = await create(url);
      await cleanup(r);
      expect(r.status, url).toBe(201);
    }
  });

  it("does not exempt subdomains, suffixes or other private hosts", async () => {
    fakeDns.set("receiver.gh-test.evil", "127.0.0.1");
    for (const url of ["http://sub.receiver.gh-test/", "http://receiver.gh-test.evil/", "http://10.0.0.1/", "http://[::1]/"]) {
      const r = await create(url);
      await cleanup(r);
      expect(r, url).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
    }
  });
});

describe("webhook delivery", () => {
  type Req = { body: Buffer; path?: string; headers: IncomingHttpHeaders };
  async function receiver(statuses: number[] = []) {
    const requests: Req[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ body: Buffer.concat(chunks), path: req.url, headers: req.headers });
      res.writeHead(statuses[requests.length - 1] ?? 204, { Location: "/redirected" }).end();
    });
    server.listen(0, "127.0.0.1");
    onTestFinished(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
    await once(server, "listening");
    return { port: (server.address() as { port: number }).port, requests };
  }
  async function hook(url: string, events = ["order.paid"]) {
    const r = await t.api("POST", `/api/orgs/${fx.orgId}/webhooks`, { token: fx.owner.token, body: { url, events } });
    expect(r.status).toBe(201);
    const path = `/api/orgs/${fx.orgId}/webhooks/${r.body.webhook.id}`;
    onTestFinished(async () => { await t.api("DELETE", path, { token: fx.owner.token }); });
    return { path, id: r.body.webhook.id as string };
  }
  const deliveries = async (path: string) => (await t.api("GET", `${path}/deliveries?limit=100`, { token: fx.owner.token })).body.items as any[];

  it("treats 301, 307 and 308 as failures and never follows the Location", async () => {
    const target = await receiver([301, 307, 308, 204]);
    const h = await hook(`http://127.0.0.1:${target.port}/in`);
    const { eventId, ticketTypes } = await freshEvent([{ name: "Free", price_cents: 0 }]);
    const buyer = await register(t);
    await buyTickets(t, buyer.token, eventId, ticketTypes[0].id);
    await expect.poll(async () => (await deliveries(h.path)).map((d) => d.status_code), { timeout: 6000 }).toEqual([301, 307, 308, 204]);
    expect(target.requests.map((r) => r.path)).toEqual(["/in", "/in", "/in", "/in"]);
    expect(new Set(target.requests.map((r) => JSON.parse(r.body.toString()).id)).size).toBe(1);
  });

  it("delivers exactly one logical event per subscribed webhook under 20 concurrent free orders", async () => {
    const a = await receiver();
    const b = await receiver();
    const other = await receiver();
    const ha = await hook(`http://127.0.0.1:${a.port}/a`);
    const hb = await hook(`http://127.0.0.1:${b.port}/b`);
    await hook(`http://127.0.0.1:${other.port}/other`, ["event.cancelled"]);
    const { eventId, ticketTypes } = await freshEvent([{ name: "Free", price_cents: 0, quantity: 50 }]);
    const buyers = await Promise.all(Array.from({ length: 20 }, () => register(t)));
    const results = await Promise.all(buyers.map((u) => order(t, u.token, eventId, [{ ticket_type_id: ticketTypes[0].id, quantity: 1 }])));
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
    const orderIds = new Set(results.map((r) => r.body.order.id));
    for (const target of [a, b]) {
      await expect.poll(() => target.requests.length, { timeout: 8000 }).toBe(20);
    }
    await wait(1000);
    for (const [target, h] of [[a, ha], [b, hb]] as const) {
      expect(target.requests).toHaveLength(20);
      const payloads = target.requests.map((r) => JSON.parse(r.body.toString()));
      expect(new Set(payloads.map((p) => p.id)).size).toBe(20);
      expect(payloads.every((p) => p.type === "order.paid")).toBe(true);
      expect(new Set(payloads.map((p) => p.data.order.id))).toEqual(orderIds);
      expect((await deliveries(h.path)).map((d) => d.attempt)).toEqual(Array(20).fill(1));
    }
    expect(other.requests).toHaveLength(0);
  });

  it("delivers one order.paid when the same order is paid 5 times concurrently", async () => {
    const target = await receiver();
    await hook(`http://127.0.0.1:${target.port}/pay`);
    const { eventId, ticketTypes } = await freshEvent([{ name: "Paid", price_cents: 1500 }]);
    const buyer = await register(t);
    const o = await order(t, buyer.token, eventId, [{ ticket_type_id: ticketTypes[0].id, quantity: 1 }]);
    expect(o.status).toBe(201);
    const pays = await Promise.all(Array.from({ length: 5 }, () => pay(t, buyer.token, o.body.order.id)));
    expect(pays.every((p) => p.status < 500)).toBe(true);
    expect(pays.filter((p) => p.status === 200).length).toBeGreaterThanOrEqual(1);
    await expect.poll(() => target.requests.length, { timeout: 5000 }).toBe(1);
    await wait(1000);
    expect(target.requests).toHaveLength(1);
  });

  it("re-checks DNS at delivery and blocks a host that now resolves to a private address", async () => {
    const target = await receiver();
    fakeDns.set("rebind.gh-test", "93.184.216.34");
    const h = await hook(`http://rebind.gh-test:${target.port}/rebind`);
    fakeDns.set("rebind.gh-test", "127.0.0.1");
    const { eventId, ticketTypes } = await freshEvent([{ name: "Free", price_cents: 0 }]);
    const buyer = await register(t);
    await buyTickets(t, buyer.token, eventId, ticketTypes[0].id);
    await expect.poll(async () => (await deliveries(h.path))[0], { timeout: 5000 }).toMatchObject({ attempt: 1, status_code: null });
    await wait(500);
    expect(target.requests).toHaveLength(0);
  });
});
