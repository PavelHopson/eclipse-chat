import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../apps/web/public/sw.js', import.meta.url), 'utf8');
const release = source.match(/const SW_VERSION = "([^"]+)"/)?.[1];
const version = `eclipse-chat-${encodeURIComponent("/eclipse-chat/")}-${release.slice("eclipse-".length)}`;
assert.ok(version, 'Service Worker version must exist');

function createWorker(seedNames = [], failure = {}, scope = "/eclipse-chat/") {
  const handlers = new Map();
  const data = new Map(seedNames.map((name) => [name, new Map()]));
  const deleted = [];
  const opened = [];
  const requests = [];
  let claimed = false;
  let warnings = 0;
  const caches = {
    async keys() { if (failure.list) throw new Error("private marker"); return [...data.keys()]; },
    async delete(name) { if (failure.delete) throw new Error("private marker"); deleted.push(name); return data.delete(name); },
    async open(name) {
      if (failure.open) throw new Error("private marker");
      opened.push(name);
      if (!data.has(name)) data.set(name, new Map());
      const entries = data.get(name);
      return {
        async addAll() {},
        async match(request) { return entries.get(typeof request === 'string' ? request : request.url); },
        async keys() { if (failure.entries) throw new Error("private marker"); return [...entries.keys()].map((url) => new Request(url)); },
        async delete(request) { if (failure.entryDelete) throw new Error("private marker"); return entries.delete(typeof request === 'string' ? request : request.url); },
        async put(request, response) { entries.set(typeof request === 'string' ? request : request.url, response); },
      };
    },
  };
  const self = {
    location: { origin: 'https://example.test' },
    registration: { scope: `https://example.test${scope}` },
    clients: { async claim() { claimed = true; } },
    async skipWaiting() {},
    addEventListener(name, handler) { handlers.set(name, handler); },
  };
  const fetch = async (request) => {
    requests.push(request);
    if (request.url.includes('network-failure')) throw new TypeError('network unavailable');
    return new Response('network response', { status: 200 });
  };
  vm.runInNewContext(source, { self, caches, fetch, URL, Request, Response, Headers, console: { warn(message) { assert.doesNotMatch(message, /private marker/); warnings++; } }, setTimeout, clearTimeout });
  async function activate() {
    let promise;
    handlers.get('activate')({ waitUntil(value) { promise = value; } });
    assert.ok(promise);
    await promise;
  }
  async function request(url, { accept = '', mode = 'cors', headers = {}, credentials = 'same-origin' } = {}) {
    let promise;
    const req = new Request(url, { headers: { ...headers, accept }, credentials });
    if (mode === 'navigate') Object.defineProperty(req, 'mode', { value: 'navigate' });
    handlers.get('fetch')({ request: req, respondWith(value) { promise = Promise.resolve(value); } });
    return { intercepted: Boolean(promise), response: await (promise ?? fetch(req)) };
  }
  return { activate, request, data, deleted, opened, requests, isClaimed: () => claimed, warnings: () => warnings };
}

test('activation isolates own caches and preserves all shared legacy entries', async () => {
  const names = [`${version}-uploads`, 'eclipse-v1.1.0-uploads', `${version}-shell`, `${version}-assets`, 'eclipse-chat-%2Fother%2F-v0.1-assets', 'another-product-uploads', 'star-crm-static'];
  const worker = createWorker(names);
  const encoded = 'https://example.test/eclipse-chat/%75ploads%2Fattachments%2Fprivate.png';
  const nested = 'https://example.test/eclipse-chat/%2575ploads%252Fattachments%252Fprivate.png';
  const deep = 'https://example.test/eclipse-chat/%25252575ploads%2525252Fattachments%2525252Fprivate.png';
  const malformed = 'https://example.test/eclipse-chat/%zz/private.png';
  const normal = 'https://example.test/eclipse-chat/assets/main.js';
  const shell = worker.data.get(`${version}-shell`);
  const assets = worker.data.get(`${version}-assets`);
  const other = worker.data.get('another-product-uploads');
  const legacy = worker.data.get('eclipse-v1.1.0-uploads');
  const scoped = 'https://example.test/eclipse-chat/%75ploads%2Fattachments%2Fold.png';
  const foreign = 'https://example.test/another-product/uploads/private.png';
  const nestedProduct = 'https://example.test/eclipse-chat/other/uploads/private.png';
  const ambiguous = 'https://example.test/%zz/uploads/private.png';
  legacy.set(scoped, new Response('chat')); legacy.set(foreign, new Response('other')); legacy.set(nestedProduct, new Response('nested other')); legacy.set(ambiguous, new Response('uncertain'));
  legacy.set('https://other.test/eclipse-chat/uploads/private.png', new Response('different origin'));
  shell.set(encoded, new Response('old-private'));
  assets.set(encoded, new Response('old-private'));
  assets.set(nested, new Response('old-private'));
  assets.set(deep, new Response('old-private'));
  assets.set(malformed, new Response('ambiguous'));
  assets.set(normal, new Response('normal'));
  other.set(encoded, new Response('other-product'));
  await worker.activate();
  assert.equal(shell.has(encoded), false);
  assert.equal(assets.has(encoded), false);
  assert.equal(assets.has(nested), false);
  assert.equal(assets.has(deep), false);
  assert.equal(assets.has(malformed), false);
  assert.equal(assets.has(normal), true);
  assert.equal(other.has(encoded), true);
  assert.equal(worker.data.has(`${version}-uploads`), false);
  assert.equal(worker.data.has('eclipse-v1.1.0-uploads'), true);
  assert.equal(worker.opened.includes('eclipse-v1.1.0-uploads'), false);
  assert.equal(legacy.has(scoped), true);
  assert.equal(legacy.has(foreign), true);
  assert.equal(legacy.has(nestedProduct), true);
  assert.equal(legacy.has(ambiguous), true);
  assert.equal(legacy.has('https://other.test/eclipse-chat/uploads/private.png'), true);
  assert.equal(worker.data.has('eclipse-chat-%2Fother%2F-v0.1-assets'), true);
  for (const retained of [`${version}-shell`, `${version}-assets`, 'another-product-uploads', 'star-crm-static']) assert.equal(worker.data.has(retained), true, retained);
  assert.equal(worker.isClaimed(), true);
});

test('root scope cannot claim legacy entries and preserves another Chat scope', async () => {
  const name = 'eclipse-v1.0-uploads';
  const worker = createWorker([name, 'eclipse-chat-%2Feclipse-chat%2F-v1.0-assets'], {}, '/');
  const entry = 'https://example.test/uploads/private.png';
  worker.data.get(name).set(entry, new Response('uncertain'));
  await worker.activate();
  assert.equal(worker.data.get(name).has(entry), true);
  assert.equal(worker.data.has('eclipse-chat-%2Feclipse-chat%2F-v1.0-assets'), true);
});

test('uploads bypass all service-worker caches, including encoded separators and navigations', async () => {
  const worker = createWorker([`${version}-uploads`, `${version}-assets`]);
  const urls = [
    'https://example.test/uploads/attachments/a.png',
    'https://example.test/eclipse-chat/uploads/attachments/a.png',
    'https://example.test/eclipse-chat/%75ploads%2Fattachments%2Fa.png',
    'https://example.test/eclipse-chat/%2575ploads%252Fattachments%252Fa.png',
    'https://example.test/eclipse-chat/%25252575ploads%2525252Fattachments%2525252Fa.png',
    'https://example.test/eclipse-chat/uploads/attachments/a%zz.png',
    'https://example.test/eclipse-chat/uploads%5cattachments%5ca.png',
    'https://example.test/eclipse-chat/uploads',
    'https://example.test/eclipse-chat/uploads/api/asset.png',
    'https://example.test/eclipse-chat/uploads/src/asset.png',
    'https://example.test/eclipse-chat/%zz/file.png',
  ];
  for (const url of urls) {
    const { intercepted, response } = await worker.request(url, { accept: 'text/html', mode: 'navigate' });
    assert.equal(intercepted, true, url);
    assert.equal(await response.text(), 'network response');
  }
  assert.equal(worker.opened.length, 0);
  assert.equal(worker.requests.length, urls.length);
  for (const request of worker.requests) assert.equal(request.cache, 'no-store');
  await worker.request('https://example.test/eclipse-chat/uploads/audio.mp3', { headers: { Range: 'bytes=4-9' }, credentials: 'include' });
  const range = worker.requests.at(-1);
  assert.equal(range.headers.get('range'), 'bytes=4-9');
  assert.equal(range.credentials, 'include');
  assert.equal(range.method, 'GET');
  await assert.rejects(worker.request('https://example.test/uploads/network-failure.png'), /network unavailable/);
});

test('other origins bypass the worker without changing CORS behavior', async () => {
  const worker = createWorker();
  const result = await worker.request('https://other.test/uploads/image.png');
  assert.equal(result.intercepted, false);
  assert.equal(worker.requests.at(-1).cache, 'default');
});

test('cache storage failures warn without private details and still activate network-only protection', async () => {
  for (const type of ['list', 'delete', 'open', 'entries', 'entryDelete']) {
    const worker = createWorker([`${version}-assets`, `${version}-uploads`], { [type]: true });
    worker.data.get(`${version}-assets`).set('https://example.test/uploads/private.png', new Response('private'));
    await worker.activate();
    assert.equal(worker.isClaimed(), true, type);
    assert.equal(worker.warnings(), 1, type);
    const result = await worker.request('https://example.test/uploads/private.png');
    assert.equal(result.intercepted, true, type);
    assert.equal(worker.requests.at(-1).cache, 'no-store', type);
    assert.equal(await result.response.text(), 'network response');
  }
});

test('only scoped, immutable Vite scripts and styles avoid a second background request', async () => {
  const cache = `${version}-assets`;
  const base = 'https://example.test/eclipse-chat/assets/';
  const js = base + 'AppShell-a122b_4-.js';
  const policy = 'public, max-age=31536000, immutable';
  for (const [url, type, directive, headers, fetchCount] of [
    [js, 'application/javascript', policy, {}, 0],
    [base + 'index-a122b345.css', 'text/css; charset=utf-8', policy, {}, 0],
    [js, 'text/html', policy, {}, 1],
    [js, 'text/javascript', 'public, max-age=300', {}, 1],
    [js, 'text/javascript', policy + ', no-cache', {}, 1],
    [js, 'text/javascript', 'private, immutable', {}, 1],
    [js, 'text/javascript', policy, { 'cache-control': 'no-cache' }, 1],
    [js + '?reload=1', 'text/javascript', policy, {}, 1],
    [base + 'main.js', 'text/javascript', policy, {}, 1],
    [js.replace('/eclipse-chat/', '/another/'), 'text/javascript', policy, {}, 1],
  ]) {
    const worker = createWorker([cache]);
    worker.data.get(cache).set(url, new Response('cached', {
      headers: { 'content-type': type, 'cache-control': directive },
    }));
    const { response } = await worker.request(url, { headers });
    assert.equal(await response.text(), 'cached');
    assert.equal(worker.requests.length, fetchCount, url);
  }
});

test('missing bundle or unavailable cache storage still uses the network', async () => {
  for (const failure of [{}, { open: true }]) {
    const worker = createWorker([], failure);
    const { response } = await worker.request('https://example.test/eclipse-chat/assets/index-a122b345.js');
    assert.equal(await response.text(), 'network response');
    assert.equal(worker.requests.length, 1);
  }
});

test('unrelated static and navigation routes keep their existing cache strategies', async () => {
  const worker = createWorker();
  const staticResult = await worker.request('https://example.test/eclipse-chat/assets/main.js');
  assert.equal(staticResult.intercepted, true);
  assert.equal(await staticResult.response.text(), 'network response');
  assert.ok(worker.opened.includes(`${version}-assets`));
  const navigation = await worker.request('https://example.test/eclipse-chat/', { mode: 'navigate', accept: 'text/html' });
  assert.equal(navigation.intercepted, true);
  assert.equal(await navigation.response.text(), 'network response');
  assert.ok(worker.opened.includes(`${version}-shell`));
  const api = await worker.request('https://example.test/eclipse-chat/api/health');
  assert.equal(api.intercepted, false);
});
