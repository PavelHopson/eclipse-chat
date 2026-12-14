import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import jwt from "@fastify/jwt";
import { promises as fs } from "node:fs";
import { open as openFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const mocks = vi.hoisted(() => ({
  user: vi.fn(), attachment: vi.fn(), member: vi.fn(), participant: vi.fn(),
}));
vi.mock("../src/db.js", () => ({ db: {
  user: { findUnique: mocks.user },
  attachment: { findUnique: mocks.attachment },
  member: { findUnique: mocks.member },
  conversationParticipant: { findUnique: mocks.participant },
} }));
import { isPublicUpload, registerPrivateAttachmentRoutes } from "../src/routes/privateAttachments.js";

const original = Buffer.from("original-image-data");
const thumbnail = Buffer.from("thumbnail-data");
const oldUploads = process.env.UPLOADS_DIR;
let root: string;
let app: ReturnType<typeof Fastify>;
let token: string;
let asset: any;

beforeEach(async () => {
  vi.resetAllMocks();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ec-private-attachments-"));
  process.env.UPLOADS_DIR = root;
  await fs.mkdir(path.join(root, "attachments"));
  await fs.writeFile(path.join(root, "attachments", "original.bin"), original);
  await fs.writeFile(path.join(root, "attachments", "small.webp"), thumbnail);
  asset = {
    id: "asset", url: "/uploads/attachments/original.bin", mimeType: "image/png",
    thumbnailUrl: "/uploads/attachments/small.webp",
    message: {
      channelId: "channel", conversationId: null, deletedAt: null, expiresAt: null,
      channel: { serverId: "server", internal: false, server: { mode: "ENGINEERING" } },
      conversation: null,
    },
  };
  mocks.user.mockResolvedValue({ id: "alice", bannedAt: null, deletedAt: null });
  mocks.attachment.mockImplementation(async () => asset);
  mocks.member.mockResolvedValue({ id: "membership", role: "MEMBER" });
  mocks.participant.mockResolvedValue({ userId: "alice" });
  app = Fastify({ logger: false });
  await app.register(jwt, { secret: "test-only-private-attachment-signing-key" });
  await app.register(fastifyStatic, { root, prefix: "/uploads/", decorateReply: false, allowedPath: isPublicUpload });
  await registerPrivateAttachmentRoutes(app);
  token = app.jwt.sign({ sub: "alice", email: "alice@example.invalid" }, { expiresIn: "1h" });
});
afterEach(async () => {
  await app.close();
  if (oldUploads === undefined) delete process.env.UPLOADS_DIR; else process.env.UPLOADS_DIR = oldUploads;
  if (root) {
    const actual = await fs.realpath(root);
    const temp = await fs.realpath(os.tmpdir());
    if (path.dirname(actual) !== temp || !path.basename(actual).startsWith("ec-private-attachments-")) throw new Error("Refusing to remove unexpected test path");
    await fs.rm(actual, { recursive: true, force: true });
  }
});
const get = (url = "/api/attachments/asset/content", headers: Record<string, string> = {}) =>
  app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}`, ...headers } });

describe("private attachment download", () => {
  it("never serves raw messages or thumbnails through static uploads, even to a member", async () => {
    for (const method of ["GET", "HEAD"] as const) {
      for (const filename of ["original.bin", "small.webp"]) {
        for (const headers of [{}, { authorization: `Bearer ${token}`, range: "bytes=0-4" }]) {
          const result = await app.inject({ method, url: "/uploads/attachments/" + filename, headers });
          expect(result.statusCode).toBe(404);
          expect(result.headers["content-range"]).toBeUndefined();
          expect(result.body).not.toContain("thumbnail-data");
          expect(result.body).not.toContain("original-image-data");
        }
      }
    }
    for (const dir of ["avatars", "server-icons", "server-banners", "emojis", "profile-gallery", "profile-banners", "tables", "training-videos"]) {
      await fs.mkdir(path.join(root, dir));
      await fs.writeFile(path.join(root, dir, "fixture.webp"), "published");
      const res = await app.inject({ url: `/uploads/${dir}/fixture.webp` });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe("published");
    }
  });

  it("opens 1.7.92 filenames without rewriting them and checks membership again on a resumed read", async () => {
    const stem = "cm123qa-0-1797252000000-";
    const name = stem + "photo_01.png.png";
    const thumb = stem + "thumb.webp";
    for (const [filename, bytes] of [[name, original], [thumb, thumbnail]] as const) {
      await fs.writeFile(path.join(root, "attachments", filename), bytes);
    }
    asset.url = "/uploads/attachments/" + name;
    asset.thumbnailUrl = "/uploads/attachments/" + thumb;
    const url = "/api/attachments/asset/content";
    expect((await get(url)).rawPayload).toEqual(original);
    expect((await get(url + "?variant=thumbnail")).rawPayload).toEqual(thumbnail);
    expect((await get(asset.url)).statusCode).toBe(404);
    expect((await get(asset.thumbnailUrl)).statusCode).toBe(404);
    mocks.member.mockResolvedValue(null);
    expect((await get(url, { range: "bytes=1-2" })).statusCode).toBe(404);
    expect((await get(url + "?variant=thumbnail")).statusCode).toBe(404);
  });

  it("blocks originals and thumbnails immediately after workspace suspension", async () => {
    expect((await get()).statusCode).toBe(200);
    asset.message.channel.server.suspendedAt = new Date();
    expect((await get()).statusCode).toBe(404);
    expect((await get("/api/attachments/asset/content?variant=thumbnail")).statusCode).toBe(404);
  });

  it("requires a real, unexpired Bearer JWT", async () => {
    const missing = await app.inject({ method: "GET", url: "/api/attachments/asset/content" });
    expect(missing.statusCode).toBe(401);
    expect((await get(undefined, { authorization: "Bearer invalid" })).statusCode).toBe(401);
    const expired = app.jwt.sign({ sub: "alice" }, { expiresIn: -1 });
    expect((await get(undefined, { authorization: `Bearer ${expired}` })).statusCode).toBe(401);
    expect(mocks.attachment).not.toHaveBeenCalled();
  });

  it("returns original only to a current channel member with private, no-store headers", async () => {
    const response = await get();
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(original);
    expect(response.headers["cache-control"]).toMatch(/no-store/i);
    expect(response.headers["content-type"]).toMatch(/^image\/png/);
    mocks.member.mockResolvedValue(null);
    expect((await get()).statusCode).toBe(404);
  });

  it("serves the real thumbnail only after the same access checks", async () => {
    const response = await get("/api/attachments/asset/content?variant=thumbnail");
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(thumbnail);
    expect(response.headers["content-type"]).toMatch(/^image\/webp/);
    mocks.member.mockResolvedValue(null);
    expect((await get("/api/attachments/asset/content?variant=thumbnail")).statusCode).toBe(404);
    mocks.member.mockResolvedValue({ role: "MEMBER" });
    asset.thumbnailUrl = null;
    expect((await get("/api/attachments/asset/content?variant=thumbnail")).statusCode).toBe(404);
  });

  it("rechecks internal-room role on each request", async () => {
    asset.message.channel.internal = true;
    asset.message.channel.server.mode = "CLIENT";
    mocks.member.mockResolvedValue({ role: "ADMIN" });
    expect((await get()).statusCode).toBe(200);
    mocks.member.mockResolvedValue({ role: "GUEST" });
    expect((await get()).statusCode).toBe(404);
  });

  it("checks current 1:1 and group DM membership", async () => {
    asset.message.channelId = null;
    asset.message.channel = null;
    asset.message.conversationId = "dm";
    asset.message.conversation = { isGroup: false, userAId: "alice", userBId: "bob" };
    expect((await get()).statusCode).toBe(200);
    asset.message.conversation.userAId = "someone-else";
    expect((await get()).statusCode).toBe(404);
    asset.message.conversation = { isGroup: true, userAId: null, userBId: null };
    expect((await get()).statusCode).toBe(200);
    mocks.participant.mockResolvedValue(null);
    expect((await get()).statusCode).toBe(404);
  });

  it("hides deleted and expired messages and missing or banned users", async () => {
    asset.message.deletedAt = new Date();
    expect((await get()).statusCode).toBe(404);
    asset.message.deletedAt = null;
    asset.message.expiresAt = new Date(Date.now() - 1000);
    expect((await get()).statusCode).toBe(404);
    asset.message.expiresAt = null;
    mocks.user.mockResolvedValue(null);
    expect((await get()).statusCode).not.toBe(200);
    mocks.user.mockResolvedValue({ id: "alice", bannedAt: new Date(), deletedAt: null });
    expect((await get()).statusCode).not.toBe(200);
    mocks.user.mockResolvedValue({ id: "alice", bannedAt: null, deletedAt: new Date() });
    expect((await get()).statusCode).not.toBe(200);
  });

  it.each([
    { variant: "original", bytes: original },
    { variant: "thumbnail", bytes: thumbnail },
  ])("returns the full $variant size on HEAD only while access is allowed", async ({ variant, bytes }) => {
    const url = `/api/attachments/asset/content?variant=${variant}`;
    const headers = { authorization: `Bearer ${token}` };
    const download = await get(url);
    expect(download.rawPayload).toEqual(bytes);

    for (const extra of [{}, { range: "bytes=2-5" }]) {
      const head = await app.inject({ method: "HEAD", url, headers: { ...headers, ...extra } });
      expect(head.statusCode).toBe(200);
      expect(head.rawPayload.length).toBe(0);
      expect(head.headers["content-length"]).toBe(String(download.rawPayload.length));
      expect(head.headers["content-type"]).toBe(download.headers["content-type"]);
      expect(head.headers["accept-ranges"]).toBe("bytes");
      expect(head.headers["content-range"]).toBeUndefined();
      expect(head.headers["cache-control"]).toMatch(/private.*no-store/);
    }

    mocks.member.mockResolvedValue(null);
    vi.mocked(openFile).mockClear();
    const guest = await app.inject({ method: "HEAD", url });
    const removed = await app.inject({ method: "HEAD", url, headers: { ...headers, range: "bytes=2-5" } });
    expect(guest.statusCode).toBe(401);
    expect(removed.statusCode).toBe(404);
    for (const denied of [guest, removed]) {
      expect(denied.rawPayload.length).toBe(0);
      expect(denied.headers["content-length"]).toBeUndefined();
      expect(denied.headers["content-range"]).toBeUndefined();
      expect(denied.headers["accept-ranges"]).toBeUndefined();
      expect(denied.headers["cache-control"]).toMatch(/no-store/);
    }
    expect(openFile).not.toHaveBeenCalled();
  });

  it("supports authorized byte ranges without revealing bytes on invalid ranges", async () => {
    const response = await get(undefined, { range: "bytes=2-5" });
    expect(response.statusCode).toBe(206);
    expect(response.rawPayload).toEqual(original.subarray(2, 6));
    expect(response.headers["content-range"]).toBe(`bytes 2-5/${original.length}`);
    const invalid = await get(undefined, { range: "bytes=9999-10000" });
    expect(invalid.statusCode).toBe(416);
    expect(invalid.body).not.toContain(original.toString());
    mocks.member.mockResolvedValue(null);
    expect((await get(undefined, { range: "bytes=0-2" })).statusCode).toBe(404);
  });

  it.each([
    "/uploads/attachments/../outside.txt",
    "/uploads/attachments/%2e%2e%2foutside.txt",
    "/uploads/attachments/nested/file.txt",
    "/uploads/attachments/..\\outside.txt",
    "https://evil.invalid/file",
  ])("rejects unsafe stored path %s", async url => {
    asset.url = url;
    const response = await get();
    expect(response.statusCode).not.toBe(200);
    expect(response.body).not.toContain(root);
  });

  it("closes a mismatched handle before returning any bytes", async () => {
    const other = await fs.open(path.join(root, "attachments", "small.webp"), "r");
    vi.mocked(openFile).mockImplementation((name, flags, mode) =>
      path.basename(String(name)) === "original.bin" ? Promise.resolve(other) : fs.open(name, flags, mode));
    try {
      const result = await get(undefined, { range: "bytes=0-2" });
      expect(result.statusCode).toBe(404);
      expect(result.headers["content-range"]).toBeUndefined();
      expect(other.fd).toBe(-1);
    } finally { await other.close(); }
  });

  it("rejects multiple hard links for both originals and thumbnails", async () => {
    const dir = path.join(root, "attachments");
    await fs.link(path.join(dir, "original.bin"), path.join(root, "alias.bin"));
    await fs.link(path.join(dir, "small.webp"), path.join(root, "alias.webp"));
    expect((await get()).statusCode).toBe(404);
    expect((await get("/api/attachments/asset/content?variant=thumbnail")).statusCode).toBe(404);
  });

  it("rejects a linked attachments directory", async () => {
    const dir = path.join(root, "attachments");
    const moved = path.join(root, "stored");
    await fs.rename(dir, moved);
    await fs.symlink(moved, dir, process.platform === "win32" ? "junction" : "dir");
    try { expect((await get()).statusCode).toBe(404); }
    finally { await fs.unlink(dir); }
  });

  it("rejects unsupported variants and handles nonexistent files without leaking paths", async () => {
    expect((await get("/api/attachments/asset/content?variant=other")).statusCode).toBe(400);
    asset.url = "/uploads/attachments/not-present.bin";
    const missing = await get();
    expect(missing.statusCode).toBe(404);
    expect(missing.body).not.toContain(root);
  });
});
