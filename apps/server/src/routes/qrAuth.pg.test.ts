import Fastify from "fastify";
import fastifyJwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, dbBase } from "../db.js";
import { registerAuthRoutes } from "./auth.js";
import { registerQrAuthRoutes } from "./qrAuth.js";

// Use only the disposable PostgreSQL instance, with the complete migration chain.
describe.skipIf(process.env.QR_AUTH_TEST_DB !== "1")("QR login on isolated PostgreSQL", () => {
  const app = Fastify({ logger: false });
  const email = randomUUID() + "@example.invalid";
  let ready = false;
  const attempts: string[] = [];

  beforeAll(async () => {
    if (!/^postgresql:\/\/postgres@127\.0\.0\.1:55439\/chat_[a-z0-9_]+$/.test(process.env.DATABASE_URL ?? "")) {
      throw new Error("QR tests require an isolated local chat database");
    }
    const secret = randomBytes(48).toString("hex");
    vi.stubEnv("JWT_SECRET", secret);
    vi.stubEnv("AUTH_PROTOCOL_V2_REQUIRED", "true");
    await app.register(fastifyJwt, { secret });
    await app.register(rateLimit, { global: false });
    await registerAuthRoutes(app);
    await registerQrAuthRoutes(app);
    await app.ready();
    ready = true;
  });

  afterAll(async () => {
    try {
      await app.close();
      if (ready) {
        await db.qrLoginAttempt.deleteMany({ where: { id: { in: attempts } } });
        await db.user.deleteMany({ where: { email } });
      }
    } finally {
      vi.unstubAllEnvs();
      await dbBase.$disconnect();
    }
  });

  const post = (path: string, payload: Record<string, string>, token?: string) =>
    app.inject({
      method: "POST",
      url: "/api/auth/" + path,
      headers: { "x-eclipse-auth-protocol": "2", ...(token ? { authorization: "Bearer " + token } : {}) },
      payload,
    });

  it("binds approval to the signed-in session and issues a separate session", async () => {
    const registered = await post("register", {
      email, password: randomBytes(24).toString("hex") + "Z9", displayName: "QR test",
    });
    expect(registered.statusCode).toBe(200);
    const account = registered.json();
    const start = await post("qr/start", {});
    expect(start.statusCode).toBe(200);
    const { attemptId, verifier, qrUrl } = start.json();
    attempts.push(attemptId);
    const code = new URLSearchParams(new URL(qrUrl).hash.split("?")[1]).get("code");
    if (!code) throw new Error("Missing QR challenge");
    expect((await post("qr/approve", { code })).statusCode).toBe(401);
    expect((await post("qr/approve", { code }, account.accessToken)).statusCode).toBe(200);
    const approved = await db.qrLoginAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    const origin = app.jwt.verify<{ sid: string }>(account.accessToken);
    expect(approved.approvedBySessionId === origin.sid).toBe(true);
    const exchange = await post("qr/exchange", { attemptId, verifier });
    expect(exchange.statusCode).toBe(200);
    const session = app.jwt.verify<{ sid: string; sub: string }>(exchange.json().accessToken);
    expect(session.sub).toBe(account.user.id);
    expect(Boolean(session.sid) && session.sid !== origin.sid).toBe(true);
    expect((await db.qrLoginAttempt.findUniqueOrThrow({ where: { id: attemptId } })).status).toBe("CONSUMED");
  });
});
