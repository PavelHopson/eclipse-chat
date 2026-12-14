import Fastify from "fastify";
import fastifyJwt from "@fastify/jwt";
import bcrypt from "bcryptjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(), findFirst: vi.fn(), createUser: vi.fn(), lookup: vi.fn(),
  findRefresh: vi.fn(), rotateRefresh: vi.fn(), storeRefresh: vi.fn(),
  deleteMany: vi.fn(), createQr: vi.fn(),
}));
vi.mock("../db.js", () => ({ db: {
  user: { findUnique: mocks.findUser, findFirst: mocks.findFirst, create: mocks.createUser },
  refreshToken: { findUnique: mocks.lookup },
  qrLoginAttempt: { deleteMany: mocks.deleteMany, create: mocks.createQr },
  auditLog: { create: vi.fn(async () => ({})) },
} }));
vi.mock("./refresh.js", () => ({
  deleteAllUserRefresh: vi.fn(), deleteRefreshByRawForUser: vi.fn(), deleteRefreshBySessionForUser: vi.fn(),
  findValidRefreshTokenRow: mocks.findRefresh, rotateRefreshToken: mocks.rotateRefresh, storeRefreshToken: mocks.storeRefresh,
  makeRefreshTokenPair: () => ({ raw: "synthetic-refresh-value", hash: "synthetic-hash" }),
}));
vi.mock("../security/audit.js", () => ({ recordAudit: vi.fn() }));
vi.mock("../security/loginLockout.js", () => ({ checkLockout: vi.fn(async () => ({ locked: false })), registerFailedLogin: vi.fn(), resetLockout: vi.fn() }));
vi.mock("bcryptjs", () => ({ default: { compare: vi.fn(async () => true), hash: vi.fn(async () => "synthetic-hash") } }));
import { requireJwt } from "./requireJwt.js";
import { registerAuthRoutes } from "../routes/auth.js";
import { registerQrAuthRoutes } from "../routes/qrAuth.js";
import { isAuthProtocolV2Required, verifySessionClaims } from "./protocolGate.js";

let app: ReturnType<typeof Fastify>;
const user = { id: "user-a", email: "a@example.invalid", displayName: "A", avatar: null, bio: null, passwordHash: "hash", twoFactorEnabled: false, twoFactorSecret: null, bannedAt: null, deletedAt: null, createdAt: new Date() };
const live = () => ({ id: "session-a", userId: "user-a", expiresAt: new Date(Date.now() + 60_000), tokenHash: "test-hash", user: { bannedAt: null, deletedAt: null } });
const marker = { "x-eclipse-auth-protocol": "2" };
function token(claim: Record<string, unknown>) { return `Bearer ${app.jwt.sign(claim, { expiresIn: "1m" })}`; }

beforeEach(async () => {
  vi.stubEnv("JWT_SECRET", "synthetic-gate-test-key");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "false");
  mocks.lookup.mockResolvedValue(live());
  mocks.findUser.mockResolvedValue(user);
  mocks.findFirst.mockResolvedValue(user);
  mocks.findRefresh.mockResolvedValue({ id: "session-a", userId: user.id, tokenHash: "test-hash" });
  mocks.rotateRefresh.mockResolvedValue({ id: "session-a", userId: user.id, email: user.email });
  mocks.storeRefresh.mockImplementation(async (_u: unknown, _h: unknown, _m: unknown, id: string) => ({ id, expiresAt: new Date(Date.now()+60_000) }));
  mocks.deleteMany.mockResolvedValue({ count: 0 });
  app = Fastify();
  await app.register(fastifyJwt, { secret: "synthetic-gate-test-key" });
  app.get("/test/private", { onRequest: [requireJwt] }, async () => ({ ok: true }));
  await registerAuthRoutes(app);
  await registerQrAuthRoutes(app);
  await app.ready();
});
afterEach(async () => { await app.close(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

describe("opt-in auth protocol gate: real Fastify routes and JWT", () => {
  it("defaults off and preserves signed legacy requests without database reads", async () => {
    expect(isAuthProtocolV2Required()).toBe(false);
    const res = await app.inject({ method: "GET", url: "/test/private", headers: { authorization: token({ sub: user.id }) } });
    expect(res.statusCode).toBe(200);
    expect(mocks.lookup).not.toHaveBeenCalled();
    const refresh = await app.inject({ method: "POST", url: "/api/auth/refresh", payload: { refreshToken: "synthetic-old-refresh" } });
    expect(refresh.statusCode).toBe(200);
    expect((app.jwt.verify(refresh.json().accessToken) as Record<string, unknown>).authProtocol).toBeUndefined();
  });
  it("fails at startup for invalid gate configuration without mutating sessions", async () => {
    for (const value of ["TRUE", "1", "yes", ""]) {
      vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", value);
      const badApp = Fastify();
      await expect(registerAuthRoutes(badApp)).rejects.toThrow("Invalid AUTH_PROTOCOL_V2_REQUIRED");
      await badApp.close();
    }
    expect(mocks.findRefresh).not.toHaveBeenCalled();
    expect(mocks.rotateRefresh).not.toHaveBeenCalled();
    expect(mocks.storeRefresh).not.toHaveBeenCalled();
  });
  it("requires an explicit marker before login/register/refresh or QR exchange can mutate", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    for (const url of ["/api/auth/login", "/api/auth/register", "/api/auth/refresh", "/api/auth/qr/exchange", "/api/auth/qr/exchange-code"]) {
      const res = await app.inject({ method: "POST", url, payload: {} });
      expect(res.statusCode).toBe(426);
      expect(res.json().code).toBe("CLIENT_UPDATE_REQUIRED");
    }
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.rotateRefresh).not.toHaveBeenCalled();
    expect(mocks.storeRefresh).not.toHaveBeenCalled();
  });
  it("issues v2 claim only for explicit marker and migrates old refresh through CAS", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    const login = await app.inject({ method: "POST", url: "/api/auth/login", headers: marker, payload: { email: user.email, password: "password" } });
    expect(login.statusCode).toBe(200);
    expect((app.jwt.verify(login.json().accessToken) as Record<string, unknown>).authProtocol).toBe(2);
    const refresh = await app.inject({ method: "POST", url: "/api/auth/refresh", headers: marker, payload: { refreshToken: "synthetic-old-refresh" } });
    expect(refresh.statusCode).toBe(200);
    expect((app.jwt.verify(refresh.json().accessToken) as Record<string, unknown>)).toMatchObject({ authProtocol: 2, sid: "session-a", sub: user.id });
    expect(mocks.rotateRefresh).toHaveBeenCalledOnce();
  });
  it("returns 426 to a signed legacy token but 401 for invalid JWT", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    const legacy = await app.inject({ method: "GET", url: "/test/private", headers: { authorization: token({ sub: user.id, sid: "session-a" }) } });
    expect(legacy.statusCode).toBe(426); expect(legacy.json().code).toBe("CLIENT_UPDATE_REQUIRED");
    const upgrade = await app.inject({ method: "GET", url: "/test/private", headers: { ...marker, authorization: token({ sub: user.id, sid: "session-a" }) } });
    expect(upgrade.statusCode).toBe(426); expect(upgrade.json().code).toBe("SESSION_UPGRADE_REQUIRED");
    expect((await app.inject({ method: "GET", url: "/test/private", headers: { authorization: "Bearer invalid" } })).statusCode).toBe(401);
  });
  it("allows only a live v2 session of the token owner and re-checks revocation", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    const headers = { authorization: token({ sub: user.id, sid: "session-a", authProtocol: 2 }) };
    expect((await app.inject({ method: "GET", url: "/test/private", headers })).statusCode).toBe(200);
    mocks.lookup.mockResolvedValueOnce({ ...live(), userId: "other" });
    expect((await app.inject({ method: "GET", url: "/test/private", headers })).statusCode).toBe(401);
    mocks.lookup.mockResolvedValueOnce({ ...live(), expiresAt: new Date(0) });
    expect((await app.inject({ method: "GET", url: "/test/private", headers })).statusCode).toBe(401);
    mocks.lookup.mockResolvedValueOnce({ ...live(), user: { bannedAt: new Date(), deletedAt: null } });
    expect((await app.inject({ method: "GET", url: "/test/private", headers })).statusCode).toBe(401);
    mocks.lookup.mockResolvedValueOnce({ ...live(), user: { bannedAt: null, deletedAt: new Date() } });
    expect((await app.inject({ method: "GET", url: "/test/private", headers })).statusCode).toBe(401);
    mocks.lookup.mockResolvedValueOnce(null);
    expect((await app.inject({ method: "GET", url: "/test/private", headers })).statusCode).toBe(401);
  });
  it("fails closed when database validation is unavailable and does not leak error details", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    mocks.lookup.mockRejectedValueOnce(new Error("synthetic secret database detail"));
    const res = await app.inject({ method: "GET", url: "/test/private", headers: { authorization: token({ sub: user.id, sid: "session-a", authProtocol: 2 }) } });
    expect(res.statusCode).toBe(503); expect(res.json().code).toBe("AUTH_UNAVAILABLE"); expect(res.body).not.toContain("synthetic secret");
  });
  it("does not silently treat a legacy or revoked token as anonymous in QR start", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    const old = await app.inject({ method: "POST", url: "/api/auth/qr/start", headers: { authorization: token({ sub: user.id, sid: "session-a" }) } });
    expect(old.statusCode).toBe(426); expect(old.json().code).toBe("CLIENT_UPDATE_REQUIRED");
    mocks.lookup.mockResolvedValueOnce(null);
    const revoked = await app.inject({ method: "POST", url: "/api/auth/qr/start", headers: { authorization: token({ sub: user.id, sid: "session-a", authProtocol: 2 }) } });
    expect(revoked.statusCode).toBe(401); expect(mocks.createQr).not.toHaveBeenCalled();
  });
  it("rejects absent sid/sub/expiry and unsupported claims", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    expect(await verifySessionClaims({ sub: user.id, sid: "session-a", authProtocol: 2 })).toBe("unauthorized");
    expect(await verifySessionClaims({ sub: user.id, authProtocol: 2, exp: Date.now()/1000+60 })).toBe("unauthorized");
    expect(await verifySessionClaims({ sid: "session-a", authProtocol: 2, exp: Date.now()/1000+60 })).toBe("unauthorized");
    expect(await verifySessionClaims({ sub: user.id, sid: "session-a", authProtocol: 1, exp: Date.now()/1000+60 })).toBe("client_update_required");
  });
});
