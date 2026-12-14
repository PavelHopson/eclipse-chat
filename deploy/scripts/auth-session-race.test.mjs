import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
// Local synthetic QA only: never load credentials or contact a real service.
// Set AUTH_SOURCE_ROOT to a candidate tree containing apps/web/src.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const sourceRoot = process.env.AUTH_SOURCE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const projectRequire = createRequire(path.join(process.env.AUTH_TEST_DEPENDENCY_ROOT || sourceRoot, 'package.json'));
const ts = projectRequire('typescript');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function sleepTick() { return new Promise(resolve => setImmediate(resolve)); }

// Approximation of Web Locks: queue by name, release after callback settles.
// This is not a browser implementation and cannot prove Web Locks integration.
function lockManager() {
  const tails = new Map();
  return { async request(name, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const before = tails.get(name) || Promise.resolve();
    const released = deferred();
    const tail = before.catch(() => {}).then(() => released.promise);
    tails.set(name, tail);
    await before.catch(() => {});
    if (options?.signal?.aborted) { released.resolve(); throw new Error('AbortError'); }
    try { return await callback({ name, mode: 'exclusive' }); }
    finally { released.resolve(); if (tails.get(name) === tail) tails.delete(name); }
  } };
}

function world(options = {}) {
  const values = new Map(), listeners = new Map(), lock = lockManager();
  const pending = [], requests = [];
  function fetch(url, init = {}) {
    const request = { url: String(url), method: init.method || 'GET', authorization: new Headers(init.headers).get('authorization'), signal: init.signal, control: deferred() };
    requests.push(request); pending.push(request);
    return request.control.promise;
  }
  function tab(label) {
    const handlers = new Map(); listeners.set(label, handlers);
    const win = {
      addEventListener(type, fn) { const a = handlers.get(type) || []; a.push(fn); handlers.set(type, a); },
      removeEventListener(type, fn) { handlers.set(type, (handlers.get(type) || []).filter(x => x !== fn)); },
      dispatchEvent(event) { for (const fn of handlers.get(event.type) || []) fn(event); return true; },
      location: { origin: 'http://localhost:5173', href: 'http://localhost:5173/', reload() {} },
      setTimeout: (fn, ms) => setTimeout(fn, options.fastTimeout && (ms === 30000 || ms === 10_000) ? 10 : ms), clearTimeout,
    };
    const localStorage = {
      getItem(key) { return values.has(key) ? values.get(key) : null; },
      setItem(key, value) { const oldValue = this.getItem(key); const newValue = String(value); values.set(key, newValue); for (const [other, events] of listeners) if (other !== label) queueMicrotask(() => (events.get('storage') || []).forEach(fn => fn({ key, oldValue, newValue, storageArea: localStorage }))); },
      removeItem(key) { const oldValue = this.getItem(key); values.delete(key); for (const [other, events] of listeners) if (other !== label) queueMicrotask(() => (events.get('storage') || []).forEach(fn => fn({ key, oldValue, newValue: null, storageArea: localStorage }))); },
    };
    const context = vm.createContext({ window: win, localStorage, navigator: options.withoutLocks ? {} : { locks: lock }, fetch, Response, Headers, AbortController, DOMException, URL, crypto: require('node:crypto').webcrypto, atob, btoa, setTimeout, clearTimeout, queueMicrotask, console, CustomEvent: class { constructor(type, opts = {}) { this.type = type; this.detail = opts.detail; } } });
    const loaded = new Map();
    function load(relative) {
      const file = path.resolve(sourceRoot, 'apps/web/src/lib', relative.endsWith('.ts') ? relative : `${relative}.ts`);
      if (loaded.has(file)) return loaded.get(file).exports;
      let source = fs.readFileSync(file, 'utf8').replaceAll('import.meta.env.BASE_URL', '"/"');
      const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
      const module = { exports: {} }; loaded.set(file, module);
      const requireLocal = name => {
        if (!name.startsWith('.')) return projectRequire(name);
        return load(path.relative(path.resolve(sourceRoot, 'apps/web/src/lib'), path.resolve(path.dirname(file), name)));
      };
      const wrapper = vm.runInContext(`(function(exports, require, module) {${js}\n})`, context, { filename: file });
      wrapper(module.exports, requireLocal, module);
      return module.exports;
    }
    return { api: load('api'), vault: load('accountVault'), storage: load('storage') };
  }
  const next = async () => { for (let i = 0; !pending.length && i < 30; i++) await sleepTick(); assert.ok(pending.length, 'Expected a local synthetic request'); return pending.shift(); };
  return { tab, next, requests, values };
}
function user(id) { return { id, email: `${id}@fixture.invalid`, displayName: id, avatar: null, bio: null, createdAt: '2026-01-01T00:00:00.000Z' }; }
async function seed(a) {
  if (typeof a.storage.initializeAuthStore === 'function') await a.storage.initializeAuthStore();
  const expected = () => typeof a.storage.captureAuth === 'function' ? a.storage.captureAuth().identity : undefined;
  await a.vault.upsertAccountSession(user('alpha'), 'fixture-access-alpha', 'fixture-refresh-alpha', expected());
  await a.vault.upsertAccountSession(user('beta'), 'fixture-access-beta', 'fixture-refresh-beta', expected());
  assert.ok(await a.vault.activateStoredAccount('alpha'));
  if (typeof a.storage.bindDisplayedIdentity === 'function') a.storage.bindDisplayedIdentity(a.storage.captureAuth().identity);
}
async function activate(tab, id) {
  const result = await tab.vault.activateStoredAccount(id);
  if (result && typeof tab.storage.bindDisplayedIdentity === 'function') tab.storage.bindDisplayedIdentity(tab.storage.captureAuth().identity);
  return result;
}
function bind(tab) { if (typeof tab.storage.bindDisplayedIdentity === 'function') tab.storage.bindDisplayedIdentity(tab.storage.captureAuth().identity); }
function assertBeta(a) {
  assert.ok(a.vault.getActiveAccountId() === 'beta', 'Selected account changed unexpectedly');
  assert.ok(a.storage.getAccess() === 'fixture-access-beta', 'Another account access changed');
  assert.ok(a.storage.getRefresh() === 'fixture-refresh-beta', 'Another account refresh changed');
  const b = a.vault.listStoredAccounts().find(x => x.id === 'beta');
  assert.ok(b?.accessToken === 'fixture-access-beta' && b?.refreshToken === 'fixture-refresh-beta', 'Another account vault changed');
}

test('late successful refresh preserves selected B and rotates only A', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  const pending = a.api.refreshAccessToken(); const req = await w.next();
  assert.ok(await activate(b, 'beta'));
  req.control.resolve(Response.json({ accessToken: 'fixture-access-alpha-next', refreshToken: 'fixture-refresh-alpha-next' }));
  await pending.catch(error => { assert.ok(error?.name === 'AuthStateChangedError', 'Unexpected refresh failure'); }); assertBeta(b);
  const updated = b.vault.listStoredAccounts().find(x => x.id === 'alpha');
  assert.ok(updated?.accessToken === 'fixture-access-alpha-next' && updated?.refreshToken === 'fixture-refresh-alpha-next', 'Rotated session was not preserved for its original account');
});

test('late refresh rejection must not clear a newly selected account', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  const pending = a.api.refreshAccessToken(); const req = await w.next();
  assert.ok(await activate(b, 'beta'));
  req.control.resolve(Response.json({}, { status: 401 }));
  await pending.catch(error => { assert.ok(error?.name === 'AuthStateChangedError', 'Unexpected refresh failure'); }); assertBeta(b);
});

test('a stale mutation 401 is never retried as another account', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  const pending = a.api.api('/api/fixture/mutate', { method: 'POST', body: '{}' }).catch(() => null);
  const req = await w.next(); assert.ok(await activate(b, 'beta'));
  req.control.resolve(Response.json({}, { status: 401 }));
  // Resolve hypothetical follow-on refresh/retry so that the test cannot hang.
  for (let i = 0; i < 15; i++) { await sleepTick(); for (const call of w.requests) if (call !== req && !call.done) { call.done = true; call.control.resolve(call.url.includes('/refresh') ? Response.json({ accessToken: 'fixture-access-beta-next', refreshToken: 'fixture-refresh-beta-next' }) : Response.json({})); } }
  await pending;
  assert.ok(!w.requests.some(x => x !== req && x.url.includes('/mutate')), 'Stale mutation was retried after account switch');
  assertBeta(b);
});

test('A to B to A makes a response from the original selection stale', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  let delivered = false;
  const pending = a.api.api('/api/fixture/read').then(() => { delivered = true; }).catch(() => {});
  const req = await w.next(); assert.ok(await activate(b, 'beta')); assert.ok(await activate(b, 'alpha'));
  req.control.resolve(Response.json({ fixture: true })); await pending;
  assert.ok(!delivered, 'Response from an earlier selection reached the UI');
});

test('old rendered UI cannot request data after selection changes even before storage event', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  await activate(b, 'beta');
  await assert.rejects(a.api.api('/api/fixture/mutate', { method: 'POST', body: '{}' }), e => e?.name === 'AuthStateChangedError');
  assert.equal(w.requests.length, 0, 'Old UI sent a request after shared selection changed');
});

test('response body finishing after account switch is rejected', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  let bodyController;
  const body = new ReadableStream({ start(controller) { bodyController = controller; } });
  const pending = a.api.apiJson('/api/fixture/read').then(() => 'delivered', error => error?.name);
  const req = await w.next();
  req.control.resolve(new Response(body, { headers: { 'content-type': 'application/json' } }));
  await sleepTick();
  await activate(b, 'beta');
  bodyController.enqueue(new TextEncoder().encode('{"fixture":true}')); bodyController.close();
  assert.equal(await pending, 'AuthStateChangedError');
  assertBeta(b);
});

test('late rollback of selection B never overrides a later selection C', async t => {
  const w = world(), a = w.tab('one'), b = w.tab('two'), c = w.tab('three'); await seed(a);
  if (typeof a.storage.captureAuth !== 'function') { t.skip('candidate-only API'); return; }
  await a.vault.upsertAccountSession(user('gamma'), 'fixture-access-gamma', 'fixture-refresh-gamma', a.storage.captureAuth().identity);
  await activate(a, 'alpha');
  const selected = await b.vault.activateStoredAccount('beta');
  assert.ok(selected?.selectionIdentity, 'Selection must return its atomic identity');
  await activate(c, 'gamma');
  assert.equal(await b.vault.restoreSelectionIfCurrent(selected.selectionIdentity, 'alpha'), false);
  assert.ok(c.vault.getActiveAccountId() === 'gamma' && c.storage.getAccess() === 'fixture-access-gamma', 'Later selection was overridden');
});

test('two tabs refreshing one session share one token rotation', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  bind(b);
  const first = a.api.refreshAccessToken();
  const second = b.api.refreshAccessToken();
  const req = await w.next();
  for (let i = 0; i < 5; i++) await sleepTick();
  req.control.resolve(Response.json({ accessToken: 'fixture-access-alpha-next', refreshToken: 'fixture-refresh-alpha-next' }));
  for (let i = 0; i < 15; i++) { await sleepTick(); for (const call of w.requests) if (call !== req && !call.done) { call.done = true; call.control.resolve(Response.json({}, { status: 401 })); } }
  await Promise.allSettled([first, second]);
  assert.ok(w.requests.filter(x => x.url.includes('/refresh')).length === 1, 'Multiple refresh requests rotated the same session');
  assert.ok(a.storage.getAccess() === 'fixture-access-alpha-next', 'Rotated access was not preserved');
});

test('a network error during old refresh does not clear a different active account', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  const pending = a.api.refreshAccessToken().catch(() => null); const req = await w.next();
  assert.ok(await activate(b, 'beta'));
  req.control.reject(new Error('synthetic network failure'));
  await pending; assertBeta(b);
});

test('unknown refresh outcome is never replayed after opening a new tab', async () => {
  // Let the cross-tab rotation grace period expire before asserting no replay.
  const w = world({ fastTimeout: true }), a = w.tab('one'); await seed(a);
  const pending = a.api.refreshAccessToken().catch(() => null); const req = await w.next();
  req.control.reject(new Error('synthetic network timeout after possible server rotation'));
  await pending;
  const reloaded = w.tab('after-reload');
  if (typeof reloaded.storage.initializeAuthStore === 'function') await reloaded.storage.initializeAuthStore();
  bind(reloaded);
  const retry = reloaded.api.refreshAccessToken().then(() => 'settled', () => 'rejected');
  const result = await Promise.race([retry, new Promise(resolve => setTimeout(() => resolve('timed-out'), 100))]);
  assert.equal(result, 'rejected', 'Unconfirmed rotation must require a new login');
  assert.ok(w.requests.length === 1, 'Consumed refresh token was replayed');
});

test('refresh timeout covers slow response body and prohibits replay', async () => {
  const w = world({ fastTimeout: true }), a = w.tab('one'); await seed(a);
  const pending = a.api.refreshAccessToken().then(() => 'settled', e => e?.name || 'rejected');
  const req = await w.next();
  req.control.resolve({ ok: true, json: () => new Promise((resolve, reject) => {
    if (req.signal?.aborted) reject(new Error('synthetic abort'));
    else req.signal?.addEventListener('abort', () => reject(new Error('synthetic abort')), { once: true });
  }) });
  const result = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('timed-out'), 150))]);
  assert.ok(result !== 'timed-out', 'Refresh body was not covered by timeout');
  await a.api.refreshAccessToken().catch(() => {});
  assert.equal(w.requests.length, 1, 'Potentially consumed refresh was replayed');
});

test('refreshes of distinct accounts do not hold a global lock across network', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  const first = a.api.refreshAccessToken().catch(() => null); const firstReq = await w.next();
  assert.ok(await activate(b, 'beta'));
  const second = b.api.refreshAccessToken().catch(() => null); const secondReq = await w.next();
  firstReq.control.resolve(Response.json({ accessToken: 'fixture-access-alpha-next', refreshToken: 'fixture-refresh-alpha-next' }));
  secondReq.control.resolve(Response.json({ accessToken: 'fixture-access-beta-next', refreshToken: 'fixture-refresh-beta-next' }));
  await Promise.all([first, second]);
  const rows = b.vault.listStoredAccounts();
  assert.ok(rows.find(x => x.id === 'alpha')?.refreshToken === 'fixture-refresh-alpha-next', 'Old session rotation lost');
  assert.ok(rows.find(x => x.id === 'beta')?.refreshToken === 'fixture-refresh-beta-next', 'Active session rotation lost');
});

test('removed account is never restored by its late successful refresh', async () => {
  const w = world(), a = w.tab('one'), b = w.tab('two'); await seed(a);
  const pending = a.api.refreshAccessToken().catch(() => null); const req = await w.next();
  assert.ok(await activate(b, 'beta'));
  await b.vault.removeStoredAccount('alpha');
  req.control.resolve(Response.json({ accessToken: 'fixture-access-alpha-next', refreshToken: 'fixture-refresh-alpha-next' }));
  await pending;
  assertBeta(b);
  assert.ok(!b.vault.listStoredAccounts().some(x => x.id === 'alpha'), 'Removed account unexpectedly returned');
});

test('initialization fails closed if cross-tab locking is unavailable', async t => {
  const w = world({ withoutLocks: true }), a = w.tab('one');
  if (typeof a.storage.initializeAuthStore !== 'function') { t.skip('candidate-only API'); return; }
  await assert.rejects(a.storage.initializeAuthStore(), e => e?.name === 'AuthCoordinationUnavailableError');
  assert.equal(w.requests.length, 0);
});

test('legacy session migration preserves both accounts and does not erase old state', async t => {
  const w = world(), a = w.tab('one');
  if (typeof a.storage.initializeAuthStore !== 'function') { t.skip('candidate-only API'); return; }
  const token = `fixture.${Buffer.from(JSON.stringify({ sub: 'alpha' })).toString('base64url')}.fixture`;
  const legacy = [
    { id: 'alpha', user: user('alpha'), accessToken: token, refreshToken: 'fixture-refresh-alpha', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'beta', user: user('beta'), accessToken: 'fixture-access-beta', refreshToken: 'fixture-refresh-beta', updatedAt: '2026-01-01T00:00:00Z' },
  ];
  const saved = JSON.stringify(legacy);
  w.values.set('ec.auth.accounts.v1', saved);
  w.values.set('ec.auth.activeAccount.v1', 'alpha');
  w.values.set('eclipse_chat_access', token);
  w.values.set('eclipse_chat_refresh', 'fixture-refresh-alpha');
  await a.storage.initializeAuthStore();
  bind(a);
  assert.ok(a.vault.getActiveAccountId() === 'alpha');
  assert.ok(a.vault.listStoredAccounts().length === 2);
  assert.ok(a.storage.getAccess() === token);
  assert.ok(w.values.get('ec.auth.accounts.v1') === saved, 'Legacy data was removed');
});

test('legacy mismatch fails closed without rewriting original data', async t => {
  const w = world(), a = w.tab('one');
  if (typeof a.storage.initializeAuthStore !== 'function') { t.skip('candidate-only API'); return; }
  const token = `fixture.${Buffer.from(JSON.stringify({ sub: 'beta' })).toString('base64url')}.fixture`;
  const saved = JSON.stringify([{ id: 'alpha', user: user('alpha'), accessToken: 'fixture-old', refreshToken: 'fixture-old-refresh', updatedAt: '2026-01-01T00:00:00Z' }]);
  w.values.set('ec.auth.accounts.v1', saved);
  w.values.set('ec.auth.activeAccount.v1', 'alpha');
  w.values.set('eclipse_chat_access', token);
  w.values.set('eclipse_chat_refresh', 'fixture-refresh');
  await assert.rejects(a.storage.initializeAuthStore(), e => e?.name === 'AuthCoordinationUnavailableError');
  assert.ok(w.values.get('ec.auth.accounts.v1') === saved);
  assert.ok(w.values.get('eclipse_chat_access') === token);
  assert.ok(!w.values.has('ec.auth.state.v2'));
});
