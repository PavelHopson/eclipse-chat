import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const nginxPath = new URL('../nginx/eclipse-chat.conf', import.meta.url);
const indexPath = new URL('../../apps/web/index.html', import.meta.url);
const bootPath = new URL('../../apps/web/public/boot-preferences.js', import.meta.url);

const locationBody = (source, prefix) => {
  const marker = 'location ^~ ' + prefix + ' {';
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, 'missing ' + prefix + ' location');

  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  assert.fail('unterminated ' + prefix + ' location');
};

test('nginx serves the application with a strict browser security contract', async () => {
  const source = await readFile(nginxPath, 'utf8');
  const app = locationBody(source, '/eclipse-chat/');
  const assets = locationBody(source, '/eclipse-chat/assets/');
  const uploads = locationBody(source, '/eclipse-chat/uploads/');

  assert.match(app, /Content-Security-Policy/);
  assert.match(app, /script-src 'self'/);
  assert.match(app, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.doesNotMatch(app, /script-src[^;]*'unsafe-eval'/);
  assert.doesNotMatch(app, /script-src[^;]*'unsafe-inline'/);
  assert.match(app, /frame-ancestors 'none'/);
  assert.match(app, /object-src 'none'/);
  assert.match(app, /frame-src https:\/\/www\.youtube-nocookie\.com https:\/\/www\.youtube\.com/);
  assert.match(app, /Permissions-Policy "camera=\(self\), microphone=\(self\)/);
  assert.match(app, /X-Content-Type-Options "nosniff"/);
  assert.match(app, /Referrer-Policy "strict-origin-when-cross-origin"/);
  assert.match(app, /X-Frame-Options "DENY"/);
  assert.match(app, /gzip on/);
  assert.match(app, /application\/manifest\+json/);

  assert.match(assets, /Cache-Control "public, max-age=31536000, immutable"/);
  assert.match(assets, /gzip on/);
  assert.match(assets, /X-Content-Type-Options "nosniff"/);

  assert.match(uploads, /Cache-Control "public, max-age=3600"/);
  assert.match(uploads, /Content-Security-Policy "default-src 'none'/);
  assert.match(uploads, /sandbox; frame-ancestors 'none'/);
  assert.match(uploads, /Cross-Origin-Resource-Policy "same-origin"/);
  assert.match(uploads, /X-Content-Type-Options "nosniff"/);
  assert.match(uploads, /Referrer-Policy "strict-origin-when-cross-origin"/);
  assert.match(uploads, /X-Frame-Options "DENY"/);
});

test('theme bootstrap remains CSP-compatible', async () => {
  const [html, boot] = await Promise.all([
    readFile(indexPath, 'utf8'),
    readFile(bootPath, 'utf8'),
  ]);

  assert.match(html, /<script src="\.\/boot-preferences\.js"><\/script>/);
  assert.doesNotMatch(html, /<script>\s*\(function/);
  assert.match(boot, /setAttribute\('data-density'/);
  assert.match(boot, /setAttribute\('data-ec-theme'/);
  assert.match(boot, /setAttribute\('data-focus-dim'/);
});

test('raw message storage is never served by the uploads alias or the application', async () => {
  const config = await readFile(nginxPath, 'utf8');
  const deny = locationBody(config, '/eclipse-chat/uploads/attachments');
  assert.match(deny, /return 404;/);
  assert.match(deny, /Cache-Control "private, no-store, max-age=0" always/);
  assert.doesNotMatch(deny, /\b(alias|root|proxy_pass|try_files)\s/);
  assert.match(locationBody(config, '/eclipse-chat/api/'), /proxy_pass/);
  const server = await readFile(new URL('../../apps/server/src/index.ts', import.meta.url), 'utf8');
  assert.match(server, /prefix: "\/uploads\/",\s+allowedPath: isPublicUpload,/);
  assert.match(server, /await registerPrivateAttachmentRoutes\(app\)/);
});

test("media release rejects mismatched origins and cookie paths before migration", async () => {
  const { runInNewContext } = await import("node:vm");
  const deploy = await readFile(new URL("./deploy.sh", import.meta.url), "utf8");
  const preflight = deploy.split("<<'CHAT_MEDIA_PREFLIGHT'\n")[1]?.split("\nCHAT_MEDIA_PREFLIGHT")[0];
  assert.ok(preflight && deploy.indexOf("CHAT_MEDIA_PREFLIGHT") < deploy.indexOf("npx prisma migrate deploy"));
  const validate = env => runInNewContext(preflight.replace('import "dotenv/config";', ''), { process: { env }, URL });
  const base = { CORS_ORIGIN: "https://chat.example.invalid", SMOKE_BASE_URL: "https://chat.example.invalid/eclipse-chat" };
  validate(base);
  validate({ ...base, PUBLIC_WEB_ORIGIN: base.CORS_ORIGIN, MEDIA_COOKIE_PATH: "/eclipse-chat/api/attachments/" });
  for (const change of [{ CORS_ORIGIN: "" }, { PUBLIC_WEB_ORIGIN: "https://other.invalid" },
    { MEDIA_COOKIE_PATH: "/api/attachments/" }, { VITE_BASE_PATH: "/" }, { SMOKE_BASE_URL: "http://chat.example.invalid/eclipse-chat" }]) {
    assert.throws(() => validate({ ...base, ...change }), /Chat media origin or cookie path/);
  }
});

test("nginx preserves private errors and media smoke checks both layers", async () => {
  const api = locationBody(await readFile(nginxPath, "utf8"), "/eclipse-chat/api/");
  assert.match(api, /proxy_cache off;/);
  assert.match(api, /proxy_intercept_errors off;/);
  const smoke = await readFile(new URL("./smoke.sh", import.meta.url), "utf8");
  assert.match(smoke, /SW_VERSION = .*eclipse-v\$EXPECTED_VERSION/);
  assert.match(smoke, /check_private_route 'uploads\/attachments\/[^']+' 404/);
  assert.match(smoke, /check_private_route 'api\/attachments\/[^']+content' 401/);
  assert.match(smoke, /check_private_route 'api\/attachments\/[^']+thumbnail' 401/);
  assert.match(smoke, /cache-control:.*no-store/);
});
