import Fastify, { type FastifyInstance } from "fastify";
import fastifyJwt from "@fastify/jwt";
import { createServer, type Server as HttpServer } from "node:http";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Server } from "socket.io";
import { io as makeClient, type Socket as ClientSocket } from "socket.io-client";

const fake = vi.hoisted(() => ({
  phase: "idle",
  failTransaction: false,
  userFind: vi.fn(),
  userUpdate: vi.fn(),
  refreshFind: vi.fn(),
  refreshDelete: vi.fn(),
  auditCreate: vi.fn(async () => ({})),
  transaction: vi.fn(),
}));
vi.mock("../src/db.js", () => ({
  db: {
    user: { findUnique: fake.userFind, update: fake.userUpdate },
    refreshToken: { findUnique: fake.refreshFind, deleteMany: fake.refreshDelete },
    auditLog: { create: fake.auditCreate },
    $transaction: fake.transaction,
  },
}));

import { registerPlatformRoutes } from "../src/routes/platform.js";
import { registerSocketAuth, waitForSocketAuth } from "../src/auth/socketAuth.js";
import { setSocketIO } from "../src/realtime.js";

const secret = "synthetic-platform-socket-test-secret";
const owner = { id: "owner", isPlatformOwner: true, bannedAt: null, deletedAt: null };
const user = { id: "target", isPlatformOwner: false, bannedAt: null, deletedAt: null };
const fullUser = {
  ...user, email: "synthetic@example.invalid", displayName: "Target", avatar: null,
  createdAt: new Date("2025-01-01T00:00:00Z"), twoFactorEnabled: false,
  passwordRecoveryCodes: null, failedLoginAttempts: 0, lockoutUntil: null,
  bannedReason: null, bannedByUserId: null, bannedBy: null,
  deletedReason: null, deletedByUserId: null, deletedBy: null,
};
let app: FastifyInstance;
let http: HttpServer;
let io: Server;
let base: string;
let sockets: ClientSocket[];

function once(socket: ClientSocket, event: string): Promise<[any]> {
  return new Promise(resolve => socket.once(event, (value: unknown) => resolve([value])));
}
function until<T>(promise: Promise<T>, ms = 2500): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("socket test timeout")), ms))]);
}
function connect(userId: string, sid: string): ClientSocket {
  const access = jwt.sign({ sub: userId, email: "synthetic@example.invalid", sid, authProtocol: 2 }, secret, { expiresIn: 60 });
  const socket = makeClient(base, { transports: ["websocket"], reconnection: false, forceNew: true, auth: { token: access, protocol: 2 } });
  sockets.push(socket);
  return socket;
}

beforeEach(async () => {
  vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
  fake.phase = "idle";
  fake.failTransaction = false;
  fake.userFind.mockReset().mockImplementation(async ({ where }: { where: { id: string } }) => where.id === "owner" ? owner : where.id === "target" ? user : { ...user, id: where.id });
  fake.userUpdate.mockReset().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...fullUser, ...data }));
  fake.refreshFind.mockReset().mockImplementation(async ({ where }: { where: { id: string } }) => ({
    userId: where.id === "owner-session" ? "owner" : where.id.startsWith("other") ? "other" : "target",
    expiresAt: new Date(Date.now() + 60_000),
    user: { bannedAt: null, deletedAt: null },
  }));
  fake.refreshDelete.mockReset().mockResolvedValue({ count: 2 });
  fake.auditCreate.mockClear();
  fake.transaction.mockReset().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
    fake.phase = "inside";
    try {
      const result = await fn({ user: { update: fake.userUpdate }, refreshToken: { deleteMany: fake.refreshDelete } });
      if (fake.failTransaction) throw new Error("synthetic failed transaction");
      fake.phase = "committed";
      return result;
    } catch (error) {
      fake.phase = "rolled-back";
      throw error;
    }
  });
  app = Fastify();
  await app.register(fastifyJwt, { secret });
  await registerPlatformRoutes(app);
  await app.ready();
  http = createServer();
  io = new Server(http, { transports: ["websocket"] });
  setSocketIO(io);
  registerSocketAuth(io, secret);
  io.on("connection", async socket => {
    const ready = waitForSocketAuth(socket);
    if (ready && !(await ready)) return;
    if (!socket.connected) return;
    if (socket.data.userId) await socket.join(`user:${socket.data.userId}`);
    socket.emit("test:ready");
  });
  sockets = [];
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("test server unavailable");
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  for (const socket of sockets) socket.disconnect();
  await new Promise<void>(resolve => io.close(() => resolve()));
  if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
  await app.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("platform revocation and socket delivery", () => {
  it.each(["ban", "reset-password", "delete"])("%s disconnects the target after commit through the configured adapter", async action => {
    const a = connect("target", "target-session-a");
    const b = connect("target", "target-session-b");
    const other = connect("other", "other-session");
    await Promise.all([until(once(a, "test:ready")), until(once(b, "test:ready")), until(once(other, "test:ready"))]);
    const goneA = until(once(a, "disconnect"));
    const goneB = until(once(b, "disconnect"));
    const originalIn = io.in.bind(io);
    const adapterRooms: string[] = [];
    vi.spyOn(io, "in").mockImplementation((room) => {
      expect(fake.phase).toBe("committed");
      adapterRooms.push(String(room));
      return originalIn(room);
    });
    const token = jwt.sign({ sub: "owner", email: "owner@example.invalid", sid: "owner-session", authProtocol: 2 }, secret, { expiresIn: 60 });
    const response = await app.inject({
      method: "POST", url: `/api/platform/users/target/${action}`,
      headers: { authorization: `Bearer ${token}` }, payload: action === "reset-password" ? {} : { reason: "synthetic QA" },
    });
    expect(response.statusCode).toBe(200);
    await Promise.all([goneA, goneB]);
    expect(adapterRooms).toContain("auth:user:target");
    expect(adapterRooms).toContain("user:target");
    expect(other.connected).toBe(true);
    expect(fake.refreshDelete).toHaveBeenCalledWith({ where: { userId: "target" } });
  });

  it("does not disconnect sockets when the transaction fails", async () => {
    const target = connect("target", "target-session-a");
    await until(once(target, "test:ready"));
    fake.failTransaction = true;
    const adapterSpy = vi.spyOn(io, "in");
    const token = jwt.sign({ sub: "owner", email: "owner@example.invalid", sid: "owner-session", authProtocol: 2 }, secret, { expiresIn: 60 });
    const response = await app.inject({
      method: "POST", url: "/api/platform/users/target/ban",
      headers: { authorization: `Bearer ${token}` }, payload: { reason: "synthetic QA" },
    });
    expect(response.statusCode).toBe(500);
    expect(fake.phase).toBe("rolled-back");
    expect(adapterSpy).not.toHaveBeenCalled();
    expect(target.connected).toBe(true);
  });

  it("keeps the former local-only disconnect path when gate is off", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "false");
    const target = connect("target", "target-session-a");
    const other = connect("other", "other-session");
    await Promise.all([until(once(target, "test:ready")), until(once(other, "test:ready"))]);
    const gone = until(once(target, "disconnect"));
    const adapterSpy = vi.spyOn(io, "in");
    const token = jwt.sign({ sub: "owner", email: "owner@example.invalid", sid: "owner-session", authProtocol: 2 }, secret, { expiresIn: 60 });
    const response = await app.inject({
      method: "POST", url: "/api/platform/users/target/ban",
      headers: { authorization: `Bearer ${token}` }, payload: { reason: "synthetic QA" },
    });
    expect(response.statusCode).toBe(200);
    await gone;
    expect(adapterSpy).not.toHaveBeenCalled();
    expect(other.connected).toBe(true);
  });
});