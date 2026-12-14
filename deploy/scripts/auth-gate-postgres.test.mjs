import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const enabled = process.env.AUTH_GATE_TEST_DB === '1';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('auth protocol gate on dedicated local PostgreSQL', { skip: !enabled, timeout: 120000 }, () => {
  const expected = 'postgresql://postgres@127.0.0.1:55449/eclipse_gate_qa?schema=public';
  assert.equal(process.env.DATABASE_URL, expected, 'Refusing any other database');
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.AUTH_PROTOCOL_V2_REQUIRED, 'true');
  const require = createRequire(import.meta.url);
  const child = spawnSync(process.execPath, [require.resolve('tsx/cli'), path.join(root, 'deploy/scripts/auth-gate-postgres-check.mts')], {
    cwd: root, env: process.env, encoding: 'utf8', timeout: 110000,
  });
  assert.equal(child.status, 0, `Isolated PostgreSQL gate test failed: ${child.stderr || child.error?.message || 'unknown error'}`);
  assert.match(child.stdout, /GATE POSTGRES HTTP PASS 11\/11/);
});
