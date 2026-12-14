import Fastify from "fastify";
import jwt from "@fastify/jwt";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: vi.fn(), attachment: vi.fn(), member: vi.fn(), participant: vi.fn(), session: vi.fn(),
}));
vi.mock("../src/db.js", () => ({ db: {
  user: { findUnique: mocks.user },
  attachment: { findUnique: mocks.attachment },
  member: { findUnique: mocks.member },
  conversationParticipant: { findUnique: mocks.participant },
  refreshToken: { findUnique: mocks.session },
} }));
import { setMediaSessionCookie } from "../src/auth/mediaSession.js";
import { registerPrivateAttachmentRoutes } from "../src/routes/privateAttachments.js";

const content = Buffer.from("private-test-data");
const oldUploads = process.env.UPLOADS_DIR;
let root: string;
let app: ReturnType<typeof Fastify>;
let cookie: string;
let selector: string;
let bearer: string;
let session: { id: string; userId: string; tokenHash: string; expiresAt: Date; user: { bannedAt: null; deletedAt: null } } | null;

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "false");
  vi.stubEnv("JWT_SECRET", "local-test-only-media-secret");
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ec-private-session-"));
  process.env.UPLOADS_DIR = root;
  await fs.mkdir(path.join(root, "attachments"));
  await fs.writeFile(path.join(root, "attachments", "file.bin"), content);
  session = { id: "session-alice", userId: "alice", tokenHash: "test-hash", expiresAt: new Date(Date.now() + 3600_000), user: { bannedAt: null, deletedAt: null } };
  mocks.session.mockImplementation(async ({ where }) => session?.id === where.id ? session : null);
  mocks.user.mockResolvedValue({ bannedAt: null, deletedAt: null });
  mocks.attachment.mockResolvedValue({
    url: "/uploads/attachments/file.bin", thumbnailUrl: null, mimeType: "application/octet-stream",
    message: {
      channelId: "channel", conversationId: null, deletedAt: null, expiresAt: null,
      channel: { serverId: "server", internal: false, server: { mode: "ENGINEERING" } }, conversation: null,
    },
  });
  mocks.member.mockImplementation(async ({ where }) =>
    where.userId_serverId.userId === "alice" ? { role: "MEMBER" } : null,
  );
  app = Fastify({ logger: false });
  await app.register(jwt, { secret: "local-test-only-jwt-secret" });
  await registerPrivateAttachmentRoutes(app);
  app.get("/fixture/session", async (_req, reply) => ({ selector: setMediaSessionCookie(reply, "session-alice", "alice", "test-hash") }));
  app.get("/fixture/bob", async (_req, reply) => ({ selector: setMediaSessionCookie(reply, "session-bob", "bob", "test-hash") }));
  app.get("/fixture/session-v2", async (_req, reply) => ({ selector: setMediaSessionCookie(reply, "session-alice", "alice", "test-hash", true) }));
  const issued = await app.inject({ method: "GET", url: "/fixture/session" });
  selector = issued.json().selector;
  const raw = issued.headers["set-cookie"];
  cookie = (Array.isArray(raw) ? raw[0] : raw as string).split(";")[0];
  bearer = app.jwt.sign({ sub: "alice" }, { expiresIn: "1h" });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  if (oldUploads === undefined) delete process.env.UPLOADS_DIR; else process.env.UPLOADS_DIR = oldUploads;
  vi.unstubAllEnvs();
  if (root) {
    const actual = await fs.realpath(root);
    const temp = await fs.realpath(os.tmpdir());
    if (path.dirname(actual) !== temp || !path.basename(actual).startsWith("ec-private-session-")) throw new Error("Unexpected test path");
    await fs.rm(actual, { recursive: true, force: true });
  }
});
const url = () => `/api/attachments/asset/content?mediaSessionId=${selector}`;
const get = (headers: Record<string, string> = {}) => app.inject({ method: "GET", url: url(), headers: { cookie, ...headers } });

describe("private attachment media sessions", () => {
  it("serves a signed session, HEAD and a range without storing the response", async () => {
    const ok = await get();
    expect(ok.statusCode).toBe(200);
    expect(ok.rawPayload).toEqual(content);
    expect(ok.headers["cache-control"]).toMatch(/private.*no-store/);
    const ranged = await get({ range: "bytes=2-5" });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.rawPayload).toEqual(content.subarray(2, 6));
    expect(ranged.headers["content-range"]).toBe(`bytes 2-5/${content.length}`);
    const head = await app.inject({ method: "HEAD", url: url(), headers: { cookie } });
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-length"]).toBe(String(content.length));
    expect(head.rawPayload.length).toBe(0);
    expect(head.headers["cache-control"]).toMatch(/no-store/);
    session = null;
    const revoked = await app.inject({ method: "HEAD", url: url(), headers: { cookie, authorization: `Bearer ${bearer}` } });
    expect(revoked.statusCode).toBe(401);
    expect(revoked.headers["content-length"]).toBeUndefined();
    expect(revoked.rawPayload.length).toBe(0);
  });

  it("rejects legacy media after gate activation and preserves v2 range access", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    expect((await get()).statusCode).toBe(401);
    const issued = await app.inject({ method: "GET", url: "/fixture/session-v2" });
    const raw = issued.headers["set-cookie"];
    const v2cookie = (Array.isArray(raw) ? raw[0] : raw as string).split(";")[0];
    const v2url = "/api/attachments/asset/content?mediaSessionId=" + issued.json().selector;
    const ranged = await app.inject({ method: "GET", url: v2url, headers: { cookie: v2cookie, range: "bytes=2-5" } });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.rawPayload).toEqual(content.subarray(2, 6));
    expect(ranged.headers["cache-control"]).toMatch(/no-store/);
    expect((await app.inject({ method: "GET", url: v2url, headers: { cookie: v2cookie + "x" } })).statusCode).toBe(401);
    session = null;
    expect((await app.inject({ method: "GET", url: v2url, headers: { cookie: v2cookie } })).statusCode).toBe(401);
  });

  it("denies missing, duplicate, tampered and wrong-selector cookies", async () => {
    expect((await get({ cookie: "" })).statusCode).toBe(401);
    expect((await get({ cookie: `${cookie}; ${cookie}` })).statusCode).toBe(401);
    expect((await get({ cookie: `${cookie}x` })).statusCode).toBe(401);
    const wrong = await app.inject({ method: "GET", url: "/api/attachments/asset/content?mediaSessionId=AAAAAAAAAAAAAAAAAAAAAA", headers: { cookie } });
    expect(wrong.statusCode).toBe(401);
  });

  it("never falls back to a valid bearer when a session selector is invalid", async () => {
    const response = await get({ cookie: "", authorization: `Bearer ${bearer}` });
    expect(response.statusCode).toBe(401);
    const duplicate = await app.inject({ method: "GET", url: `${url()}&mediaSessionId=${selector}`, headers: { cookie, authorization: `Bearer ${bearer}` } });
    expect(duplicate.statusCode).toBe(401);
  });

  it("rechecks live session, expiry and membership on every request", async () => {
    expect((await get()).statusCode).toBe(200);
    mocks.member.mockResolvedValue(null);
    expect((await get()).statusCode).toBe(404);
    mocks.member.mockResolvedValue({ role: "MEMBER" });
    if (!session) throw new Error("Missing fixture");
    session.expiresAt = new Date(Date.now() - 1);
    expect((await get()).statusCode).toBe(401);
    session.expiresAt = new Date(Date.now() + 3600_000);
    session = null;
    expect((await get()).statusCode).toBe(401);
  });

  it("rejects expired signed cookie even when the refresh row remains valid", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60_000);
    expect((await get()).statusCode).toBe(401);
  });

  it("does not allow a different session to inherit a bearer member's rights", async () => {
      session = { id: "session-bob", userId: "bob", tokenHash: "test-hash", expiresAt: new Date(Date.now() + 3600_000), user: { bannedAt: null, deletedAt: null } };
    const issued = await app.inject({ method: "GET", url: "/fixture/bob" });
    const bobSelector = issued.json().selector;
    const raw = issued.headers["set-cookie"];
    const bobCookie = (Array.isArray(raw) ? raw[0] : raw as string).split(";")[0];
    const response = await app.inject({
      method: "GET",
      url: `/api/attachments/asset/content?mediaSessionId=${bobSelector}`,
      headers: { cookie: bobCookie, authorization: `Bearer ${bearer}` },
    });
    expect(response.statusCode).toBe(404);
    expect(response.rawPayload).not.toEqual(content);
  });
  it("keeps bearer authorization when selector is absent", async () => {
    const ok = await app.inject({ method: "GET", url: "/api/attachments/asset/content", headers: { authorization: `Bearer ${bearer}` } });
    expect(ok.statusCode).toBe(200);
    const noAuth = await app.inject({ method: "GET", url: "/api/attachments/asset/content" });
    expect(noAuth.statusCode).toBe(401);
  });
});
