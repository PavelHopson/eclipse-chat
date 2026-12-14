import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

// Run only from the project root against a fresh, dedicated local QA cluster.
const expectedUrl = 'postgresql://postgres@127.0.0.1:55449/eclipse_gate_qa?schema=public';
if (process.env.AUTH_GATE_TEST_DB !== '1' || process.env.DATABASE_URL !== expectedUrl ||
    process.env.AUTH_PROTOCOL_V2_REQUIRED !== 'true' || process.env.NODE_ENV !== 'test') {
  throw new Error('Refusing to run outside the dedicated local gate test database');
}
const base = process.cwd();
const require = createRequire(`${base}/apps/server/package.json`);
const Fastify = require('fastify');
const jwt = require('@fastify/jwt');
const bcrypt = require('bcryptjs');
const { dbBase } = await import(pathToFileURL(`${base}/apps/server/src/db.ts`).href);
const { registerAuthRoutes } = await import(pathToFileURL(`${base}/apps/server/src/routes/auth.ts`).href);
const { requireJwt } = await import(pathToFileURL(`${base}/apps/server/src/auth/requireJwt.ts`).href);
const app = Fastify({ logger: false });
let mutationCount = 0;
await app.register(jwt, { secret: 'local-synthetic-gate-qa-only' });
await registerAuthRoutes(app);
app.get('/fixture/private', { onRequest: [requireJwt] }, async () => ({ ok: true }));
app.post('/fixture/mutation', { onRequest: [requireJwt] }, async () => { mutationCount++; return { ok: true }; });
await app.ready();
const marker = { 'x-eclipse-auth-protocol': '2' };
const pw = 'SyntheticPass123!';
const pw2 = 'SyntheticNewPass456!';
const ids = ['qa-gate-user-a', 'qa-gate-user-b'];
const created: string[] = [];
const token = (claims: object) => app.jwt.sign(claims, { expiresIn: '15m' });
const req = (method: string, url: string, bearer?: string, useMarker = true, payload?: unknown) => app.inject({ method, url, headers: { ...(useMarker ? marker : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, ...(payload === undefined ? {} : { payload }) });
const login = async (email: string, password = pw) => {
  const res = await req('POST', '/api/auth/login', undefined, true, { email, password });
  assert.equal(res.statusCode, 200, `fixture login expected 200 got ${res.statusCode}`);
  return res.json();
};
const check = async (name: string, fn: () => Promise<void>) => { await fn(); console.log(`PASS ${name}`); };

try {
  const [existingUsers, existingSessions] = await Promise.all([dbBase.user.count(), dbBase.refreshToken.count()]);
  if (existingUsers !== 0 || existingSessions !== 0) throw new Error('Refusing to use a non-empty test database');
  const passwordHash = await bcrypt.hash(pw, 4);
  for (const [i, id] of ids.entries()) {
    await dbBase.user.create({ data: { id, email: `gate-${i}@example.invalid`, displayName: 'Gate QA', passwordHash } });
    created.push(id);
  }
  const a = await login('gate-0@example.invalid');
  const b = await login('gate-1@example.invalid');
  const a2 = await login('gate-0@example.invalid');
  const claimsA = app.jwt.verify(a.accessToken);
  const claimsB = app.jwt.verify(b.accessToken);
  const claimsA2 = app.jwt.verify(a2.accessToken);
  const legacy = token({ sub: ids[0], email: 'gate-0@example.invalid', sid: claimsA.sid });
  const privateGet = (t: string) => req('GET', '/fixture/private', t);

  await check('legacy access distinguishes old and new client', async () => {
    const old = await req('GET', '/fixture/private', legacy, false);
    const updated = await req('GET', '/fixture/private', legacy, true);
    assert.equal(old.statusCode, 426); assert.equal(old.json().code, 'CLIENT_UPDATE_REQUIRED');
    assert.equal(updated.statusCode, 426); assert.equal(updated.json().code, 'SESSION_UPGRADE_REQUIRED');
    assert.equal((await privateGet(a.accessToken)).statusCode, 200);
  });
  await check('legacy mutation rejected before handler', async () => {
    const out = await req('POST', '/fixture/mutation', legacy, true, {});
    assert.equal(out.statusCode, 426); assert.equal(mutationCount, 0);
  });
  await check('legacy refresh requires marker and v2 rotates once', async () => {
    assert.equal((await req('POST', '/api/auth/refresh', undefined, false, { refreshToken: a.refreshToken })).statusCode, 426);
    const out = await req('POST', '/api/auth/refresh', undefined, true, { refreshToken: a.refreshToken });
    assert.equal(out.statusCode, 200);
    const upgraded = out.json(); const claims = app.jwt.verify(upgraded.accessToken);
    assert.equal(claims.sid, claimsA.sid); assert.equal(claims.authProtocol, 2);
    assert.equal((await req('GET', '/api/auth/me', upgraded.accessToken)).statusCode, 200);
    assert.equal((await req('POST', '/api/auth/refresh', undefined, true, { refreshToken: a.refreshToken })).statusCode, 401);
    a.accessToken = upgraded.accessToken; a.refreshToken = upgraded.refreshToken;
  });
  await check('parallel refresh admits one rotation', async () => {
    const results = await Promise.all([req('POST', '/api/auth/refresh', undefined, true, { refreshToken: a.refreshToken }), req('POST', '/api/auth/refresh', undefined, true, { refreshToken: a.refreshToken })]);
    assert.deepEqual(results.map((r: any) => r.statusCode).sort(), [200, 401]);
    const success = results.find((r: any) => r.statusCode === 200).json();
    a.accessToken = success.accessToken; a.refreshToken = success.refreshToken;
  });
  await check('wrong owner or missing sid is denied', async () => {
    assert.equal((await privateGet(token({ sub: ids[1], sid: claimsA.sid, authProtocol: 2 }))).statusCode, 401);
    assert.equal((await privateGet(token({ sub: ids[0], sid: 'qa-nonexistent', authProtocol: 2 }))).statusCode, 401);
  });
  await check('expired session denied', async () => {
    await dbBase.refreshToken.update({ where: { id: claimsA.sid }, data: { expiresAt: new Date(0) } });
    assert.equal((await privateGet(a.accessToken)).statusCode, 401);
    await dbBase.refreshToken.update({ where: { id: claimsA.sid }, data: { expiresAt: new Date(Date.now() + 60_000) } });
  });
  await check('banned and deleted accounts denied', async () => {
    await dbBase.user.update({ where: { id: ids[0] }, data: { bannedAt: new Date() } });
    assert.equal((await privateGet(a.accessToken)).statusCode, 401);
    await dbBase.user.update({ where: { id: ids[0] }, data: { bannedAt: null, deletedAt: new Date() } });
    assert.equal((await privateGet(a.accessToken)).statusCode, 401);
    await dbBase.user.update({ where: { id: ids[0] }, data: { deletedAt: null } });
  });
  await check('session revoke affects only selected session', async () => {
    const out = await req('DELETE', `/api/auth/sessions/${claimsA2.sid}`, a.accessToken);
    assert.equal(out.statusCode, 204);
    assert.equal((await privateGet(a2.accessToken)).statusCode, 401);
    assert.equal((await privateGet(a.accessToken)).statusCode, 200);
    assert.equal((await privateGet(b.accessToken)).statusCode, 200);
  });
  await check('logout revokes only caller session', async () => {
    const out = await req('POST', '/api/auth/logout', a.accessToken, true, { refreshToken: a.refreshToken });
    assert.equal(out.statusCode, 200);
    assert.equal((await privateGet(a.accessToken)).statusCode, 401);
    assert.equal((await privateGet(b.accessToken)).statusCode, 200);
  });
  await check('password change revokes older sessions', async () => {
    const a3 = await login('gate-0@example.invalid');
    const a4 = await login('gate-0@example.invalid');
    const out = await req('POST', '/api/auth/change-password', a3.accessToken, true, { currentPassword: pw, newPassword: pw2 });
    assert.equal(out.statusCode, 200);
    const fresh = out.json();
    assert.equal((await privateGet(a3.accessToken)).statusCode, 401);
    assert.equal((await privateGet(a4.accessToken)).statusCode, 401);
    assert.equal((await privateGet(fresh.accessToken)).statusCode, 200);
    assert.equal((await privateGet(b.accessToken)).statusCode, 200);
  });
  await check('database failure fails closed', async () => {
    await dbBase.$executeRawUnsafe('ALTER TABLE "RefreshToken" RENAME TO "RefreshToken_qa_hidden"');
    try {
      const out = await privateGet(b.accessToken);
      assert.equal(out.statusCode, 503); assert.equal(out.json().code, 'AUTH_UNAVAILABLE');
    } finally { await dbBase.$executeRawUnsafe('ALTER TABLE "RefreshToken_qa_hidden" RENAME TO "RefreshToken"'); }
  });
  console.log('GATE POSTGRES HTTP PASS 11/11');
} finally {
  await app.close();
  if (created.length) await dbBase.user.deleteMany({ where: { id: { in: created } } });
  await dbBase.$disconnect();
}
