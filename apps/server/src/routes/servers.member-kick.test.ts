import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  auth: vi.fn(), member: vi.fn(), transaction: vi.fn(), query: vi.fn(), remove: vi.fn(),
  audit: vi.fn(), voice: vi.fn(), leave: vi.fn(), reconcile: vi.fn(), disconnect: vi.fn(), notify: vi.fn(),
}));
vi.mock("../db.js", () => ({
  db: { server: { findUnique: async () => ({ id: "s" }) }, member: { findUnique: f.member } },
  dbBase: { $transaction: f.transaction },
}));
vi.mock("../auth/requireJwt.js", () => ({ requireJwt: async () => {}, getUserId: f.auth }));
vi.mock("../auth/requirePlatformOwner.js", () => ({ requirePlatformOwner: async () => {} }));
vi.mock("../livekit.js", () => ({ removeLivekitUsersFromChannels: f.voice }));
vi.mock("../presence.js", () => ({ removeServerRoom: f.leave }));
vi.mock("../realtime.js", () => ({
  reconcileUserServerRealtimeAccess: f.reconcile, disconnectUserSockets: f.disconnect, emitMemberLeft: f.notify,
}));

import { registerServerRoutes } from "./servers.js";

const app = Fastify();
const actor = { userId: "a", id: "ma", role: "OWNER", serverId: "s" };
const target = { userId: "b", id: "mb", role: "ADMIN", serverId: "s" };
const kick = (suffix = "b?memberId=mb") => app.inject({ method: "DELETE", url: "/api/servers/s/members/" + suffix });
beforeAll(async () => { await registerServerRoutes(app); await app.ready(); });
afterAll(async () => { await app.close(); });
beforeEach(() => {
  vi.resetAllMocks();
  f.auth.mockReturnValue("a");
  f.member.mockResolvedValue(actor);
  f.query.mockImplementation(async (sql: TemplateStringsArray) => sql[0].includes('"Server"')
    ? [{ ownerId: "a", suspendedAt: null }] : [actor, target]);
  f.transaction.mockImplementation(async (run) => run({
    $queryRaw: f.query, member: { delete: f.remove }, auditLog: { create: f.audit },
    server: { findUnique: async () => ({ mode: "CLIENT", channels: [
      { id: "all", internal: false }, { id: "team", internal: true },
    ] }) },
  }));
});

describe("DELETE server membership", () => {
  it("revokes voice, removes exactly the confirmed record and records the action before notification", async () => {
    const response = await kick();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(f.voice).toHaveBeenCalledWith(["b"], ["all", "team"]);
    expect(f.remove).toHaveBeenCalledWith({ where: { id: "mb" } });
    expect(f.audit).toHaveBeenCalledWith({ data: expect.objectContaining({
      type: "MEMBER_KICKED", userId: "a", metadata: JSON.stringify({ serverId: "s", targetUserId: "b", targetRole: "ADMIN" }),
    }) });
    expect(f.leave).toHaveBeenCalledWith("b", "s");
    expect(f.reconcile).toHaveBeenCalledWith("b", "s");
    expect(f.notify).toHaveBeenCalledWith("s", { memberId: "mb", userId: "b", serverId: "s" }, true);
    const order = [f.voice, f.remove, f.audit, f.leave, f.reconcile, f.notify].map(fn => fn.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
  it("rejects anonymous, nonmembers, moderators, self and missing membership ids", async () => {
    f.auth.mockReturnValueOnce(null);
    expect((await kick()).statusCode).toBe(401);
    f.member.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...actor, role: "MODERATOR" });
    expect((await kick()).statusCode).toBe(403);
    expect((await kick()).statusCode).toBe(403);
    expect((await kick("a?memberId=ma")).statusCode).toBe(400);
    expect((await kick("b")).statusCode).toBe(400);
    expect(f.transaction).not.toHaveBeenCalled();
  });
  it.each([
    ["MEMBER", "ADMIN", "mb", "x", 403],
    ["ADMIN", "ADMIN", "mb", "x", 403],
    ["ADMIN", "OWNER", "mb", "b", 403],
    ["ADMIN", "MEMBER", "mb", "b", 403],
    ["OWNER", "OWNER", "mb", "a", 403],
    ["OWNER", "MEMBER", "rejoined", "a", 409],
    ["ADMIN", "MEMBER", "mb", "x", 200],
  ] as const)("rechecks actor %s, target %s, membership %s and owner %s", async (role, other, id, ownerId, expected) => {
    f.query.mockResolvedValueOnce([{ ownerId, suspendedAt: null }])
      .mockResolvedValueOnce([{ ...actor, role }, { ...target, role: other, id }]);
    expect((await kick()).statusCode).toBe(expected);
    for (const fn of [f.voice, f.remove, f.audit, f.notify]) expect(fn).toHaveBeenCalledTimes(expected === 200 ? 1 : 0);
  });
  it("rejects writes on a suspended server", async () => {
    f.query.mockResolvedValueOnce([{ suspendedAt: new Date() }]);
    expect((await kick()).statusCode).toBe(403);
    expect(f.voice).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
  });
  it("does not remove the membership or send events when voice revocation fails", async () => {
    f.voice.mockRejectedValueOnce(new Error("offline"));
    expect((await kick()).statusCode).toBe(503);
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  });
  it("does not announce success on an audit failure", async () => {
    f.audit.mockRejectedValueOnce(new Error("unavailable"));
    expect((await kick()).statusCode).toBe(500);
    expect(f.leave).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  });
  it("disconnects stale sockets on a reconciliation failure", async () => {
    f.reconcile.mockRejectedValueOnce(new Error("offline"));
    expect((await kick()).statusCode).toBe(200);
    expect(f.disconnect).toHaveBeenCalledWith("b");
    expect(f.notify).toHaveBeenCalledTimes(1);
  });
});
