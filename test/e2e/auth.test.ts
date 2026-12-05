import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

const BASE_URL = "http://localhost:8080";
const credentials = {
  email: `e2e-auth-${randomUUID()}@example.com`,
  password: "correct horse battery",
};

let token: string | null = null;

const api = async (method: string, path: string, init: { body?: unknown; token?: string | null } = {}) => {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const bearer = init.token === undefined ? token : init.token;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, body, headers: res.headers } as const;
};

describe("auth", () => {
  beforeAll(async () => {
    const r = await api("POST", "/api/auth/register", {
      body: { ...credentials, name: "E2E User" },
    });
    expect(r.status).toBe(201);
    expect(r.body.token).toEqual(expect.any(String));
    token = r.body.token;
  });

  afterAll(async () => {
    if (token) await api("POST", "/api/auth/logout");
  });

  describe("register", () => {
    it("registers a new user with 201", async () => {
      const r = await api("POST", "/api/auth/register", {
        body: { ...credentials, email: `newuser-auth-${randomUUID()}@example.com`, name: "New User" },
      });
      expect(r.status).toBe(201);
      expect(r.body.user).toHaveProperty("id");
      expect(r.body.user).not.toHaveProperty("password_hash");
      expect(r.body.user).not.toHaveProperty("token");
    });

    it("returns 409 email_taken for duplicate email", async () => {
      const r = await api("POST", "/api/auth/register", {
        body: { ...credentials, name: "Duplicate" },
      });
      expect(r).toMatchObject({ status: 409, body: { error: { code: "email_taken" } } });
    });

    it("rejects short password with 400 validation_error", async () => {
      const r = await api("POST", "/api/auth/register", {
        body: { email: "shortpw-auth@example.com", password: "short", name: "Short" },
      });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("validation_error");
    });

    it("rejects malformed JSON with 400", async () => {
      const r = await api("POST", "/api/auth/register", { body: "{not json" });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("validation_error");
    });
  });

  describe("login", () => {
    it("logs in with correct credentials", async () => {
      const r = await api("POST", "/api/auth/login", {
        body: credentials,
      });
      expect(r.status).toBe(200);
      expect(r.body.user).not.toHaveProperty("password_hash");
      expect(r.body).toHaveProperty("token");
    });

    it("returns 401 unauthenticated for wrong password", async () => {
      const r = await api("POST", "/api/auth/login", {
        body: { ...credentials, password: "wrongpassword" },
      });
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe("unauthenticated");
    });

    it("login failure message is identical for unknown and known emails", async () => {
      const a = await api("POST", "/api/auth/login", {
        body: { ...credentials, password: "wrongpassword" },
      });
      const b = await api("POST", "/api/auth/login", {
        body: { email: "nonexistent@example.com", password: "wrongpassword" },
      });
      expect(a.body).toEqual(b.body);
    });
  });

  describe("logout", () => {
    async function freshToken() {
      const login = await api("POST", "/api/auth/login", { body: credentials });
      expect(login.status).toBe(200);
      expect(login.body.token).toEqual(expect.any(String));
      return login.body.token as string;
    }

    it("logs out authenticated user with 204", async () => {
      const r = await api("POST", "/api/auth/logout", { token: await freshToken() });
      expect(r.status).toBe(204);
    });

    it("rejects token after logout with 401", async () => {
      const session = { token: await freshToken() };
      const logout = await api("POST", "/api/auth/logout", session);
      expect(logout.status).toBe(204);
      const r = await api("GET", "/api/me", session);
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe("unauthenticated");
    });
  });

  describe("me", () => {
    it("returns user info with 200 when authenticated", async () => {
      const r = await api("GET", "/api/me");
      expect(r.status).toBe(200);
      expect(r.body.user).not.toHaveProperty("password_hash");
      expect(r.body.user.id).toBeDefined();
    });

    it("returns 401 unauthenticated when not authenticated", async () => {
      const r = await api("GET", "/api/me", { token: null });
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe("unauthenticated");
    });
  });
});
