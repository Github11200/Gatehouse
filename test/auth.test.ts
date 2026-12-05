import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { register, startTestApp, uniqueEmail, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await startTestApp(); });
afterAll(async () => { await t.close(); });

describe("auth", () => {
  it("health is ok", async () => {
    const r = await t.api("GET", "/api/health");
    expect(r).toMatchObject({ status: 200, body: { status: "ok" } });
  });

  it("registers, reads /me, logs out", async () => {
    const { token, user } = await register(t);
    expect(user).not.toHaveProperty("password_hash");
    const me = await t.api("GET", "/api/me", { token });
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(user.id);
    expect((await t.api("POST", "/api/auth/logout", { token })).status).toBe(204);
    expect((await t.api("GET", "/api/me", { token })).body.error.code).toBe("unauthenticated");
  });

  it("rejects duplicate email case-insensitively", async () => {
    const email = uniqueEmail();
    await t.api("POST", "/api/auth/register", { body: { email, password: "0123456789", name: "a" } });
    const r = await t.api("POST", "/api/auth/register", { body: { email: email.toUpperCase(), password: "0123456789", name: "b" } });
    expect(r).toMatchObject({ status: 409, body: { error: { code: "email_taken" } } });
  });

  it("rejects short password and malformed JSON with 400", async () => {
    const r = await t.api("POST", "/api/auth/register", { body: { email: uniqueEmail(), password: "short", name: "a" } });
    expect(r.body.error.code).toBe("validation_error");
    const bad = await t.api("POST", "/api/auth/register", { body: "{not json" });
    expect(bad).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  });

  it("login failure message is identical for unknown and known emails", async () => {
    const { email } = await register(t);
    const a = await t.api("POST", "/api/auth/login", { body: { email, password: "wrong-password" } });
    const b = await t.api("POST", "/api/auth/login", { body: { email: uniqueEmail(), password: "wrong-password" } });
    expect(a.status).toBe(401);
    expect(a.body).toEqual(b.body);
  });

  it("rate limits after 10 failures even with the right password", async () => {
    const { email } = await register(t);
    for (let i = 0; i < 10; i++) {
      expect((await t.api("POST", "/api/auth/login", { body: { email, password: "wrong-password" } })).status).toBe(401);
    }
    const r = await t.api("POST", "/api/auth/login", { body: { email, password: "correct horse battery" } });
    expect(r).toMatchObject({ status: 429, body: { error: { code: "rate_limited" } } });
  });
});

it("accepts 100 concurrent registrations without rate limiting them", async () => {
  const results = await Promise.all(Array.from({ length: 100 }, () => register(t, "Burst")));
  expect(results.every((r) => typeof r.token === "string")).toBe(true);
});
