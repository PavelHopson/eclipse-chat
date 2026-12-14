// Runtime compatibility checks for the existing web client; no production requests.
// Node 24+, PLAYWRIGHT_MODULE points to an installed playwright package.
import { stripTypeScriptTypes, createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const modules=new Map();
for(const name of ['api','storage','accountVault','browserLocks','updateDraftRecovery']) {
 const source=await readFile(new URL(`../../apps/web/src/lib/${name}.ts`,import.meta.url),'utf8');
 modules.set('/'+name,stripTypeScriptTypes(source.replaceAll('import.meta.env.BASE_URL','"/"'),{mode:'transform'}));
}
const server=http.createServer((req,res)=>{const body=modules.get(req.url);res.setHeader('content-type',body?'application/javascript':'text/html');res.end(body||'<!doctype html><title>Identity compatibility QA</title>');});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
const checks=[];
const origin = `http://127.0.0.1:${server.address().port}`;

async function openTab(context, backend) {
 const page = await context.newPage();
 await page.addInitScript(mode => {
  if (mode !== 'native') Object.defineProperty(navigator, 'locks', {value:undefined});
  if (mode === 'blocked') Object.defineProperty(window, 'indexedDB', {get() { throw new DOMException('Denied', 'SecurityError'); }});
  if (mode === 'missing') Object.defineProperty(window, 'indexedDB', {value:null});
 }, backend);
 await page.goto(origin);
 await page.evaluate(async () => {
  window.store = await import('/storage');
  window.vault = await import('/accountVault');
  window.drafts = await import('/updateDraftRecovery');
  window.api = await import('/api');
 });
 return page;
}

async function concurrentTabs(secondBackend) {
 const context = await browser.newContext();
 try {
  const pages = await Promise.all(['fallback',secondBackend].map(mode => openTab(context, mode)));
  const [a,b] = pages;
  await Promise.all(pages.map(page => page.evaluate(async () => {
   await store.initializeAuthStore();
   window.expected = store.captureAuth().identity;
   await drafts.startDraftOwner();
  })));
  const results = await Promise.all(pages.map((page, i) => page.evaluate(async id => {
   try {
    await vault.upsertAccountSession({id},'fixture-access','fixture-refresh',expected);
    return 'saved';
   } catch (e) { return e.name; }
  }, 'qa'+i)));
  assert.deepEqual(results.sort(), ['AuthStateChangedError','saved']);
  // Delay the visibility marker in a real renderer. A stale local snapshot
  // must not enter the callback, and retrying the lock must not replay it.
  assert.deepEqual(await a.evaluate(async () => {
   const original = Storage.prototype.getItem;
   let reads = 0, calls = 0, enteredAt = 0;
   Storage.prototype.getItem = function(key) {
    if (key === 'eclipse-chat:coordination:v1:visible' && ++reads === 1) return 'previous-write';
    return original.call(this, key);
   };
   try {
    await store.withAuthMutation(state => {
     calls++;
     enteredAt = reads;
     return {state, result:null};
    });
    return [calls, enteredAt >= 2];
   } finally { Storage.prototype.getItem = original; }
  }),[1,true]);
  let requests = 0;
  await context.route('**/api/auth/refresh', async route => {
   requests++;
   await new Promise(resolve => setTimeout(resolve,150));
   await route.fulfill({json:{accessToken:'rotated',refreshToken:'replacement'}});
  });
  const issue = () => Promise.all(pages.map(page => page.evaluate(async () => {
   store.bindDisplayedIdentity(store.captureAuth().identity);
   return (await api.refreshAccessToken()) === 'rotated';
  })));
  assert.deepEqual(await issue(),[true,true]);
  assert.equal(requests,1);
  const [first,second] = await Promise.all(pages.map((page,i) => page.evaluate(async text => {
   const entry = drafts.stageDraft('qa','same-room',text);
   await drafts.persistStagedDraft('qa','same-room');
   return {owner:entry.owner,revision:entry.revision};
  }, 'draft'+i)));
  assert.notEqual(first.owner,second.owner);
  const list = () => a.evaluate(async () => (await drafts.listDraftSnapshots('qa','same-room')).map(s=>s.text).sort());
  assert.deepEqual(await list(),['draft0','draft1']);
  assert.deepEqual(await b.evaluate(()=>drafts.listDraftSnapshots('other','same-room')),[]);
  const discard = () => a.evaluate(s=>drafts.discardOldDraftSnapshot('qa','same-room',s.owner,s.revision),second);
  assert.equal(await discard(),'in-use');
  assert.equal(await a.evaluate(async s=>{
   drafts.stageDraft('qa','same-room','later');
   const received = await drafts.acknowledgeDraft('qa','same-room',s.owner,s.revision);
   await drafts.persistStagedDraft('qa','same-room');
   return received;
  },first),false);
  await b.close();
  assert.deepEqual(await list(),['draft1','later']);
  assert.equal(await discard(),'deleted');
  assert.deepEqual(await list(),['later']);
  const resumed = await a.evaluate(async () => {
   const old = drafts.currentDraftOwner();
   drafts.suspendDraftOwner();
   const owner = await drafts.startDraftOwner();
   return old !== owner && !drafts.loadStagedDraft('qa','same-room');
  });
  assert.ok(resumed, 'a resumed page must not inherit the previous owner');
  assert.deepEqual(await list(),['later']);
  const blocked = await openTab(context,secondBackend === 'native' ? 'missing' : 'blocked');
  assert.deepEqual(await blocked.evaluate(async () => {
   const before = localStorage.getItem(store.AUTH_STATE_KEY);
   store.bindDisplayedIdentity(store.captureAuth().identity);
   const attempts = await Promise.allSettled([
    store.initializeAuthStore(), vault.activateStoredAccount(store.captureAuth().identity.accountId),
    drafts.startDraftOwner(), drafts.listDraftSnapshots('qa','same-room'), api.refreshAccessToken(),
   ]);
   return [attempts.every(x=>x.status==='rejected'),before===localStorage.getItem(store.AUTH_STATE_KEY)];
  }),[true,true]);
  assert.equal(requests,1);
  // An indeterminate refresh may already have consumed the token. Closing
  // the original page must not authorize a retry from the surviving page.
  if (secondBackend === 'fallback') {
   const sender = await openTab(context, 'fallback');
   await context.unroute('**/api/auth/refresh');
   let sent = 0;
   await context.route('**/api/auth/refresh', route => {
    sent++;
    return route.abort('failed');
   });
   assert.equal(await sender.evaluate(async () => {
    store.bindDisplayedIdentity(store.captureAuth().identity);
    try { await api.refreshAccessToken(); return false; }
    catch { return !!store.captureAuth().account.refreshAttempt; }
   }),true);
   await sender.close();
   assert.equal(await a.evaluate(async () => {
    const pending = store.captureAuth().account.refreshAttempt;
    try { await api.refreshAccessToken(); return false; }
    catch { return !!pending && store.captureAuth().account.refreshAttempt === pending; }
   }),true);
   assert.equal(sent,1,'an uncertain rotation was replayed');
  }
  checks.push('fallback+'+secondBackend);
 } finally { await context.close(); }
}
try {
 const page=await browser.newPage();
 for(const scenario of ['upgrade','mutation','revoked','old-client','concurrent']) {
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const result=await page.evaluate(async scenario=>{
   const storage=await import('/storage'),api=await import('/api');
   localStorage.setItem(storage.AUTH_STATE_KEY,JSON.stringify({schema:2,activeId:'qa',revision:1,accounts:[{id:'qa',user:{id:'qa',displayName:'QA'},accessToken:'legacy-access',refreshToken:'refresh-one',generation:'g1',updatedAt:new Date().toISOString()}]}));
   storage.bindDisplayedIdentity(storage.captureAuth().identity);
   const calls=[];
   window.fetch=async (url,init={})=>{
    const headers=new Headers(init.headers);calls.push({url,protocol:headers.get('X-Eclipse-Auth-Protocol'),authorization:headers.get('Authorization'),method:init.method||'GET'});
    if(url.includes('/refresh')){
     if(scenario==='revoked')return Response.json({error:'REAUTH_REQUIRED'},{status:401});
     await new Promise(resolve=>setTimeout(resolve,20));
     return Response.json({accessToken:'v2-access',refreshToken:'refresh-two'});
    }
    if(scenario==='revoked')return Response.json({error:'REAUTH_REQUIRED'},{status:401});
    if(scenario==='old-client')return Response.json({code:'CLIENT_UPDATE_REQUIRED'},{status:426});
    if(headers.get('Authorization')==='Bearer legacy-access')return Response.json({code:'SESSION_UPGRADE_REQUIRED'},{status:426});
    return Response.json({id:'qa'});
   };
   let error=null;
   try {
    if(scenario==='mutation')await api.apiJson('api/ecosystem/authorize',{method:'POST',body:'{}'});
    else if(scenario==='concurrent')await Promise.all([api.apiJson('api/auth/me'),api.apiJson('api/auth/me')]);
    else await api.apiJson('api/auth/me');
   }catch(cause){error=cause.name;}
   if(scenario==='old-client'){try{await api.apiJson('api/auth/me');}catch{}}
   return {calls,error,state:storage.readAuthState(),blocked:api.isClientUpdateRequired(),locks:!!navigator.locks};
  },scenario);
  assert.ok(result.locks);assert.ok(result.calls.every(call=>call.protocol==='2'));
  const refresh=result.calls.filter(call=>call.url.includes('/refresh'));
  if(scenario==='upgrade'||scenario==='concurrent'){
   assert.equal(result.error,null);assert.equal(refresh.length,1);assert.equal(result.state.accounts[0].refreshToken,'refresh-two');assert.equal(result.state.accounts[0].refreshAttempt,undefined);
  }else if(scenario==='mutation'){
   assert.equal(result.error,'SessionUpgradeRequiredError');assert.equal(result.calls.length,1);assert.equal(refresh.length,0);
  }else if(scenario==='revoked'){
   assert.equal(result.error,'ApiError');assert.equal(refresh.length,1);assert.equal(result.calls.length,2);
  }else {
   assert.equal(result.error,'ClientUpdateRequiredError');assert.equal(result.blocked,true);assert.equal(result.calls.length,1);
  }
  checks.push(scenario);
 }
 await concurrentTabs('fallback');
 await concurrentTabs('native');
 console.log(JSON.stringify({passed:true,checks,scope:'Local browser, real account and draft modules with synthetic responses.'}));
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
