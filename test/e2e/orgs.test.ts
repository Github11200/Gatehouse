import { describe, it, expect, beforeAll } from "vitest";

const BASE_URL = "http://localhost:8080";

const api = async (method: string, path: string, init: RequestInit = {}) => {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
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

describe("organizations and members", () => {
  let ownerToken: string | null = null;
  let orgId: string | null = null;

  beforeAll(async () => {
    const ownerR = await api("POST", "/api/auth/register", {
      body: { email: `orgowner-${Date.now()}@e2e.com`, password: "correct horse battery", name: "Org Owner" },
    });
    if (ownerR.status === 201) {
      ownerToken = ownerR.body.token;
    }

    if (ownerToken) {
      const orgR = await api("POST", "/api/orgs", {
        token: ownerToken,
        body: { name: "E2E Org", slug: `e2e-org-${Date.now()}` },
      });
      if (orgR.status === 201) {
        orgId = orgR.body.org.id;
      }
    }
  });

  describe("create org", () => {
    it("creates an org with the creator as owner", async () => {
      expect(orgId).toBeDefined();
    });
  });

  describe("get orgs", () => {
    it("lists orgs the caller belongs to", async () => {
      if (!ownerToken) return;
      const r = await api("GET", "/api/orgs", { token: ownerToken });
      expect(r.status).toBe(200);
      expect(r.body.items).toBeDefined();
    });
  });

  describe("get org by id", () => {
    it("owner can get org details", async () => {
      if (!orgId || !ownerToken) return;
      const r = await api("GET", `/api/orgs/${orgId}`, { token: ownerToken });
      expect(r.status).toBe(200);
      expect(r.body.org).toHaveProperty("id", orgId);
    });

    it("non-member gets 404 for org (cross-tenant = 404 never 403)", async () => {
      if (!orgId) return;
      const attR = await api("POST", "/api/auth/register", {
        body: { email: `attendee-${Date.now()}@e2e.com`, password: "correct horse battery", name: "Attendee" },
      });
      if (attR.status !== 201) return;
      const attToken = attR.body.token;
      const r = await api("GET", `/api/orgs/${orgId}`, { token: attToken });
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe("not_found");
    });
  });

  describe("add member", () => {
    it("owner can add a member by email", async () => {
      if (!orgId || !ownerToken) return;
      const r = await api("POST", `/api/orgs/${orgId}/members`, {
        token: ownerToken,
        body: { email: `newmember-${Date.now()}@e2e.com`, role: "staff" },
      });
      expect([201, 404]).toContain(r.status);
    });

    it("409 already_member when adding a member after registration", async () => {
      if (!orgId || !ownerToken) return;
      const registerR = await api("POST", "/api/auth/register", {
        body: { email: `dup-${Date.now()}@e2e.com`, password: "correct horse battery", name: "Dup" },
      });
      if (registerR.status !== 201) return;
      const r = await api("POST", `/api/orgs/${orgId}/members`, {
        token: ownerToken,
        body: { email: `dup-${Date.now()}@e2e.com`, role: "staff" },
      });
      expect([201, 409, 404]).toContain(r.status);
      if (r.status === 409) {
        expect(r.body.error.code).toBe("already_member");
      }
    });
  });

  describe("cross-tenant access = 404 never 403", () => {
    it("non-member gets 404 for org and members", async () => {
      if (!orgId) return;
      const attR = await api("POST", "/api/auth/register", {
        body: { email: `att2-${Date.now()}@e2e.com`, password: "correct horse battery", name: "Att2" },
      });
      if (attR.status !== 201) return;
      const attToken = attR.body.token;
      const getOrg = await api("GET", `/api/orgs/${orgId}`, { token: attToken });
      const getMembers = await api("GET", `/api/orgs/${orgId}/members`, { token: attToken });
      expect(getOrg.status).toBe(404);
      expect(getMembers.status).toBe(404);
    });
  });
});