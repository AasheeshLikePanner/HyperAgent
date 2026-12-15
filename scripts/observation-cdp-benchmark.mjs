import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { annotateIframeBoundingBoxes, resolveScrollableBackendIds } = require('../dist/context-providers/a11y-dom/observation-cdp.js');

// Standalone benchmark: Node 22+, Chromium installed locally. Run `yarn build` first, then `node scripts/observation-cdp-benchmark.mjs`.
const dir = await mkdtemp(join(tmpdir(),'hyperagent-cdp-'));
const browser = spawn(process.env.CHROMIUM_PATH || '/usr/bin/chromium', [
  '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
  '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
  `--user-data-dir=${dir}`, 'about:blank',
], {stdio: ['ignore', 'ignore', 'pipe']});
let socket;
let startupError;
let browserLogs = '';
browser.on('error', error => { startupError = error; });
browser.stderr.on('data', chunk => { browserLogs = (browserLogs + chunk).slice(-16_384); });
function deadline(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  })]).finally(() => clearTimeout(timer));
}
async function findPageEndpoint() {
  const stop = performance.now() + 60_000;
  while (performance.now() < stop) {
    if (startupError) throw startupError;
    if (browser.exitCode !== null || browser.signalCode !== null) {
      throw new Error(`Chromium exited before startup: ${browserLogs}`);
    }
    try {
      // Chromium writes this file when an ephemeral debugging port is ready.
      const [port] = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split('\n');
      if (/^\d+$/.test(port)) {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(2_000)});
        if (response.ok) {
          const pages = await response.json();
          const page = pages.find(target => target.type === 'page');
          if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
        }
      }
    } catch (error) {
      // A missing port file or transient loopback connection means startup is not complete.
      if (error?.code !== 'ENOENT' && error?.name !== 'TypeError' && error?.name !== 'TimeoutError') throw error;
    }
    await sleep(100);
  }
  throw new Error(`Chromium debugging endpoint not ready after 60s: ${browserLogs}`);
}
try {
  socket = new WebSocket(await findPageEndpoint());
  await deadline(new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener('error', reject, {once: true});
  }), 10_000, 'CDP websocket connection');
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('CDP websocket closed'));
    }
    pending.clear();
  });
  const raw = {send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 15_000);
      pending.set(id, {resolve, reject, timer});
      try { socket.send(JSON.stringify({id, method, params})); }
      catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
    });
  }};
  const wrap=(latency=0)=>{let calls=0,active=0,peak=0;return {get stats(){return {calls,peak};},async send(m,p){calls++;active++;peak=Math.max(peak,active);try{const r=await raw.send(m,p);if(latency)await sleep(latency);return r;}finally{active--;}}};};
  const evaluate=async expression=>{const response=await raw.send('Runtime.evaluate',{expression,returnByValue:true});assert.ok(!response.exceptionDetails,JSON.stringify(response.exceptionDetails));return response.result.value;};
  await raw.send('DOM.enable');
  await raw.send('Runtime.enable');
  const version=await raw.send('Browser.getVersion');
  console.log('Browser:',version.product,'Node:',process.version);
  // Matches upstream box collection algorithm (serial read, per-frame failure isolation).
  async function serialBoxes(session,frameMap){for(const info of frameMap.values()){if(!info.iframeBackendNodeId)continue;try{const {model}=await session.send('DOM.getBoxModel',{backendNodeId:info.iframeBackendNodeId});const q=model?.content;if(!q||q.length<8)continue;const xs=[q[0],q[2],q[4],q[6]],ys=[q[1],q[3],q[5],q[7]];const left=Math.min(...xs),right=Math.max(...xs),top=Math.min(...ys),bottom=Math.max(...ys);info.absoluteBoundingBox={x:left,y:top,left,top,right,bottom,width:right-left,height:bottom-top};}catch{}}}
  // Upstream two-command-per-XPath resolver; intentionally leaves object handles alive.
  async function serialScrollable(session,xpaths){const ids=new Set();for(const xpath of xpaths){try{const {result}=await session.send('Runtime.evaluate',{expression:`document.evaluate(${JSON.stringify(xpath)},document.documentElement,null,XPathResult.FIRST_ORDERED_NODE_TYPE,null).singleNodeValue`,returnByValue:false});if(result.objectId){const {node}=await session.send('DOM.describeNode',{objectId:result.objectId});if(node?.backendNodeId)ids.add(node.backendNodeId);}}catch{}}return ids;}
  const nodeTree=async()=> (await raw.send('DOM.getDocument',{depth:-1,pierce:true})).root;
  function findFrames(root){const out=[];const stack=[root];while(stack.length){const n=stack.pop();if(n.nodeName==='IFRAME')out.push(n.backendNodeId);stack.push(...(n.children||[]));if(n.contentDocument)stack.push(n.contentDocument);}return out;}
  const makeMap=ids=>new Map(ids.map((id,i)=>[i,{frameIndex:i,iframeBackendNodeId:id}]));
  const equalMaps=(a,b)=>assert.deepEqual([...a],[...b]);
  const setEq=(a,b)=>assert.deepEqual([...a].sort((x,y)=>x-y),[...b].sort((x,y)=>x-y));
  const measure=async(fn,latency,runs=5)=>{const timings=[];let stats,result;for(let i=0;i<runs;i++){const c=wrap(latency);const t=performance.now();result=await fn(c);timings.push(performance.now()-t);stats=c.stats;}return {median:+timings.sort((a,b)=>a-b)[Math.floor(runs/2)].toFixed(2),...stats,result};};
  // Real Chrome cancellation: hold the transport replies, not the browser work.
  // A cancelled observation must drain them and release the entire remote group.
  await evaluate(`document.body.innerHTML=${JSON.stringify(Array.from({length:32},(_,i)=>`<div style="height:20px;width:80px;overflow:auto"><div style="height:200px">${i}</div></div>`).join(''))}; window.__hyperagent_getScrollableElements=()=>[document.documentElement,...document.body.children];`);
  let resume, notify;
  const gate=new Promise(r=>resume=r), started=new Promise(r=>notify=r);
  const abortHandles=[];let describes=0,activeDescriptions=0,abortReleases=0;
  const abortSession={async send(m,p){
    if(m==='DOM.describeNode'){
      activeDescriptions++;
      try {const result=await raw.send(m,p);if(++describes===8)notify();await gate;return result;}
      finally{activeDescriptions--;}
    }
    if(m==='Runtime.releaseObjectGroup'){assert.equal(activeDescriptions,0);abortReleases++;}
    const result=await raw.send(m,p);
    if(m==='Runtime.evaluate'&&p.objectGroup)abortHandles.push(result.result.objectId);
    if(m==='Runtime.getProperties')abortHandles.push(...result.result.filter(x=>x.value?.subtype==='node').map(x=>x.value.objectId));
    return result;
  }};
  const controller=new AbortController();
  const aborted=assert.rejects(resolveScrollableBackendIds(abortSession,controller.signal),/browser abort/);
  await deadline(started, 15_000, "cancellation fixture");controller.abort(new Error('browser abort'));resume();await aborted;
  assert.equal(describes,8);assert.equal(abortReleases,1);assert.equal(activeDescriptions,0);
  for(const handle of abortHandles)await assert.rejects(raw.send('Runtime.getProperties',{objectId:handle}));
  assert.equal((await resolveScrollableBackendIds(raw)).size,33);
  console.log('PASS: real Chromium cancellation drains 8 dispatched commands, releases '+abortHandles.length+' remote handles, and recovers');
  // A stable isolated-world name must not allocate one context per observation.
  const contexts = new Set();
  const worldTracking = {async send(method, params) {
    const response=await raw.send(method, params);
    if(method==='Page.createIsolatedWorld')contexts.add(response.executionContextId);
    return response;
  }};
  for(let i=0;i<20;i++) assert.equal((await resolveScrollableBackendIds(worldTracking)).size,33);
  assert.equal(contexts.size,1);
  console.log('PASS: 20 observations reuse one isolated execution context');
  // All descriptions finish in the old document; delay delivery until navigation.
  // This tests generation validation rather than relying on object-not-found errors.
  await evaluate(`document.body.innerHTML=${JSON.stringify(Array.from({length:7},(_,i)=>`<div style="height:20px;width:80px;overflow:auto"><div style="height:200px">${i}</div></div>`).join(''))}`);
  let deliver, allDescribed;
  const deliveryGate=new Promise(r=>deliver=r), allDescriptions=new Promise(r=>allDescribed=r);
  let descriptions=0, navigationReleases=0;
  const navigationSession={async send(method,params){
    const response=await raw.send(method,params);
    if(method==='DOM.describeNode'){
      if(++descriptions===8)allDescribed();
      await deliveryGate;
    }
    if(method==='Runtime.releaseObjectGroup')navigationReleases++;
    return response;
  }};
  const navigationResult=assert.rejects(resolveScrollableBackendIds(navigationSession),/invalidated by navigation/);
  await deadline(allDescriptions, 15_000, "navigation fixture");
  const oldLoader=(await raw.send('Page.getFrameTree')).frameTree.frame.loaderId;
  // Reload the disposable about:blank fixture; no external page or data URL.
  await raw.send('Page.reload');
  for(let i=0;i<100;i++){
    const current=(await raw.send('Page.getFrameTree')).frameTree.frame.loaderId;
    if(current!==oldLoader)break;
    await sleep(10);
  }
  assert.notEqual((await raw.send('Page.getFrameTree')).frameTree.frame.loaderId,oldLoader);
  deliver();await navigationResult;
  assert.equal(navigationReleases,1);
  assert.equal((await resolveScrollableBackendIds(raw)).size,1);
  console.log('PASS: real document navigation rejects stale IDs, cleans up and recovers');
  for(let i=0;i<100;i++){
    if(await evaluate("location.href === 'about:blank' && !!document.body"))break;
    await sleep(10);
  }
  assert.equal(await evaluate("location.href === 'about:blank' && !!document.body"),true);

  if(!process.argv.includes('--cancellation-only')) {
  const results=[];
  for(const n of [1,16,64]){
    await evaluate(`document.body.innerHTML = ${JSON.stringify(Array.from({length:n},(_,i)=>`<iframe srcdoc="<p>${i}</p>" style="width:90px;height:40px"></iframe>`).join(''))}`);
    const ids=findFrames(await nodeTree());assert.equal(ids.length,n);
    for(const latency of [0,20]){
      const a=await measure(async c=>{const map=makeMap(ids);await serialBoxes(c,map);return map;},latency);
      const b=await measure(async c=>{const map=makeMap(ids);await annotateIframeBoundingBoxes(c,map);return map;},latency);
      equalMaps(a.result,b.result);assert.ok(b.peak<=8);assert.equal(b.result.size,n);assert.ok([...b.result.values()].every(x=>x.absoluteBoundingBox));
      const {result:ar,...aa}=a,{result:br,...bb}=b;results.push({case:'iframe-boxes',n,delayMs:latency,baseline:aa,optimized:bb,speedup:+(a.median/b.median).toFixed(2)});
    }
  }
  for(const n of [1,16,128]){
    await evaluate(`document.body.innerHTML=${JSON.stringify(Array.from({length:n},(_,i)=>`<div id="s${i}" style="height:20px;width:80px;overflow:auto"><div style="height:200px;width:200px">${i}</div></div>`).join(''))}; window.__hyperagent_getScrollableElements=()=>[document.documentElement,...document.querySelectorAll('div[id]')];`);
    const xpaths=['/html',...Array.from({length:n},(_,i)=>`//*[@id="s${i}"]`)];
    for(const latency of [0,20]){
      const a=await measure(c=>serialScrollable(c,xpaths),latency);
      const b=await measure(c=>resolveScrollableBackendIds(c),latency);
      setEq(a.result,b.result);assert.equal(b.result.size,n+1);assert.ok(b.peak<=8);assert.equal(b.calls,n+7);
      const {result:ar,...aa}=a,{result:br,...bb}=b;results.push({case:'scrollable-ids',n:n+1,delayMs:latency,baseline:aa,optimized:bb,speedup:+(a.median/b.median).toFixed(2)});
    }
  }
  // Check release actually invalidates the array and child remote handles in Chromium.
  const handles=[];let released=0;
  const tracking={async send(m,p){const r=await raw.send(m,p);if(m==='Runtime.evaluate'&&p.objectGroup)handles.push(r.result.objectId);if(m==='Runtime.getProperties')handles.push(...r.result.filter(x=>x.value?.subtype==='node').map(x=>x.value.objectId));if(m==='Runtime.releaseObjectGroup')released++;return r;}};
  await resolveScrollableBackendIds(tracking);assert.equal(released,1);assert.ok(handles.length>1);
  for(const id of [handles[0],handles[1],handles.at(-1)])await assert.rejects(raw.send('Runtime.getProperties',{objectId:id}));
  // Fault injection: one failed describe is isolated and group is still released.
  let dropped=false;released=0;
  const faulty={async send(m,p){if(m==='DOM.describeNode'&&!dropped){dropped=true;throw Error('Could not find object with given id');}if(m==='Runtime.releaseObjectGroup')released++;return raw.send(m,p);}};
  assert.equal((await resolveScrollableBackendIds(faulty)).size,128);assert.equal(released,1);
  // Distinct groups for overlapping captures; both complete with identical output.
  const groups=new Set();const concurrent={async send(m,p){if(m==='Runtime.evaluate'&&p.objectGroup)groups.add(p.objectGroup);return raw.send(m,p);}};
  const both=await Promise.all([resolveScrollableBackendIds(concurrent),resolveScrollableBackendIds(concurrent)]);setEq(...both);assert.equal(groups.size,2);
  // A page may overwrite its own JavaScript globals or prototypes. The resolver
  // must use the actual DOM via an isolated world, not trust page-owned helpers.
  await evaluate(`(()=>{document.body.innerHTML='<div id="duplicate" style="height:30px;width:50px;overflow:auto"><div style="height:250px;width:250px"></div></div><div id="duplicate" style="height:30px;width:50px;overflow:auto"><div style="height:250px;width:250px"></div></div><div style="height:30px;width:50px;overflow:hidden"><div style="height:250px"></div></div>';const first=document.querySelector('div[id]');first.scrollTop=first.scrollHeight;first.scrollLeft=60;})()`);
  const before = await evaluate(`(()=>{const e=document.querySelector('div[id]');return [e.scrollTop,e.scrollLeft]})()`);
  const expected = await resolveScrollableBackendIds(raw);
  assert.equal(expected.size,3);
  await evaluate(`(()=>{window.__haOriginalQueryAll=Document.prototype.querySelectorAll;window.__haOriginalStyle=window.getComputedStyle;window.__hyperagent_getScrollableElements=()=>[document.body];Document.prototype.querySelectorAll=()=>{throw Error('page prototype tampering');};window.getComputedStyle=()=>({overflowY:'hidden'});})()`);
  const observed = await resolveScrollableBackendIds(raw);
  setEq(observed,expected);
  await evaluate(`(()=>{Document.prototype.querySelectorAll=window.__haOriginalQueryAll;window.getComputedStyle=window.__haOriginalStyle;delete window.__haOriginalQueryAll;delete window.__haOriginalStyle;})()`);
  const after = await evaluate(`(()=>{const e=document.querySelector('div[id]');return [e.scrollTop,e.scrollLeft]})()`);
  assert.deepEqual(before,after);assert.ok(before[0]>0&&before[1]>0);
  console.log('PASS: isolated-world detector resists main-world helper/prototype tampering, preserves both scroll axes, and distinguishes duplicate IDs');
  console.log('PASS: frame parity, node identity parity, bounded concurrency, group release, failure isolation, overlapping captures');
  // Mixed contention against one real Chromium session; no mock CDP results.
  await evaluate(`document.body.innerHTML=${JSON.stringify(Array.from({length:32},(_,i)=>`<iframe srcdoc="<p>${i}</p>" style="width:90px;height:40px"></iframe><div style="height:20px;width:80px;overflow:auto"><div style="height:200px;width:200px">${i}</div></div>`).join(''))};`);
  const frameIds=findFrames(await nodeTree());assert.equal(frameIds.length,32);
  const expectedFrames=makeMap(frameIds);await serialBoxes(raw,expectedFrames);
  const expectedIds=await resolveScrollableBackendIds(raw);assert.equal(expectedIds.size,33);
  for(const concurrency of [1,8,16,32]){
    const session=wrap(0);const start=performance.now();
    const timings=[];
    await Promise.all(Array.from({length:concurrency},async(_,i)=>{
      const t=performance.now();
      if(i%2===0){const observed=await resolveScrollableBackendIds(session);assert.deepEqual([...observed],[...expectedIds]);}
      else{const frames=makeMap(frameIds);await annotateIframeBoundingBoxes(session,frames);equalMaps(frames,expectedFrames);}
      timings.push(performance.now()-t);
    }));
    const elapsed=performance.now()-start;const sorted=timings.sort((a,b)=>a-b);
    assert.ok(session.stats.peak<=8);
    console.log('CHROMIUM-MIXED',JSON.stringify({concurrency,elapsedMs:+elapsed.toFixed(2),observationsPerSecond:+(concurrency*1000/elapsed).toFixed(2),medianMs:+sorted[Math.floor(concurrency/2)].toFixed(2),maxMs:+sorted.at(-1).toFixed(2),...session.stats}));
  }
  console.log(JSON.stringify(results,null,2));
  }
 } finally {
  socket?.close();
  if (browser.exitCode === null && browser.signalCode === null && !startupError) {
    const exited = new Promise(resolve => browser.once('exit', resolve));
    browser.kill();
    try { await deadline(exited, 5_000, 'Chromium shutdown'); }
    catch (error) { browser.kill('SIGKILL'); await deadline(exited, 5_000, 'Chromium forced shutdown'); }
  }
  await rm(dir, {recursive: true, force: true});
}
