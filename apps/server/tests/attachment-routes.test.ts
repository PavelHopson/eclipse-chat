import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  channel: vi.fn(), member: vi.fn(), user: vi.fn(), root: vi.fn(),
  createMessage: vi.fn(), deleteMessage: vi.fn(), count: vi.fn(),
  createAttachment: vi.fn(), updateAttachment: vi.fn(),
  conversation: vi.fn(), bump: vi.fn(), emitBump: vi.fn(), notify: vi.fn(), transcribe: vi.fn(), tx: vi.fn(), query: vi.fn(), server: vi.fn(), participant: vi.fn(),
}));
vi.mock("../src/db.js", () => ({ db: {
  $transaction: m.tx,
  channel: { findUnique: m.channel }, member: { findUnique: m.member }, user: { findUnique: m.user },
  message: { findUnique: m.root, create: m.createMessage, delete: m.deleteMessage, count: m.count },
  attachment: { create: m.createAttachment, update: m.updateAttachment },
  directConversation: { findUnique: m.conversation, updateMany: m.bump },
} }));
vi.mock("../src/auth/requireJwt.js", () => ({
  getUserId: (request: FastifyRequest) => request.headers["x-test-user"] ?? null,
  requireJwt: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.headers["x-test-user"]) return reply.code(401).send({ error: "Unauthorized" });
  },
}));
vi.mock("../src/lib/serverGating.js", () => ({ ensureServerActive: vi.fn(async () => true) }));
vi.mock("../src/lib/userView.js", () => ({ serializeUser: (user: unknown) => user, userDisplayName: () => "Test user" }));
vi.mock("../src/realtime.js", () => ({
  emitMessageOnChannel: vi.fn(), emitActionItemCreated: vi.fn(), emitThreadReplyNew: vi.fn(), emitThreadMetaUpdate: vi.fn(),
  emitDmConversationBumped: m.emitBump, emitDmMessageDeleted: vi.fn(), emitDmMessageNew: vi.fn(), emitDmMessageUpdated: vi.fn(),
  emitAttachmentTranscriptUpdated: vi.fn(),
}));
vi.mock("../src/ai/transcribe.js", () => ({
  isTranscribableMime: (type: string) => type === "audio/wav", transcribeAudio: m.transcribe,
}));
vi.mock("../src/ai/assistant.js", () => ({ maybeAutoRespond: vi.fn(), maybeReplyToMention: vi.fn() }));
vi.mock("../src/ai/embedSync.js", () => ({ scheduleEmbed: vi.fn() }));
vi.mock("../src/automation.js", () => ({ scheduleAutomation: vi.fn() }));
vi.mock("../src/bots/webhooks.js", () => ({ fireMessageCreatedWebhooks: vi.fn() }));
vi.mock("../src/lib/mentions.js", () => ({ extractMentionTokens: () => [], resolveMentions: vi.fn() }));
vi.mock("../src/lib/webPush.js", () => ({ notifyUsers: m.notify }));
vi.mock("../src/routes/integrations.js", () => ({ fireTelegramOutgoing: vi.fn() }));
vi.mock("../src/actionItems.js", () => ({ actionItemInclude: {}, serializeActionItem: vi.fn() }));

import { registerChannelRoutes } from "../src/routes/channels.js";
import { registerDmRoutes } from "../src/routes/dm.js";
import { registerThreadRoutes } from "../src/routes/threads.js";

const user = { id: "user", displayName: "Test user", avatar: null, botProfile: null, email: "test@example.test" };
const audio = { filename: "sample.wav", mimeType: "audio/wav", dataBase64: Buffer.from("RIFF0000WAVEtest").toString("base64") };
const bad = { filename: "bad.png", mimeType: "image/png", dataBase64: Buffer.from("not a png").toString("base64") };
const routes = [
  { name: "channel", url: "/api/channels/channel/messages" },
  { name: "dm", url: "/api/dm/conversations/conversation/messages" },
  { name: "thread", url: "/api/messages/root/thread" },
];
let root: string;
let app: ReturnType<typeof Fastify>;
const oldUploads = process.env.UPLOADS_DIR;

beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ec-route-attachment-"));
  process.env.UPLOADS_DIR = root;
  await fs.mkdir(path.join(root, "attachments"));
  await fs.writeFile(path.join(root, "attachments", "unrelated.txt"), "keep");
  m.channel.mockResolvedValue({ id: "channel", serverId: "server", type: "TEXT", messageTtlSeconds: null, internal: false, server: {mode:"ENGINEERING"} });
  m.member.mockResolvedValue({ id: "membership", role: "MEMBER" });
  m.user.mockResolvedValue(user);
  m.root.mockResolvedValue({ id: "root", channelId: "channel", deletedAt: null, parentMessageId: null });
  m.count.mockResolvedValue(1);
  m.conversation.mockResolvedValue({ id: "conversation", userAId: "user", userBId: "other", isGroup: false, createdByUserId: null, participants: [] });
  m.bump.mockResolvedValue({ count: 1 });
  m.query.mockResolvedValue([]); m.server.mockResolvedValue({suspendedAt:null,mode:"ENGINEERING"}); m.participant.mockResolvedValue({userId:"user"});
  m.tx.mockImplementation(async callback => callback({ $queryRaw:m.query, server:{findUnique:m.server}, channel:{findUnique:m.channel}, member:{findUnique:m.member}, message:{findUnique:m.root,create:m.createMessage}, attachment:{create:m.createAttachment}, directConversation:{findUnique:m.conversation,updateMany:m.bump}, conversationParticipant:{findUnique:m.participant} }));
  m.createMessage.mockImplementation(async ({ data }) => ({ id: "new-message", createdAt: new Date(), expiresAt: null, user, ...data }));
  m.deleteMessage.mockResolvedValue({ id: "new-message" });
  m.createAttachment.mockImplementation(async ({ data }) => ({ id: `a${data.position}`, ...data }));
  m.updateAttachment.mockResolvedValue({});
  m.transcribe.mockResolvedValue({ status: "NONE" });
  app = Fastify({ logger: false });
  await registerChannelRoutes(app);
  await registerDmRoutes(app);
  await registerThreadRoutes(app);
});
afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
  if (oldUploads === undefined) delete process.env.UPLOADS_DIR; else process.env.UPLOADS_DIR = oldUploads;
  await fs.rm(root, { recursive: true, force: true });
});

describe.each(routes)("$name attachment send", ({ name, url }) => {
  it("cleans the first file if the second input fails, and does not transcribe", async () => {
    const response = await app.inject({ method: "POST", url, headers: { "x-test-user": "user" }, payload: { content: "test", attachments: [audio, bad] } });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain(root);
    expect(m.deleteMessage).not.toHaveBeenCalled();
    expect(m.createMessage).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(root, "attachments"))).toEqual(["unrelated.txt"]);
    expect(m.transcribe).not.toHaveBeenCalled();
    if (name === "dm") expect(m.bump).not.toHaveBeenCalled();
  });

  it("cleans both files if the second DB insert fails", async () => {
    m.createAttachment.mockImplementationOnce(async ({ data }) => ({ id: "a0", ...data })).mockRejectedValueOnce(Error("private database path"));
    const response = await app.inject({ method: "POST", url, headers: { "x-test-user": "user" }, payload: { content: "test", attachments: [audio, audio] } });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("private database path");
    expect(await fs.readdir(path.join(root, "attachments"))).toEqual(["unrelated.txt"]);
    expect(m.transcribe).not.toHaveBeenCalled();
  });

  it("retains files if the commit outcome is unknown", async () => {
    m.tx.mockImplementationOnce(async callback => { await callback({ $queryRaw:m.query, server:{findUnique:m.server}, channel:{findUnique:m.channel}, member:{findUnique:m.member}, message:{findUnique:m.root,create:m.createMessage}, attachment:{create:m.createAttachment}, directConversation:{findUnique:m.conversation,updateMany:m.bump}, conversationParticipant:{findUnique:m.participant} }); throw Error("unknown commit"); });
    const response = await app.inject({ method: "POST", url, headers: { "x-test-user": "user" }, payload: { content: "test", attachments: [audio] } });
    expect(response.statusCode).toBe(500);
    expect(await fs.readdir(path.join(root, "attachments"))).toHaveLength(2);
    expect(m.transcribe).not.toHaveBeenCalled();
  });

  it("protects unauthenticated and non-member sends before creating files", async () => {
    const anonymous = await app.inject({ method: "POST", url, payload: { content: "test", attachments: [audio] } });
    expect(anonymous.statusCode).toBe(401);
    if (name === "dm") m.conversation.mockResolvedValueOnce({ id: "conversation", userAId: "other", userBId: null, isGroup: false, createdByUserId: null, participants: [] });
    else m.member.mockResolvedValueOnce(null);
    const outsider = await app.inject({ method: "POST", url, headers: { "x-test-user": "outsider" }, payload: { content: "test", attachments: [audio] } });
    expect(outsider.statusCode).toBe(403);
    expect(m.createMessage).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(root, "attachments"))).toEqual(["unrelated.txt"]);
  });

  it("rejects access revoked between preflight and transaction and removes staged files", async () => {
    if (name === "dm") m.conversation.mockResolvedValueOnce({ id:"conversation", userAId:"user", userBId:"other", isGroup:false, createdByUserId:null, participants:[] }).mockResolvedValueOnce({ isGroup:false, userAId:"other", userBId:null });
    else m.member.mockResolvedValueOnce({id:"member",role:"MEMBER"}).mockResolvedValueOnce(null);
    const response = await app.inject({ method:"POST", url, headers:{"x-test-user":"user"}, payload:{content:"test",attachments:[audio]} });
    expect(response.statusCode).toBe(403); expect(m.createMessage).not.toHaveBeenCalled(); expect(m.transcribe).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(root,"attachments"))).toEqual(["unrelated.txt"]);
  });

  it("sends a valid attachment and transcribes only after row creation", async () => {
    const response = await app.inject({ method: "POST", url, headers: { "x-test-user": "user" }, payload: { content: "test", attachments: [audio] } });
    expect(response.statusCode).toBe(200);
    expect(await fs.readdir(path.join(root, "attachments"))).toHaveLength(2);
    await vi.waitFor(() => expect(m.transcribe).toHaveBeenCalledTimes(1));
    expect(m.createAttachment.mock.invocationCallOrder[0]).toBeLessThan(m.transcribe.mock.invocationCallOrder[0]);
  });
});

it("does not bump DM backwards when an older send finishes after a newer one", async () => {
  m.bump.mockResolvedValueOnce({ count: 0 });
  const response = await app.inject({ method: "POST", url: "/api/dm/conversations/conversation/messages", headers: { "x-test-user": "user" }, payload: { content: "test", attachments: [audio] } });
  expect(response.statusCode).toBe(200);
  expect(m.bump).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ lastMessageAt: { lte: expect.any(Date) } }) }));
  expect(m.emitBump).not.toHaveBeenCalled();
});

it("uses current group members for bump and push after staging", async () => {
  const group = (ids: string[]) => ({ id:"conversation", isGroup:true, userAId:null, userBId:null, createdByUserId:"user", participants:ids.map(userId => ({userId})) });
  m.conversation.mockResolvedValueOnce(group(["user","kept","removed"]))
    .mockResolvedValueOnce(group(["user","kept","removed"]))
    .mockResolvedValueOnce(group(["user","kept"]));
  const response = await app.inject({ method:"POST", url:"/api/dm/conversations/conversation/messages", headers:{"x-test-user":"user"}, payload:{content:"test",attachments:[audio]} });
  expect(response.statusCode).toBe(200);
  expect(m.emitBump.mock.calls.map(call => call[0])).toEqual(["user","kept"]);
  expect(m.notify).toHaveBeenCalledTimes(1);
  expect(m.notify.mock.calls[0][0]).toEqual(["kept"]);
});

it("keeps a committed send successful and skips notifications if member refresh fails", async () => {
  m.conversation.mockResolvedValueOnce({id:"conversation",userAId:"user",userBId:"other",isGroup:false,createdByUserId:null,participants:[]})
    .mockResolvedValueOnce({isGroup:false,userAId:"user",userBId:"other"})
    .mockRejectedValueOnce(Error("private connection info"));
  const response = await app.inject({ method:"POST", url:"/api/dm/conversations/conversation/messages", headers:{"x-test-user":"user"}, payload:{content:"test",attachments:[audio]} });
  expect(response.statusCode).toBe(200); expect(response.body).not.toContain("private");
  expect(m.createMessage).toHaveBeenCalledTimes(1); expect(m.emitBump).not.toHaveBeenCalled(); expect(m.notify).not.toHaveBeenCalled();
});

describe.each(routes.filter(route => route.name !== "dm"))("$name internal CLIENT permissions", ({url}) => {
  const clientChannel = {id:"channel",serverId:"server",type:"TEXT",messageTtlSeconds:null,internal:true,server:{mode:"CLIENT"}};
  it("rejects GUEST before preparing files", async () => {
    m.channel.mockResolvedValue(clientChannel); m.member.mockResolvedValue({id:"membership",role:"GUEST"});
    const response = await app.inject({method:"POST",url,headers:{"x-test-user":"user"},payload:{content:"test",attachments:[audio]}});
    expect(response.statusCode).toBe(404); expect(m.tx).not.toHaveBeenCalled(); expect(await fs.readdir(path.join(root,"attachments"))).toEqual(["unrelated.txt"]);
  });
  it("allows ADMIN", async () => {
    m.channel.mockResolvedValue(clientChannel); m.server.mockResolvedValue({suspendedAt:null,mode:"CLIENT"}); m.member.mockResolvedValue({id:"membership",role:"ADMIN"});
    const response = await app.inject({method:"POST",url,headers:{"x-test-user":"user"},payload:{content:"test",attachments:[audio]}});
    expect(response.statusCode).toBe(200); expect(m.createMessage).toHaveBeenCalledOnce();
  });
  it("rejects after ADMIN is demoted during staging", async () => {
    m.channel.mockResolvedValue(clientChannel); m.server.mockResolvedValue({suspendedAt:null,mode:"CLIENT"});
    m.member.mockResolvedValueOnce({id:"membership",role:"ADMIN"}).mockResolvedValueOnce({id:"membership",role:"GUEST"});
    const response = await app.inject({method:"POST",url,headers:{"x-test-user":"user"},payload:{content:"test",attachments:[audio]}});
    expect(response.statusCode).toBe(403); expect(m.createMessage).not.toHaveBeenCalled(); expect(await fs.readdir(path.join(root,"attachments"))).toEqual(["unrelated.txt"]);
  });
});
