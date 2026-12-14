import { createServer, type Server as HttpServer } from "node:http";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Server } from "socket.io";
import { io as makeClient, type Socket as ClientSocket } from "socket.io-client";

const control = vi.hoisted(() => ({
  enabled: true,
  verify: vi.fn(async (_claims: unknown): Promise<string> => "ok"),
}));
vi.mock("./protocolGate.js", () => ({
  isAuthProtocolV2Required: () => control.enabled,
  verifySessionClaims: control.verify,
}));
vi.mock("../db.js", () => ({
  db: { user: { findUnique: vi.fn(async () => ({ bannedAt: null, deletedAt: null })) } },
}));

import { registerSocketAuth, waitForSocketAuth } from "./socketAuth.js";
import { disconnectSession, disconnectUserSockets, setSocketIO } from "../realtime.js";

const secret = "socket-gate-test-secret-only";
let http: HttpServer;
let server: Server;
let base: string;
let clients: ClientSocket[];

function token(sessionId: string, extra: Record<string, unknown> = {}) {
  return jwt.sign({ sub: "synthetic-user", sid: sessionId, authProtocol: 2, ...extra }, secret, { expiresIn: 60 });
}

function connect(tokenValue?: string, protocol?: number): ClientSocket {
  const client = makeClient(base, {
    transports: ["websocket"],
    forceNew: true,
    reconnection: false,
    timeout: 2000,
    auth: { ...(tokenValue === undefined ? {} : { token: tokenValue }), ...(protocol === undefined ? {} : { protocol }) },
  });
  clients.push(client);
  return client;
}

function once(socket: ClientSocket, event: string): Promise<[any]> {
  return new Promise((resolve) => socket.once(event, (value: unknown) => resolve([value])));
}
function until<T>(promise: Promise<T>, ms = 2500): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("socket test timeout")), ms))]);
}

beforeEach(async () => {
  control.enabled = true;
  control.verify.mockReset();
  control.verify.mockImplementation(async () => "ok");
  clients = [];
  http = createServer();
  server = new Server(http, { transports: ["websocket"] });
  setSocketIO(server);
  registerSocketAuth(server, secret);
  server.on("connection", async (socket) => {
    const ready = waitForSocketAuth(socket);
    if (ready && !(await ready)) return;
    if (!socket.connected) return;
    if (socket.data.userId) await socket.join(`user:${socket.data.userId}`);
    socket.emit("test:ready", { userId: socket.data.userId, sessionId: socket.data.sessionId ?? null });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("test server unavailable");
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  for (const client of clients) client.disconnect();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (http.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
});

describe("socket authentication with optional protocol gate", () => {
  it("preserves anonymous legacy connections when the gate is disabled", async () => {
    control.enabled = false;
    const client = connect();
    const [data] = await until(once(client, "test:ready"));
    expect(data).toEqual({ userId: null, sessionId: null });
    expect(control.verify).not.toHaveBeenCalled();
  });

  it("rejects absent, legacy, invalid and unavailable authentication without anonymous fallback", async () => {
    const missing = connect();
    const [missingError] = await until(once(missing, "connect_error"));
    expect(missingError.data).toEqual({ code: "CLIENT_UPDATE_REQUIRED" });

    control.verify.mockResolvedValueOnce("client_update_required");
    const legacy = connect(token("legacy"));
    const [legacyError] = await until(once(legacy, "connect_error"));
    expect(legacyError.data).toEqual({ code: "CLIENT_UPDATE_REQUIRED" });

    const invalid = connect("synthetic-invalid-token");
    const [invalidError] = await until(once(invalid, "connect_error"));
    expect(invalidError.data).toEqual({ code: "UNAUTHORIZED" });

    control.verify.mockResolvedValueOnce("unavailable");
    const unavailable = connect(token("unavailable"));
    const [unavailableError] = await until(once(unavailable, "connect_error"));
    expect(unavailableError.data).toEqual({ code: "AUTH_UNAVAILABLE" });
  });

  it("distinguishes an upgraded client with a legacy session and a signed expired token", async () => {
    control.verify.mockResolvedValueOnce("client_update_required");
    const upgrade = connect(token("session-old"), 2);
    expect((await until(once(upgrade, "connect_error")))[0].data).toEqual({ code: "SESSION_UPGRADE_REQUIRED" });

    const expiredToken = jwt.sign({ sub: "synthetic-user", sid: "session-expired", authProtocol: 2, exp: Math.floor(Date.now() / 1000) - 5 }, secret);
    const expired = connect(expiredToken, 2);
    expect((await until(once(expired, "connect_error")))[0].data).toEqual({ code: "TOKEN_EXPIRED" });
  });

  it("disconnects all sessions of one user without disturbing another user", async () => {
    const a = connect(token("session-a"));
    const b = connect(token("session-b"));
    const other = connect(token("session-other", { sub: "other-user" }));
    await Promise.all([until(once(a, "test:ready")), until(once(b, "test:ready")), until(once(other, "test:ready"))]);
    const goneA = until(once(a, "disconnect"));
    const goneB = until(once(b, "disconnect"));
    disconnectUserSockets("synthetic-user");
    await Promise.all([goneA, goneB]);
    expect(a.connected).toBe(false);
    expect(b.connected).toBe(false);
    expect(other.connected).toBe(true);
  });
  it("classifies a token that expires during the database check as expired", async () => {
    const valid = token("session-expiring");
    const future = Date.now() + 61_000;
    control.verify.mockImplementationOnce(async () => {
      vi.spyOn(Date, "now").mockReturnValue(future);
      return "ok";
    });
    try {
      const client = connect(valid, 2);
      expect((await until(once(client, "connect_error")))[0].data).toEqual({ code: "TOKEN_EXPIRED" });
    } finally {
      vi.restoreAllMocks();
    }
  });
  it("authorizes a current session only after room join and a second check", async () => {
    const client = connect(token("session-a"));
    const [data] = await until(once(client, "test:ready"));
    expect(data).toEqual({ userId: "synthetic-user", sessionId: "session-a" });
    expect(control.verify).toHaveBeenCalledTimes(2);
  });

  it("disconnects the revoked session and keeps a different session of the same user", async () => {
    const a = connect(token("session-a"));
    const b = connect(token("session-b"));
    await Promise.all([until(once(a, "test:ready")), until(once(b, "test:ready"))]);
    const disconnected = until(once(a, "disconnect"));
    disconnectSession("session-a");
    await disconnected;
    const received = until(once(b, "test:private"));
    server.to("user:synthetic-user").emit("test:private", "synthetic");
    expect((await received)[0]).toBe("synthetic");
    expect(a.connected).toBe(false);
    expect(b.connected).toBe(true);
  });

  it("expires a socket at access-token expiry and allows a refreshed session to reconnect", async () => {
    const soon = jwt.sign({ sub: "synthetic-user", sid: "session-a", authProtocol: 2 }, secret, { expiresIn: 2 });
    const first = connect(soon);
    await until(once(first, "test:ready"));
    const expired = until(once(first, "auth:expired"), 6000);
    const disconnected = until(once(first, "disconnect"), 6000);
    await expired;
    await disconnected;
    const second = connect(token("session-a"));
    expect((await until(once(second, "test:ready")))[0]).toEqual({ userId: "synthetic-user", sessionId: "session-a" });
    expect(first.connected).toBe(false);
  });

  it("does not allow reconnect after a revoked session expires", async () => {
    const soon = jwt.sign({ sub: "synthetic-user", sid: "session-a", authProtocol: 2 }, secret, { expiresIn: 2 });
    const first = connect(soon);
    await until(once(first, "test:ready"));
    const expired = until(once(first, "auth:expired"), 6000);
    const disconnected = until(once(first, "disconnect"), 6000);
    await expired;
    await disconnected;
    control.verify.mockResolvedValueOnce("unauthorized");
    const retry = connect(token("session-a"));
    expect((await until(once(retry, "connect_error")))[0].data).toEqual({ code: "UNAUTHORIZED" });
    expect(first.connected).toBe(false);
  });
  it("fails closed if a session is revoked between handshake and user-room subscription", async () => {
    let reached: (() => void) | undefined;
    const reachedSecondCheck = new Promise<void>((resolve) => { reached = resolve; });
    let resume: (() => void) | undefined;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let calls = 0;
    control.verify.mockImplementation(async () => {
      if (++calls === 2) { reached?.(); await paused; return "unauthorized"; }
      return "ok";
    });
    const client = connect(token("session-race"));
    const disconnected = until(once(client, "disconnect"));
    let ready = false;
    client.on("test:ready", () => { ready = true; });
    await until(reachedSecondCheck);
    disconnectSession("session-race");
    resume?.();
    await disconnected;
    expect(ready).toBe(false);
    expect(server.sockets.adapter.rooms.has("user:synthetic-user")).toBe(false);
  });
});