import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  attachment: vi.fn(),
  member: vi.fn(),
  chat: vi.fn(),
}));

vi.mock("../db.js", () => ({
  db: {
    user: { findUnique: async () => ({ bannedAt: null, deletedAt: null }) },
    attachment: { findUnique: mocks.attachment },
    member: { findUnique: mocks.member },
  },
}));
vi.mock("../auth/requireJwt.js", () => ({
  getUserId: (request: FastifyRequest) => request.headers["x-test-user"] ?? null,
  requireJwt: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.headers["x-test-user"]) return reply.code(401).send({ error: "Unauthorized" });
  },
}));
vi.mock("../ai/provider.js", () => ({
  AINotConfiguredError: class AINotConfiguredError extends Error {},
  chat: mocks.chat,
}));
vi.mock("../actionItems.js", () => ({
  actionItemInclude: {},
  serializeActionItem: (value: unknown) => value,
}));
vi.mock("../realtime.js", () => ({ emitActionItemCreated: vi.fn() }));

import { registerAttachmentRoutes } from "./attachments.js";

const baseAttachment = {
  id: "attachment-1",
  mimeType: "audio/webm",
  transcript: "Достаточно длинная расшифровка для проверки прав доступа.",
  transcriptStatus: "READY",
  message: {
    id: "message-1",
    channelId: "channel-1",
    channel: {
      id: "channel-1",
      serverId: "server-1",
      internal: false,
      server: { mode: "ENGINEERING" },
    },
  },
};

async function request(userId: string | null = "user-1") {
  const app = Fastify({ logger: false });
  await registerAttachmentRoutes(app);
  try {
    return await app.inject({
      method: "POST",
      url: "/api/attachments/attachment-1/extract-actions",
      headers: userId ? { "x-test-user": userId } : undefined,
    });
  } finally {
    await app.close();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.attachment.mockResolvedValue(baseAttachment);
  mocks.member.mockResolvedValue({ id: "member-1", role: "MEMBER" });
  mocks.chat.mockResolvedValue({ text: "[]" });
});

describe("POST /api/attachments/:id/extract-actions authorization", () => {
  it("requires authentication before reading the attachment", async () => {
    expect((await request(null)).statusCode).toBe(401);
    expect(mocks.attachment).not.toHaveBeenCalled();
  });

  it("rejects a non-member before AI processing", async () => {
    mocks.member.mockResolvedValue(null);
    expect((await request()).statusCode).toBe(404);
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it("hides internal CLIENT attachments from members without room visibility", async () => {
    mocks.attachment.mockResolvedValue({
      ...baseAttachment,
      message: {
        ...baseAttachment.message,
        channel: { ...baseAttachment.message.channel, internal: true, server: { mode: "CLIENT" } },
      },
    });
    mocks.member.mockResolvedValue({ id: "member-1", role: "CLIENT" });
    const response = await request();
    expect(response.statusCode).toBe(404);
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it("requires task creation permission before sending transcript to AI", async () => {
    mocks.member.mockResolvedValue({ id: "member-1", role: "VIEWER" });
    const response = await request();
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Attachment not found" });
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it("does not distinguish a missing attachment from inaccessible content", async () => {
    mocks.attachment.mockResolvedValue(null);
    const response = await request();
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Attachment not found" });
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(mocks.chat).not.toHaveBeenCalled();
  });
});
