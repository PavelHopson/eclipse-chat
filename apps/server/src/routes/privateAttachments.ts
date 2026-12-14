import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getUserId, requireJwt } from "../auth/requireJwt.js";
import { validateMediaSession } from "../auth/mediaSession.js";
import { db } from "../db.js";
import { hasPermission } from "../lib/permissions.js";

// Attachment storage names are never public URLs. Keep this in sync with
// the raw-path denial in deploy/nginx/eclipse-chat.conf.
export function isPublicUpload(pathname: string): boolean {
  return /^\/?(?:avatars|profile-banners|profile-gallery|server-icons|server-banners|emojis|tables|training-videos)\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(pathname);
}

async function privateHeaders(_req: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "private, no-store, max-age=0");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Cross-Origin-Resource-Policy", "same-origin");
  reply.header("Content-Security-Policy", "default-src 'none'; sandbox; frame-ancestors 'none'");
  reply.header("Referrer-Policy", "no-referrer");
}

function attachmentFilePath(url: string | null): string | null {
  // Only stored disk URLs from this exact upload directory are eligible.
  // Reject decoding, path separators, dot segments and alternate streams.
  const match = /^\/uploads\/attachments\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,254})$/.exec(url ?? "");
  if (!match || match[1] === "." || match[1] === "..") return null;
  return path.join(path.resolve(process.env.UPLOADS_DIR ?? "./uploads"), "attachments", match[1]);
}

type ByteRange = { start: number; end: number } | null;
function parseRange(header: string, size: number): ByteRange {
  // A single range is sufficient for seeking. Multiple or malformed ranges
  // fail explicitly instead of unexpectedly returning the entire file.
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2]) || size <= 0) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start >= size || requestedEnd < start) return null;
  return { start, end: Math.min(requestedEnd, size - 1) };
}

export async function registerPrivateAttachmentRoutes(app: FastifyInstance) {
  // Fastify's automatic HEAD handler replaces Content-Length with 0 on empty send().
  app.route({
    method: ["GET", "HEAD"],
    url: "/api/attachments/:id/content",
    exposeHeadRoute: false,
    onRequest: [privateHeaders],
    // Omit error bodies too, including replies sent by authentication hooks.
    onSend: async (req, _reply, payload) => req.method === "HEAD" ? null : payload,
    config: { rateLimit: { max: 600, timeWindow: 60 * 1000 } },
    handler: serveAttachment,
  });

  async function serveAttachment(req: FastifyRequest, reply: FastifyReply) {
    const { id } = req.params as { id: string };
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some((key) => key !== "variant" && key !== "mediaSessionId") ||
        (query.variant !== undefined && query.variant !== "original" && query.variant !== "thumbnail")) {
      return reply.status(400).send({ error: "Invalid variant" });
    }
    let userId: string | null;
    if (Object.prototype.hasOwnProperty.call(query, "mediaSessionId")) {
      // An explicitly selected session must not fall back to another account's JWT.
      const selector = query.mediaSessionId;
      const session = typeof selector === "string" ? await validateMediaSession(req.headers.cookie, selector) : null;
      userId = session?.userId ?? null;
    } else {
      await requireJwt(req, reply);
      if (reply.sent) return;
      userId = getUserId(req);
    }
    if (!userId) return reply.status(401).send({ error: "Unauthorized" });
    const notFound = () => reply.status(404).send({ error: "Attachment not found" });
    const user = await db.user.findUnique({ where: { id: userId }, select: { bannedAt: true, deletedAt: true } });
    if (!user || user.bannedAt || user.deletedAt) return notFound();
    const attachment = await db.attachment.findUnique({
      where: { id },
      select: {
        url: true, thumbnailUrl: true, mimeType: true,
        message: { select: {
          channelId: true, conversationId: true, deletedAt: true, expiresAt: true,
          channel: { select: { serverId: true, internal: true, server: { select: { mode: true, suspendedAt: true } } } },
          conversation: { select: { isGroup: true, userAId: true, userBId: true } },
        } },
      },
    });
    if (!attachment || attachment.message.deletedAt ||
        (attachment.message.expiresAt && attachment.message.expiresAt.getTime() <= Date.now())) return notFound();
    const message = attachment.message;
    // Require exactly one owner type; malformed database records fail closed.
    if (Boolean(message.channelId) === Boolean(message.conversationId)) return notFound();
    if (message.channelId) {
      const channel = message.channel;
      if (!channel || channel.server.suspendedAt) return notFound();
      const member = await db.member.findUnique({
        where: { userId_serverId: { userId, serverId: channel.serverId } }, select: { role: true },
      });
      if (!member || (channel.server.mode === "CLIENT" && channel.internal && !hasPermission(member.role, "ROOM_VIEW_INTERNAL"))) return notFound();
    } else {
      const conversation = message.conversation;
      if (!conversation || !message.conversationId) return notFound();
      if (conversation.isGroup) {
        const participant = await db.conversationParticipant.findUnique({
          where: { conversationId_userId: { conversationId: message.conversationId, userId } }, select: { userId: true },
        });
        if (!participant) return notFound();
      } else if (conversation.userAId !== userId && conversation.userBId !== userId) return notFound();
    }
    const thumbnail = query.variant === "thumbnail";
    const filePath = attachmentFilePath(thumbnail ? attachment.thumbnailUrl : attachment.url);
    if (!filePath) return notFound();
    // Open first and validate the actual descriptor before reading any bytes.
    // On Linux pin the directory too, so a renamed parent cannot redirect the open.
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    let handle;
    let size: number;
    try {
      const parent = path.dirname(filePath);
      const dir = process.platform === "linux" ? await open(parent, flags | fsConstants.O_DIRECTORY) : null;
      try {
        const target = dir ? path.join("/proc/self/fd", String(dir.fd), path.basename(filePath)) : filePath;
        handle = await open(target, flags);
        const file = await handle.stat({ bigint: true });
        const entry = await lstat(target, { bigint: true });
        const directory = await lstat(parent, { bigint: true });
        const pinned = await dir?.stat({ bigint: true });
        size = Number(file.size);
        if (!directory.isDirectory() || (pinned && (directory.dev !== pinned.dev || directory.ino !== pinned.ino)) ||
            !entry.isFile() || !file.isFile() || entry.nlink !== 1n || file.nlink !== 1n ||
            file.dev !== entry.dev || file.ino !== entry.ino || !Number.isSafeInteger(size)) {
          await handle.close();
          return notFound();
        }
      } finally { await dir?.close(); }
    } catch {
      await handle?.close().catch(() => undefined);
      return notFound();
    }
    try {
      const rangeHeader = req.method === "GET" ? req.headers.range : undefined;
      const range = rangeHeader ? parseRange(rangeHeader, size) : null;
      reply.header("Accept-Ranges", "bytes");
      if (rangeHeader && !range) {
        await handle.close();
        return reply.header("Content-Range", `bytes */${size}`).status(416).send();
      }
      let mime = thumbnail ? "image/webp" : attachment.mimeType;
      // Older uploads may retain the source MIME after Sharp converts the file
      // to JPEG. Read only the signature at a fixed offset; ranged streams
      // must still start at the exact requested byte.
      if (!thumbnail && ["image/heic", "image/heif", "image/avif", "image/tiff", "image/bmp"].includes(mime)) {
        const signature = Buffer.alloc(3);
        const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
        if (bytesRead === 3 && signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff) {
          mime = "image/jpeg";
        }
      }
      reply.type(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mime) ? mime : "application/octet-stream");
      if (range) {
        reply.status(206).header("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
        reply.header("Content-Length", String(range.end - range.start + 1));
      } else reply.header("Content-Length", String(size));
      if (req.method === "HEAD" || size === 0) {
        await handle.close();
        return reply.send();
      }
      return reply.send(handle.createReadStream({ ...(range ?? {}), autoClose: true }));
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }
}
