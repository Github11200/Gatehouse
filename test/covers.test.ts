import { afterAll, beforeAll, expect, it } from "vitest";
import { addMember, createEvent, createOrg, setupEvent } from "./fixtures.js";
import { register, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
let owner: Awaited<ReturnType<typeof register>>;
let staff: typeof owner;
let orgId: string;
let eventId: string;
let eventPath: string;
const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR9sAAAAASUVORK5CYII=", "base64"));
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);

beforeAll(async () => {
  t = await startTestApp();
  ({ owner, orgId, eventId } = await setupEvent(t));
  staff = await addMember(t, owner.token, orgId, "staff");
  eventPath = `/api/orgs/${orgId}/events/${eventId}`;
});
afterAll(async () => { await t?.close(); });

async function upload(path: string, bytes: Uint8Array<ArrayBuffer>, token?: string, field = "file") {
  const body = new FormData();
  body.set(field, new Blob([bytes], { type: "text/plain" }), "opaque.txt");
  const res = await fetch(`${t.url}${path}`, { method: "PUT", body, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, body: await res.json() };
}

it("serves only published covers and allows staff to upload and replace byte-sniffed images", async () => {
  const path = `/api/events/${eventId}/cover`;
  expect((await fetch(t.url + path)).status).toBe(404);
  for (const [bytes, mime] of [[png, "image/png"], [jpeg, "image/jpeg"]] as const) {
    expect(await upload(`${eventPath}/cover`, bytes, staff.token)).toEqual({ status: 200, body: { cover_url: path } });
    const image = await fetch(t.url + path);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe(mime);
    expect(image.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(bytes);
  }
  expect(await t.api("GET", `/api/events/${eventId}`)).toMatchObject({ status: 200, body: { event: { cover_url: path } } });

  const { eventId: draftId } = await createEvent(t, staff.token, orgId, [], false);
  expect((await upload(`/api/orgs/${orgId}/events/${draftId}/cover`, png, staff.token)).status).toBe(200);
  expect((await fetch(`${t.url}/api/events/${draftId}/cover`)).status).toBe(404);
});

it("rejects missing multipart files, malformed uploads and non-image bytes", async () => {
  const path = `${eventPath}/cover`;
  expect(await upload(path, png, staff.token, "image")).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  const incomplete = await t.api("PUT", path, { token: staff.token, headers: { "content-type": "multipart/form-data; boundary=broken" },
    body: "--broken\r\nContent-Disposition: form-data; name=\"file\"; filename=\"cover.png\"\r\n\r\ntruncated" });
  expect(incomplete).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
  const form = new FormData();
  form.set("file", new Blob(["<script>invalid image</script>"], { type: "image/png" }), "cover.png");
  const res = await fetch(t.url + path, { method: "PUT", headers: { authorization: `Bearer ${staff.token}` }, body: form });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: { code: "unsupported_media_type" } });
});

it("accepts exactly 5 MiB and rejects larger files with 413", async () => {
  for (const delta of [0, 1]) {
    const bytes = new Uint8Array(5_242_880 + delta);
    bytes.set(png);
    const result = await upload(`${eventPath}/cover`, bytes, owner.token);
    if (!delta) expect(result.status).toBe(200);
    else expect(result).toMatchObject({ status: 413, body: { error: { code: "payload_too_large" } } });
  }
});

it("returns 401 or tenant-safe 404 before parsing uploads", async () => {
  const outsider = await register(t);
  const otherOrg = await createOrg(t, outsider.token);
  expect(await t.api("PUT", `${eventPath}/cover`, { body: 42 })).toMatchObject({ status: 401, body: { error: { code: "unauthenticated" } } });
  for (const path of [`${eventPath}/cover`, `/api/orgs/${otherOrg}/events/${eventId}/cover`]) {
    expect(await t.api("PUT", path, { token: outsider.token, body: 42 })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
  }
});

it("hides covers and rejects replacement when the event is cancelled", async () => {
  const { eventId: id } = await createEvent(t, owner.token, orgId);
  const path = `/api/orgs/${orgId}/events/${id}`;
  expect((await upload(`${path}/cover`, png, owner.token)).status).toBe(200);
  expect((await t.api("POST", `${path}/cancel`, { token: owner.token })).status).toBe(200);
  expect((await fetch(`${t.url}/api/events/${id}/cover`)).status).toBe(404);
  expect(await upload(`${path}/cover`, png, staff.token)).toMatchObject({ status: 409, body: { error: { code: "event_cancelled" } } });
});
