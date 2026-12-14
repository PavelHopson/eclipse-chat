import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const path = new URL("../../apps/web/src/hooks/useAttachmentAccess.ts", import.meta.url);
const script = new vm.Script(ts.transpileModule(
  readFileSync(path, "utf8").replaceAll("import.meta.env.BASE_URL", '"/eclipse-chat/"').replaceAll("import.meta.env.DEV", "false"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText);
const selector = "a".repeat(22);
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const events = new EventTarget();
  const timers = new Map();
  events.setTimeout = (fn, delay) => { const id = Symbol(); timers.set(id, { fn, delay }); return id; };
  events.clearTimeout = id => timers.delete(id);
  const calls = [];
  let component;
  const session = {
    identity: { accountId: "alice", revision: 1, generation: "g1" },
    account: { refreshToken: "test-rotation-1", updatedAt: "first" },
    post: () => ({ mediaSessionId: selector }),
  };
  const modules = {
    react: {
      useState: initial => {
        const self = component;
        self.value = initial;
        return [initial, next => { self.value = next; }];
      },
      useEffect: effect => { component.unmount = effect(); },
    },
    "../lib/api": {
      apiPath: p => "/eclipse-chat/" + p,
      async apiJson(url, options) {
        calls.push({ url, ...options });
        if (options.method === "POST") return session.post();
        assert.equal(url, "/api/auth/me");
        return {};
      },
    },
    "../lib/storage": {
      AUTH_STATE_KEY: "qa-auth",
      AUTH_STATE_EVENT: "account-change",
      captureDisplayedAuth: () => session,
      assertDisplayedIdentity: identity => { if (identity !== session.identity) throw new Error("account changed"); },
    },
  };
  const hooks = {};
  script.runInNewContext({ exports: hooks, require: id => modules[id], window: events, document: new EventTarget(), AbortController });
  function mount(required = true) {
    component = {};
    component.retry = hooks.useAttachmentAccess(required).retry;
    return component;
  }
  return { hooks, mount, events, calls, timers, session };
}

test("all persisted file URLs use a selector without a public fallback", () => {
  const { hooks, mount, calls } = setup();
  const file = { id: "file-1", url: "/uploads/attachments/x.jpg", thumbnailUrl: "/uploads/attachments/x.webp" };
  const url = "/eclipse-chat/api/attachments/file-1/content?mediaSessionId=" + selector;
  assert.equal(hooks.attachmentSource(file, null), null);
  assert.equal(hooks.attachmentSource(file, "bad-selector"), null);
  assert.equal(hooks.attachmentSource({ ...file, id: "../bad" }, selector), null);
  assert.equal(hooks.attachmentSource(file, selector), url);
  assert.equal(hooks.attachmentSource(file, selector, true), url + "&variant=thumbnail");
  const draft = { id: "local-att-1", url: "blob:local" };
  assert.equal(hooks.attachmentSource(draft, null), draft.url);
  mount(hooks.needsAttachmentSession(draft));
  assert.equal(calls.length, 0);
});

test("rooms share a bootstrap and renewal, including a quick departure and return", async () => {
  const { mount, calls, timers } = setup();
  const a = mount(), b = mount();
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "/api/auth/media-session");
  assert.equal(calls[1].method, "POST");
  assert.equal(JSON.parse(calls[1].body).refreshToken, "test-rotation-1");
  assert.equal(calls[1].credentials, "same-origin");
  assert.equal(calls[1].cache, "no-store");
  assert.equal(calls[1].redirect, "error");
  assert.equal(a.value.selector, selector);
  assert.equal(b.value.selector, selector);
  a.unmount(); b.unmount();
  assert.equal(timers.size, 0);
  const c = mount();
  assert.equal(c.value.selector, selector);
  assert.equal(calls.length, 2);
  const [renew] = timers.values();
  assert.equal(renew.delay > 710000 && renew.delay <= 720000, true);
  await renew.fn();
  assert.equal(calls.length, 4);
  c.unmount();
  assert.equal(timers.size, 0);
});

test("late response from a previous identity cannot grant the next account access", async () => {
  const { mount, events, session, calls } = setup();
  let resolve;
  session.post = () => new Promise(done => { resolve = done; });
  const a = mount();
  await tick();
  session.identity = { accountId: "bob", revision: 2, generation: "g2" };
  events.dispatchEvent(Object.assign(new Event("storage"), { key: "qa-auth" }));
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(a.value.signedOut, true);
  a.unmount();
  session.account = { refreshToken: "bob-test", updatedAt: "second" };
  session.post = () => ({ mediaSessionId: "b".repeat(22) });
  const b = mount();
  assert.equal(b.value.selector, null);
  await tick();
  resolve({ mediaSessionId: selector });
  await tick();
  assert.equal(b.value.selector, "b".repeat(22));
  assert.equal(JSON.parse(calls.at(-1).body).refreshToken, "bob-test");
  b.unmount();
});

test("offline and invalid responses stay closed until retry or reconnect", async () => {
  const { mount, events, session, calls } = setup();
  session.post = () => { throw new Error("offline"); };
  const a = mount();
  await tick();
  assert.equal(a.value.failed, true);
  assert.equal(calls.length, 2);
  session.post = () => ({ mediaSessionId: "invalid" });
  await a.retry();
  assert.equal(a.value.selector, null);
  assert.equal(a.value.failed, true);
  session.post = () => ({ mediaSessionId: selector });
  events.dispatchEvent(new Event("online"));
  await tick();
  assert.equal(a.value.selector, selector);
  a.unmount();
  events.dispatchEvent(new Event("online"));
  assert.equal(calls.length, 6);
});

test("same-tab rotation uses the new token and sign-out hides active URLs", async () => {
  const { mount, events, session, calls } = setup();
  const a = mount();
  await tick();
  session.account = { refreshToken: "test-rotation-2", updatedAt: "second" };
  session.post = () => ({ mediaSessionId: "c".repeat(22) });
  events.dispatchEvent(new Event("account-change"));
  await tick();
  assert.equal(a.value.selector, "c".repeat(22));
  assert.equal(JSON.parse(calls.at(-1).body).refreshToken, "test-rotation-2");
  session.identity = { accountId: null, revision: 2, generation: null };
  session.account = null;
  events.dispatchEvent(new Event("account-change"));
  assert.equal(a.value.selector, null);
  assert.equal(a.value.signedOut, true);
  a.unmount();
  assert.equal(mount().value.signedOut, true);
});

test("unmount cancels the last in-flight request and ignores its result", async () => {
  const { mount, calls, timers } = setup();
  const a = mount();
  a.unmount();
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(timers.size, 0);
});
