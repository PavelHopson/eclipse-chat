import Fastify from "fastify";
import jwt from "@fastify/jwt";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ user: vi.fn(), attachment: vi.fn(), member: vi.fn() }));
vi.mock("../src/db.js", () => ({ db: {
  user: { findUnique: mocks.user },
  attachment: { findUnique: mocks.attachment },
  member: { findUnique: mocks.member },
} }));
import { registerPrivateAttachmentRoutes } from "../src/routes/privateAttachments.js";

const originalUploads = process.env.UPLOADS_DIR;
const convertedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33, 0x44, 0xff, 0xd9]);
const unconvertedBytes = Buffer.from("not-a-jpeg-image");
let root: string;
let app: ReturnType<typeof Fastify>;
let token: string;
let asset: { url: string; thumbnailUrl: string | null; mimeType: string; message: unknown };

beforeEach(async () => {
  vi.resetAllMocks();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ec-private-mime-"));
  process.env.UPLOADS_DIR = root;
  await fs.mkdir(path.join(root, "attachments"));
  await fs.writeFile(path.join(root, "attachments", "source.bin"), convertedJpeg);
  await fs.writeFile(path.join(root, "attachments", "preview.webp"), unconvertedBytes);
  asset = {
    url: "/uploads/attachments/source.bin", thumbnailUrl: "/uploads/attachments/preview.webp",
    mimeType: "image/heic",
    message: {
      channelId: "channel", conversationId: null, deletedAt: null, expiresAt: null,
      channel: { serverId: "server", internal: false, server: { mode: "ENGINEERING" } },
      conversation: null,
    },
  };
  mocks.user.mockResolvedValue({ bannedAt: null, deletedAt: null });
  mocks.attachment.mockImplementation(async () => asset);
  mocks.member.mockResolvedValue({ role: "MEMBER" });
  app = Fastify({ logger: false });
  await app.register(jwt, { secret: "test-only-private-attachment-signing-key" });
  await registerPrivateAttachmentRoutes(app);
  token = app.jwt.sign({ sub: "alice" }, { expiresIn: "1h" });
});

afterEach(async () => {
  await app.close();
  if (originalUploads === undefined) delete process.env.UPLOADS_DIR;
  else process.env.UPLOADS_DIR = originalUploads;
  if (root) {
    const actual = await fs.realpath(root);
    const temp = await fs.realpath(os.tmpdir());
    if (path.dirname(actual) !== temp || !path.basename(actual).startsWith("ec-private-mime-")) {
      throw new Error("Refusing to remove unexpected test path");
    }
    await fs.rm(actual, { recursive: true, force: true });
  }
});

const request = (url = "/api/attachments/asset/content", headers: Record<string, string> = {}) =>
  app.inject({ method: "GET", url, headers: { authorization: "Bearer " + token, ...headers } });

describe("private attachment actual image format", () => {
  const convertedTypes = ["image/heic", "image/heif", "image/avif", "image/tiff", "image/bmp"];
  it.each(convertedTypes)("returns JPEG for a converted %s original without dropping its first bytes", async mimeType => {
    asset.mimeType = mimeType;
    const response = await request();
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toMatch(/^image\/jpeg(?:;|$)/);
    expect(response.rawPayload).toEqual(convertedJpeg);
  });

  it.each(convertedTypes)("retains %s when conversion did not happen", async mimeType => {
    asset.mimeType = mimeType;
    await fs.writeFile(path.join(root, "attachments", "source.bin"), unconvertedBytes);
    const response = await request();
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe(mimeType);
    expect(response.rawPayload).toEqual(unconvertedBytes);
  });

  it("preserves range responses with a fixed-offset signature read", async () => {
    const response = await request(undefined, { range: "bytes=3-6" });
    expect(response.statusCode).toBe(206);
    expect(response.headers["content-type"]).toMatch(/^image\/jpeg(?:;|$)/);
    expect(response.headers["content-range"]).toBe("bytes 3-6/" + convertedJpeg.length);
    expect(response.rawPayload).toEqual(convertedJpeg.subarray(3, 7));
  });

  it("leaves other declared MIME and thumbnail handling unchanged", async () => {
    asset.mimeType = "application/pdf";
    const response = await request();
    expect(response.headers["content-type"]).toBe("application/pdf");
    expect(response.rawPayload).toEqual(convertedJpeg);
    asset.mimeType = "image/heic";
    const preview = await request("/api/attachments/asset/content?variant=thumbnail");
    expect(preview.headers["content-type"]).toBe("image/webp");
    expect(preview.rawPayload).toEqual(unconvertedBytes);
  });

  it("does not treat a truncated signature as JPEG", async () => {
    await fs.writeFile(path.join(root, "attachments", "source.bin"), Buffer.from([0xff, 0xd8]));
    const response = await request();
    expect(response.headers["content-type"]).toBe("image/heic");
    expect(response.rawPayload).toEqual(Buffer.from([0xff, 0xd8]));
  });
});
