import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestApp, type TestApp } from "../helpers.js";

let testApp: TestApp;

beforeAll(async () => {
  testApp = await startTestApp();
});

afterAll(async () => {
  await testApp?.close();
});

function rawRequest(request: string): Promise<string> {
  const { port } = new URL(testApp.url);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), "127.0.0.1");
    let response = "";
    socket.setTimeout(5_000, () => socket.destroy(new Error("Timed out waiting for response")));
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => { response += chunk.toString("latin1"); });
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

function responseBody(response: string): { status: number; headers: string; body: string } {
  const separator = response.indexOf("\r\n\r\n");
  expect(separator).toBeGreaterThanOrEqual(0);
  const head = response.slice(0, separator);
  const wireBody = response.slice(separator + 4);
  const status = Number(head.match(/^HTTP\/\d(?:\.\d)? (\d{3})/)?.[1]);
  const headers = head.toLowerCase();
  if (!headers.includes("transfer-encoding: chunked")) return { status, headers, body: wireBody };

  let body = "";
  let offset = 0;
  while (offset < wireBody.length) {
    const lineEnd = wireBody.indexOf("\r\n", offset);
    if (lineEnd < 0) break;
    const size = Number.parseInt(wireBody.slice(offset, lineEnd), 16);
    if (!size) break;
    const start = lineEnd + 2;
    body += wireBody.slice(start, start + size);
    offset = start + size + 2;
  }
  return { status, headers, body };
}

function expectSpecError(response: string, expectedStatus: number | number[]) {
  const parsed = responseBody(response);
  expect(Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus]).toContain(parsed.status);
  expect(parsed.headers).toContain("x-content-type-options: nosniff");
  expect(parsed.headers).toContain("cache-control: no-store");
  expect(parsed.headers).toContain("content-type: application/json");
  const body = JSON.parse(parsed.body);
  expect(body).toEqual({ error: { code: "validation_error", message: expect.any(String) } });
  return parsed.body;
}

describe("framework-level HTTP errors", () => {
  it("returns the spec envelope for a malformed percent-encoded URL without echoing the path", async () => {
    const response = await rawRequest(
      "GET /api/events/%E0%A4%A HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );

    const body = expectSpecError(response, 400);
    expect(body).not.toContain("%E0%A4%A");
    expect(body).not.toContain("Fastify");
  });

  it("returns a JSON spec envelope and security headers when headers overflow", async () => {
    const response = await rawRequest(
      `GET /api/health HTTP/1.1\r\nHost: localhost\r\nX-Oversized: ${"a".repeat(20_000)}\r\nConnection: close\r\n\r\n`,
    );

    expectSpecError(response, [400, 431]);
  });
});
