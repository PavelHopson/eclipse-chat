import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import jwt from "jsonwebtoken";
import { createHmac, hkdfSync } from "node:crypto";

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../db.js", () => ({ db: { refreshToken: { findUnique: mocks.findUnique } } }));
import { clearMediaSessionCookie, isAllowedMediaBootstrapOrigin, setMediaSessionCookie, validateMediaSession } from "./mediaSession.js";

function fakeReply() {
  const headers = new Map<string, unknown>();
  const reply = {
    header(name: string, value: unknown) { const key = name.toLowerCase(); if (key === "set-cookie") headers.set(key, [...(headers.get(key) as string[] ?? []), String(value)]); else headers.set(key, value); return reply; },
    getHeader(name: string) { return headers.get(name.toLowerCase()); },
  };
  return { reply: reply as unknown as FastifyReply, headers };
}
function cookie(headers: Map<string, unknown>): string {
  return (headers.get("set-cookie") as string[])[0].split(";")[0];
}
function live(id: string, userId: string) {
  return { id, userId, tokenHash: "test-hash", expiresAt: new Date(Date.now() + 60_000), user: { bannedAt: null, deletedAt: null } };
}

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); vi.clearAllMocks(); });

describe("media session cookies", () => {
  it("binds an isolated cookie to a live session and checks it on every read", async () => {
    vi.stubEnv("JWT_SECRET", "isolated-test-secret-that-is-never-used-in-prod");
    const a = fakeReply();
    const b = fakeReply();
    const selA = setMediaSessionCookie(a.reply, "session-a", "user-a", "test-hash");
    const selB = setMediaSessionCookie(b.reply, "session-b", "user-a", "test-hash");
    expect(selA).not.toBe(selB);
    const raw = `${cookie(a.headers)}; ${cookie(b.headers)}`;
    mocks.findUnique.mockImplementation(async ({ where }) => live(where.id, "user-a"));
    expect(await validateMediaSession(raw, selA)).toEqual({ userId: "user-a", sessionId: "session-a" });
    expect(await validateMediaSession(raw, selB)).toEqual({ userId: "user-a", sessionId: "session-b" });
    mocks.findUnique.mockResolvedValueOnce(null);
    expect(await validateMediaSession(raw, selA)).toBeNull();
    expect(await validateMediaSession(raw, selB)).not.toBeNull();
  });

  it("rejects duplicates, forged cookies, mismatched owners, expired rows and banned users", async () => {
    vi.stubEnv("JWT_SECRET", "isolated-test-secret-that-is-never-used-in-prod");
    const a = fakeReply();
    const sel = setMediaSessionCookie(a.reply, "session-a", "user-a", "test-hash");
    const raw = cookie(a.headers);
    expect(await validateMediaSession(`${raw}; ${raw}`, sel)).toBeNull();
    expect(await validateMediaSession(`${raw}x`, sel)).toBeNull();
    expect(await validateMediaSession(raw, "wrong")).toBeNull();
    mocks.findUnique.mockResolvedValueOnce(live("session-a", "user-b"));
    expect(await validateMediaSession(raw, sel)).toBeNull();
    mocks.findUnique.mockResolvedValueOnce({ ...live("session-a", "user-a"), expiresAt: new Date(0) });
    expect(await validateMediaSession(raw, sel)).toBeNull();
    mocks.findUnique.mockResolvedValueOnce({ ...live("session-a", "user-a"), user: { bannedAt: new Date(), deletedAt: null } });
    expect(await validateMediaSession(raw, sel)).toBeNull();
  });

  it("expires media credentials and does not accept them as access JWTs", async () => {
    const secret = "isolated-test-secret-that-is-never-used-in-prod";
    vi.stubEnv("JWT_SECRET", secret);
    vi.useFakeTimers();
    const a = fakeReply();
    const sel = setMediaSessionCookie(a.reply, "session-a", "user-a", "test-hash");
    const raw = cookie(a.headers);
    expect(() => jwt.verify(raw.slice(raw.indexOf("=") + 1), secret)).toThrow();
    mocks.findUnique.mockResolvedValue(live("session-a", "user-a"));
    expect(await validateMediaSession(raw, sel)).not.toBeNull();
    vi.advanceTimersByTime(15 * 60 * 1000);
    expect(await validateMediaSession(raw, sel)).toBeNull();
  });

  it("rejects legacy cookies after gate activation while accepting signed v2 cookies", async () => {
    vi.stubEnv("JWT_SECRET", "isolated-test-secret-that-is-never-used-in-prod");
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "false");
    const legacy = fakeReply();
    const legacySelector = setMediaSessionCookie(legacy.reply, "session-a", "user-a", "test-hash");
    const upgraded = fakeReply();
    const upgradedSelector = setMediaSessionCookie(upgraded.reply, "session-a", "user-a", "test-hash", true);
    mocks.findUnique.mockResolvedValue(live("session-a", "user-a"));
    expect(await validateMediaSession(cookie(legacy.headers), legacySelector)).not.toBeNull();
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    expect(await validateMediaSession(cookie(legacy.headers), legacySelector)).toBeNull();
    expect(await validateMediaSession(cookie(upgraded.headers), upgradedSelector)).toEqual({ userId: "user-a", sessionId: "session-a" });
    expect(await validateMediaSession(cookie(upgraded.headers) + "x", upgradedSelector)).toBeNull();
    mocks.findUnique.mockResolvedValueOnce(null);
    expect(await validateMediaSession(cookie(upgraded.headers), upgradedSelector)).toBeNull();
  });

  it("accepts signed v2 cookies issued with the previous selector until expiry", async () => {
    const secret = "isolated-test-secret-that-is-never-used-in-prod";
    vi.stubEnv("JWT_SECRET", secret);
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "false");
    const previous = fakeReply();
    const oldSelector = setMediaSessionCookie(previous.reply, "session-a", "user-a", "test-hash");
    const cookieName = cookie(previous.headers).split("=")[0];
    const derive = (purpose: string) => Buffer.from(hkdfSync("sha256", Buffer.from(secret), Buffer.from("eclipse-chat-media-v1"), Buffer.from(purpose), 32));
    const generation = createHmac("sha256", derive("media-generation")).update("test-hash").digest().subarray(0, 16).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ purpose: "attachment-media-v1", sid: "session-a", sub: "user-a", gen: generation, authProtocol: 2, exp: Math.floor(Date.now()/1000)+300 })).toString("base64url");
    const signature = createHmac("sha256", derive("media-signature")).update(payload).digest("base64url");
    const oldV2 = cookieName + "=" + payload + "." + signature;
    mocks.findUnique.mockResolvedValue(live("session-a", "user-a"));
    expect(await validateMediaSession(oldV2, oldSelector)).not.toBeNull();
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    expect(await validateMediaSession(oldV2, oldSelector)).toEqual({ userId: "user-a", sessionId: "session-a" });
    expect(await validateMediaSession(oldV2 + "x", oldSelector)).toBeNull();
  });

  it("clears old and v2 cookie namespaces without touching other sessions", () => {
    vi.stubEnv("JWT_SECRET", "isolated-test-secret-that-is-never-used-in-prod");
    const old = fakeReply(); const fresh = fakeReply(); const cleared = fakeReply();
    const oldSel = setMediaSessionCookie(old.reply, "session-a", "user-a", "test-hash");
    const newSel = setMediaSessionCookie(fresh.reply, "session-a", "user-a", "test-hash", true);
    expect(oldSel).not.toBe(newSel);
    clearMediaSessionCookie(cleared.reply, "session-a", "test-hash");
    const sent = cleared.headers.get("set-cookie") as string[];
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain("ec-media-" + oldSel + "=;");
    expect(sent[1]).toContain("ec-media-" + newSel + "=;");
    expect(sent.every(value => value.includes("Max-Age=0"))).toBe(true);
  });

  it("sets host-only secure cookies in production and clears only the intended session", () => {
    vi.stubEnv("JWT_SECRET", "isolated-test-secret-that-is-never-used-in-prod");
    vi.stubEnv("NODE_ENV", "production");
    const a = fakeReply();
    const sel = setMediaSessionCookie(a.reply, "session-a", "user-a", "test-hash");
    const set = (a.headers.get("set-cookie") as string[])[0];
    expect(set).toContain(`__Secure-ec-media-${sel}=`);
    expect(set).toContain("Path=/eclipse-chat/api/attachments/; HttpOnly; SameSite=Strict; Max-Age=900; Secure");
    expect(set).not.toMatch(/Domain=/i);
    expect(a.headers.get("cache-control")).toContain("no-store");
    clearMediaSessionCookie(a.reply, "session-a", "test-hash");
    expect((a.headers.get("set-cookie") as string[])[1]).toContain(`__Secure-ec-media-${sel}=;`);
    expect((a.headers.get("set-cookie") as string[])[1]).toContain("Max-Age=0");
  });

  it("rejects foreign, null and missing origins for bootstrap", () => {
    vi.stubEnv("PUBLIC_WEB_ORIGIN", "https://example.test/eclipse-chat/");
    const request = (origin?: string) => ({ headers: { origin } }) as unknown as FastifyRequest;
    expect(isAllowedMediaBootstrapOrigin(request("https://example.test"))).toBe(true);
    expect(isAllowedMediaBootstrapOrigin(request("https://attacker.test"))).toBe(false);
    expect(isAllowedMediaBootstrapOrigin(request("null"))).toBe(false);
    expect(isAllowedMediaBootstrapOrigin(request())).toBe(false);
  });
});
