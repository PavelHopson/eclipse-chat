import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const source = readFileSync(new URL('../../apps/web/src/lib/updateRecovery.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText;
const { reloadAfterChatWorkerReset } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
const origin = 'https://example.test';
const cacheNames = [
  'eclipse-chat-%2Feclipse-chat%2F-v1.7.90-shell', 'eclipse-chat-%2Feclipse-chat%2F-v1.7.89-assets',
  'eclipse-chat-%2Fother%2F-v1.7.90-shell', 'eclipse-chat-%2F-v1.7.90-assets',
  'eclipse-chat-%2Feclipse-chat%2F-v1.7.90-other', 'eclipse-chat-%2Feclipse-chat%2F-v1.7.90-shell-foreign',
  'eclipse-v1.7.90-shell', 'other-app',
];
function reg(scope, scripts, options = {}) {
  return { scope: origin + scope,
    active: scripts[0] ? { scriptURL: origin + scripts[0] } : null,
    waiting: scripts[1] ? { scriptURL: origin + scripts[1] } : null, installing: null, calls: 0,
    async unregister() { this.calls++; if (options.fail) throw Error('unregister'); return true; } };
}
async function run(baseUrl, registrations, overrides = {}) {
  let reloads = 0; const deleted = [];
  const storage = { keys: async () => cacheNames, delete: async (name) => { deleted.push(name); return true; } };
  await reloadAfterChatWorkerReset({ baseUrl, documentUrl: origin + '/eclipse-chat/',
    getServiceWorker: () => ({ getRegistrations: async () => registrations }),
    getCacheStorage: () => storage, reload: () => { reloads++; }, ...overrides });
  assert.equal(reloads, 1); return deleted;
}
test('only exact scope and exact Chat worker are unregistered', async () => {
  const chat = reg('/eclipse-chat/', ['/eclipse-chat/sw.js']); const foreign = reg('/other/', ['/other/sw.js']);
  const nested = reg('/eclipse-chat/nested/', ['/eclipse-chat/nested/sw.js']);
  const differentScript = reg('/eclipse-chat/', ['/other/sw.js']);
  const mixed = reg('/eclipse-chat/', ['/eclipse-chat/sw.js', '/other/sw.js']); const missing = reg('/eclipse-chat/', []);
  const deleted = await run('/eclipse-chat/', [chat, foreign, nested, differentScript, mixed, missing]);
  assert.deepEqual([chat, foreign, nested, differentScript, mixed, missing].map(r => r.calls), [1, 0, 0, 0, 0, 0]);
  assert.deepEqual(deleted, cacheNames.slice(0, 2));
});
test('root and relative base isolate caches and workers on the same origin', async () => {
  const root = reg('/', ['/sw.js']); const chat = reg('/eclipse-chat/', ['/eclipse-chat/sw.js']);
  assert.deepEqual(await run('/', [root, chat]), [cacheNames[3]]);
  assert.equal(root.calls, 1); assert.equal(chat.calls, 0);
  assert.deepEqual(await run('./', [root, chat]), cacheNames.slice(0, 2));
  assert.equal(root.calls, 1); assert.equal(chat.calls, 1);
});
test('worker failure does not block another worker, cache cleanup or reload', async () => {
  const failing = reg('/eclipse-chat/', ['/eclipse-chat/sw.js'], { fail: true }); const other = reg('/eclipse-chat/', ['/eclipse-chat/sw.js']);
  assert.deepEqual(await run('/eclipse-chat/', [failing, other]), cacheNames.slice(0, 2));
  assert.equal(failing.calls, 1); assert.equal(other.calls, 1);
  assert.deepEqual(await run('/eclipse-chat/', [], { getServiceWorker: () => { throw Error('blocked'); } }), cacheNames.slice(0, 2));
  assert.deepEqual(await run('/eclipse-chat/', [], { getServiceWorker: () => ({ getRegistrations: async () => { throw Error('blocked'); } }) }), cacheNames.slice(0, 2));
});
test('cache errors and unavailable APIs do not block worker or reload', async () => {
  const chat = reg('/eclipse-chat/', ['/eclipse-chat/sw.js']);
  await run('/eclipse-chat/', [chat], { getCacheStorage: () => { throw Error('blocked'); } }); assert.equal(chat.calls, 1);
  const attempts = [];
  await run('/eclipse-chat/', [chat], { getCacheStorage: () => ({ keys: async () => cacheNames,
    delete: async (name) => { attempts.push(name); if (attempts.length === 1) throw Error('blocked'); return true; } }) });
  assert.deepEqual(attempts, cacheNames.slice(0, 2));
  await run('/eclipse-chat/', [], { getServiceWorker: () => undefined, getCacheStorage: () => undefined });
});
test('cross-origin or invalid base never touches worker or caches', async () => {
  const never = () => { throw Error('must not be called'); };
  await run('https://foreign.test/', [], { getServiceWorker: never, getCacheStorage: never });
  await run('http://[invalid', [], { getServiceWorker: never, getCacheStorage: never });
});