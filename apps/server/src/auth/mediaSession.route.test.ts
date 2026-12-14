import Fastify from "fastify";
import fastifyJwt from "@fastify/jwt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rotateRefresh: vi.fn(), deleteBySid: vi.fn(), findRefresh: vi.fn(), storeRefresh: vi.fn(), deleteRefresh: vi.fn(), deleteOne: vi.fn(), user: vi.fn(), lookup: vi.fn(),
}));
vi.mock("../db.js", () => ({ db: { user: { findUnique: mocks.user }, refreshToken: { delete: mocks.deleteOne, findUnique: mocks.lookup }, auditLog: { create: vi.fn(async () => ({})) } } }));
vi.mock("./refresh.js", () => ({
  deleteAllUserRefresh: vi.fn(), rotateRefreshToken: mocks.rotateRefresh, deleteRefreshBySessionForUser: mocks.deleteBySid, deleteRefreshByRawForUser: mocks.deleteRefresh,
  findValidRefreshTokenRow: mocks.findRefresh, storeRefreshToken: mocks.storeRefresh,
  makeRefreshTokenPair: () => ({ raw: "new-refresh-token-123", hash: "new-hash" }),
}));
import { registerAuthRoutes } from "../routes/auth.js";
import { validateMediaSession } from "./mediaSession.js";

let app: ReturnType<typeof Fastify>;
const user = { id: "user-a", email: "a@example.test", displayName: "A", avatar: null, bio: null, createdAt: new Date(), bannedAt: null, deletedAt: null };
function cookieHeader(value: string): string { return value.split(";")[0]; }
function cookies(response: { headers: Record<string, unknown> }): string[] {
  const header = response.headers["set-cookie"];
  return Array.isArray(header) ? header.map(String) : header ? [String(header)] : [];
}

beforeEach(async () => {
  vi.stubEnv("JWT_SECRET", "isolated-route-test-key");
  vi.stubEnv("PUBLIC_WEB_ORIGIN", "https://example.test/eclipse-chat/");
  vi.stubEnv("NODE_ENV", "test");
  mocks.findRefresh.mockResolvedValue({ id: "session-a", userId: "user-a", tokenHash: "test-hash" });
  mocks.storeRefresh.mockResolvedValue({ id: "session-new", expiresAt: new Date(Date.now() + 60_000) });
  mocks.deleteRefresh.mockResolvedValue(1);
  mocks.deleteBySid.mockResolvedValue(1);
  mocks.rotateRefresh.mockResolvedValue({ id: "session-a", userId: "user-a", email: "a@example.test" });
  mocks.deleteOne.mockResolvedValue({ id: "session-a" });
  mocks.user.mockResolvedValue(user);
  mocks.lookup.mockResolvedValue({ id: "session-a", userId: "user-a", tokenHash: "test-hash", expiresAt: new Date(Date.now() + 60_000), user: { bannedAt: null, deletedAt: null } });
  app = Fastify();
  await app.register(fastifyJwt, { secret: "isolated-route-test-key" });
  await registerAuthRoutes(app);
  await app.ready();
});
afterEach(async () => { await app.close(); vi.clearAllMocks(); vi.unstubAllEnvs(); });

function bearer(id = "user-a") { return `Bearer ${app.jwt.sign({ sub: id, email: "a@example.test" })}`; }

describe("media session real HTTP routes", () => {
  it("refuses invalid cookie path before registering routes or mutating sessions", async () => {
    vi.stubEnv("MEDIA_COOKIE_PATH", "/");
    const badApp = Fastify();
    await expect(registerAuthRoutes(badApp)).rejects.toThrow("Invalid MEDIA_COOKIE_PATH");
    expect(mocks.storeRefresh).not.toHaveBeenCalled();
    expect(mocks.findRefresh).not.toHaveBeenCalled();
    expect(mocks.deleteOne).not.toHaveBeenCalled();
    expect(mocks.deleteRefresh).not.toHaveBeenCalled();
    await badApp.close();
  });
  it("bootstraps with actual bearer verification, same-user refresh and allowed origin", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: { origin: "https://example.test", authorization: bearer() }, payload: { refreshToken: "valid-refresh-token" } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.json().mediaSessionId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(cookies(res)).toHaveLength(1);
    expect(await validateMediaSession(cookieHeader(cookies(res)[0]), res.json().mediaSessionId)).toEqual({ userId: "user-a", sessionId: "session-a" });
  });
  it("rejects foreign or missing origin, absent JWT and refresh belonging to another user", async () => {
    const payload = { refreshToken: "valid-refresh-token" };
    const send = (headers: Record<string, string>) => app.inject({ method: "POST", url: "/api/auth/media-session", headers, payload });
    expect((await send({ origin: "https://evil.test", authorization: bearer() })).statusCode).toBe(403);
    expect((await send({ authorization: bearer() })).statusCode).toBe(403);
    expect((await send({ origin: "https://example.test" })).statusCode).toBe(401);
    mocks.findRefresh.mockResolvedValueOnce({ id: "session-b", userId: "user-b" });
    expect((await send({ origin: "https://example.test", authorization: bearer() })).statusCode).toBe(401);
  });
  it("does not let the v2 request header upgrade an unverified legacy bootstrap cookie", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "false");
    const res = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: { origin: "https://example.test", "x-eclipse-auth-protocol": "2", authorization: bearer() }, payload: { refreshToken: "valid-refresh-token" } });
    expect(res.statusCode).toBe(200);
    const pair = cookieHeader(cookies(res)[0]);
    expect(await validateMediaSession(pair, res.json().mediaSessionId)).not.toBeNull();
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    expect(await validateMediaSession(pair, res.json().mediaSessionId)).toBeNull();
  });
  it("bootstraps v2 cookie only from a verified same-session v2 access token", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    const authorization = "Bearer " + app.jwt.sign({ sub: "user-a", sid: "session-a", authProtocol: 2 }, { expiresIn: "1m" });
    const headers = { origin: "https://example.test", "x-eclipse-auth-protocol": "2", authorization };
    const res = await app.inject({ method: "POST", url: "/api/auth/media-session", headers, payload: { refreshToken: "valid-refresh-token" } });
    expect(res.statusCode).toBe(200);
    expect(await validateMediaSession(cookieHeader(cookies(res)[0]), res.json().mediaSessionId)).toEqual({ userId: "user-a", sessionId: "session-a" });
    mocks.findRefresh.mockResolvedValueOnce({ id: "session-b", userId: "user-a", tokenHash: "test-hash" });
    const mismatch = await app.inject({ method: "POST", url: "/api/auth/media-session", headers, payload: { refreshToken: "other-refresh-token" } });
    expect(mismatch.statusCode).toBe(401);
    expect(cookies(mismatch)).toHaveLength(0);
    const legacy = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: { ...headers, authorization: bearer() }, payload: { refreshToken: "valid-refresh-token" } });
    expect(legacy.statusCode).toBe(426);
    expect(legacy.json().code).toBe("SESSION_UPGRADE_REQUIRED");
    expect(cookies(legacy)).toHaveLength(0);
  });
  it("refresh with explicit v2 marker issues a v2 media cookie", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    const refresh = await app.inject({ method: "POST", url: "/api/auth/refresh", headers: { "x-eclipse-auth-protocol": "2" }, payload: { refreshToken: "valid-refresh-token" } });
    expect(refresh.statusCode).toBe(200);
    mocks.lookup.mockResolvedValueOnce({ id: "session-a", userId: "user-a", tokenHash: "new-hash", expiresAt: new Date(Date.now() + 60_000), user: { bannedAt: null, deletedAt: null } });
    expect(await validateMediaSession(cookieHeader(cookies(refresh)[2]), refresh.json().mediaSessionId)).toEqual({ userId: "user-a", sessionId: "session-a" });
  });
  it("keeps legacy and v2 bootstrap cookies distinct in either response order", async () => {
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "false");
    const payload = { refreshToken: "valid-refresh-token" };
    const oldHeaders = { origin: "https://example.test", authorization: bearer() };
    const newHeaders = { origin: "https://example.test", "x-eclipse-auth-protocol": "2", authorization: "Bearer " + app.jwt.sign({ sub: "user-a", sid: "session-a", authProtocol: 2 }, { expiresIn: "1m" }) };
    const legacy = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: oldHeaders, payload });
    const upgraded = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: newHeaders, payload });
    expect(legacy.statusCode).toBe(200); expect(upgraded.statusCode).toBe(200);
    const oldSelector = legacy.json().mediaSessionId;
    const newSelector = upgraded.json().mediaSessionId;
    expect(oldSelector).not.toBe(newSelector);
    const oldPair = cookieHeader(cookies(legacy)[0]);
    const newPair = cookieHeader(cookies(upgraded)[0]);
    for (const jar of [oldPair + "; " + newPair, newPair + "; " + oldPair]) {
      expect(await validateMediaSession(jar, oldSelector)).not.toBeNull();
      expect(await validateMediaSession(jar, newSelector)).not.toBeNull();
      vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
      expect(await validateMediaSession(jar, oldSelector)).toBeNull();
      expect(await validateMediaSession(jar, newSelector)).not.toBeNull();
      vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "false");
    }
  });
  it("rotates selector, clears both old namespaces and issues a replacement on refresh", async () => {
    const initial = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: { origin: "https://example.test", authorization: bearer() }, payload: { refreshToken: "valid-refresh-token" } });
    const oldSelector = initial.json().mediaSessionId;
    const v2Authorization = "Bearer " + app.jwt.sign({ sub: "user-a", sid: "session-a", authProtocol: 2 }, { expiresIn: "1m" });
    const upgraded = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: { origin: "https://example.test", authorization: v2Authorization }, payload: { refreshToken: "valid-refresh-token" } });
    const oldV2Selector = upgraded.json().mediaSessionId;
    const refresh = await app.inject({ method: "POST", url: "/api/auth/refresh", payload: { refreshToken: "valid-refresh-token" } });
    expect(refresh.statusCode).toBe(200);
    const replacement = refresh.json().mediaSessionId;
    expect(replacement).not.toBe(oldSelector);
    expect(cookies(refresh)).toHaveLength(3);
    expect(cookies(refresh)[0]).toContain(`ec-media-${oldSelector}=;`);
    expect(cookies(refresh)[1]).toContain(`ec-media-${oldV2Selector}=;`);
    expect(cookies(refresh)[1]).toContain("Max-Age=0");
    expect(cookies(refresh)[2]).toContain(`ec-media-${replacement}=`);
    mocks.lookup.mockResolvedValueOnce({ id: "session-a", userId: "user-a", tokenHash: "new-hash", expiresAt: new Date(Date.now() + 60_000), user: { bannedAt: null, deletedAt: null } });
    expect(await validateMediaSession(cookieHeader(cookies(initial)[0]), oldSelector)).toBeNull();
  });
  it("clears and revokes only the supplied refresh session on logout", async () => {
    const initial = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: { origin: "https://example.test", authorization: bearer() }, payload: { refreshToken: "valid-refresh-token" } });
    const v2Authorization = "Bearer " + app.jwt.sign({ sub: "user-a", sid: "session-a", authProtocol: 2 }, { expiresIn: "1m" });
    const upgraded = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: { origin: "https://example.test", authorization: v2Authorization }, payload: { refreshToken: "valid-refresh-token" } });
    const logout = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { authorization: bearer() }, payload: { refreshToken: "valid-refresh-token" } });
    expect(logout.statusCode).toBe(200);
    expect(mocks.deleteRefresh).toHaveBeenCalledWith("valid-refresh-token", "user-a");
    expect(cookies(logout)[0]).toContain(`ec-media-${initial.json().mediaSessionId}=;`);
    expect(cookies(logout)[0]).toContain("Max-Age=0");
    expect(cookies(logout)).toHaveLength(2);
    expect(cookies(logout)[1]).toContain(`ec-media-${upgraded.json().mediaSessionId}=;`);
    expect(cookies(logout)[1]).toContain("Max-Age=0");
  });
  it("fails closed if bootstrap is raced by refresh and its row disappears", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/media-session", headers: { origin: "https://example.test", authorization: bearer() }, payload: { refreshToken: "valid-refresh-token" } });
    expect(res.statusCode).toBe(200);
    mocks.lookup.mockResolvedValueOnce(null);
    expect(await validateMediaSession(cookieHeader(cookies(res)[0]), res.json().mediaSessionId)).toBeNull();
  });
});
