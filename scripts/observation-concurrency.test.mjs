import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { annotateIframeBoundingBoxes, resolveScrollableBackendIds, assertObservationSessionHealthy } = require('../dist/context-providers/a11y-dom/observation-cdp.js');

function fixture(count, { fail = -1, pause } = {}) {
  let active=0, peak=0, calls=0, released=0;
  const groups=new Map();
  const completionOrder=[];
  return {
    get stats(){return {active,peak,calls,released,groups:groups.size};}, completionOrder,
    async send(method,params={}) {
      active++; peak=Math.max(active,peak); calls++;
      try {
        if (pause) await pause;
        if(method==='Page.getFrameTree') return {frameTree:{frame:{id:'root',loaderId:'document'}}};
        if(method==='Page.createIsolatedWorld') {assert.equal(params.frameId,'root');return {executionContextId:17};}
        if(method==='Runtime.evaluate') {
          assert.equal(params.contextId,17);assert.ok(!params.expression.includes('__hyperagent_getScrollableElements'));
          groups.set(params.objectGroup,true);
          return {result:{objectId:params.objectGroup}};
        }
        if(method==='Runtime.getProperties') {
          assert.ok(groups.has(params.objectId));
          return {result:Array.from({length:count},(_,i)=>({name:String(i),value:{subtype:'node',objectId:`${params.objectId}:${i}`}}))};
        }
        if(method==='DOM.describeNode') {
          const cut=params.objectId.lastIndexOf(':'); const id=Number(params.objectId.slice(cut+1));
          await delay((7-id%8)*2);
          assert.ok(groups.has(params.objectId.slice(0,cut)), 'group released before outstanding command completed');
          completionOrder.push(id);
          if(id===fail)throw Error('Could not find object with given id');
          return {node:{backendNodeId:id+1}};
        }
        if(method==='Runtime.releaseObjectGroup') {
          assert.ok(groups.delete(params.objectGroup)); released++; return {};
        }
        if(method==='DOM.getBoxModel') {
          const id=params.backendNodeId; await delay(id%5);
          if(id===fail)throw Error('Could not find node with given id');
          return {model:{content:[id,0,id+2,0,id+2,3,id,3]}};
        }
        throw Error(`unexpected command ${method}`);
      }finally{active--;}
    }
  };
}
const makeFrames=n=>new Map(Array.from({length:n},(_,i)=>[i,{frameIndex:i,iframeBackendNodeId:i+1}]));
for(const concurrent of [1,8,16,32]) {
  test(`shared-session scale: ${concurrent} mixed observations`,async()=>{
    const session=fixture(32); const jobs=Array.from({length:concurrent},(_,i)=>i%2===0?resolveScrollableBackendIds(session): (async()=>{const frames=makeFrames(32);await annotateIframeBoundingBoxes(session,frames);return frames;})());
    const results=await Promise.all(jobs);
    for(const result of results) {
      if(result instanceof Set)assert.deepEqual([...result],Array.from({length:32},(_,i)=>i+1));
      else for(const f of result.values())assert.equal(f.absoluteBoundingBox.x,f.iframeBackendNodeId);
    }
    assert.equal(session.stats.peak,8);assert.equal(session.stats.active,0);assert.equal(session.stats.groups,0);
    assert.equal(session.stats.released,Math.ceil(concurrent/2));
    console.log(JSON.stringify({concurrent,...session.stats}));
  });
}
test('out-of-order replies preserve discovery order; failed node does not leak',async()=>{
  const session=fixture(32,{fail:3});const out=await resolveScrollableBackendIds(session);
  assert.deepEqual([...out],Array.from({length:32},(_,i)=>i+1).filter(i=>i!==4));
  assert.notDeepEqual(session.completionOrder,Array.from({length:32},(_,i)=>i));
  assert.equal(session.stats.groups,0);assert.equal(session.stats.released,1);
});
test('overload rejects excess operations before acquiring handles; capacity recovers',async()=>{
  let resume;const pause=new Promise(r=>resume=r);const session=fixture(2,{pause});
  const tasks=Array.from({length:32},()=>resolveScrollableBackendIds(session));
  await assert.rejects(resolveScrollableBackendIds(session),/Too many concurrent/);
  resume();await Promise.all(tasks);assert.equal(session.stats.groups,0);assert.equal(session.stats.peak,8);
  assert.deepEqual([...await resolveScrollableBackendIds(session)],[1,2]);
});
test('independent session adapters have separate budgets and groups',async()=>{
  const a=fixture(16),b=fixture(16);await Promise.all([resolveScrollableBackendIds(a),resolveScrollableBackendIds(b)]);
  for(const s of [a,b]){assert.equal(s.stats.peak,8);assert.equal(s.stats.groups,0);}
});
test('failure after remote group creation releases group and recovers',async()=>{
  const base=fixture(4);let fail=true;const session={async send(m,p){if(m==='Runtime.getProperties'&&fail){fail=false;throw Error('transport failure');}return base.send(m,p);}};
  await assert.rejects(resolveScrollableBackendIds(session),/transport failure/);assert.equal(base.stats.groups,0);
  assert.equal((await resolveScrollableBackendIds(session)).size,4);assert.equal(base.stats.groups,0);
});

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

// Explicit gates ensure cancellation happens in the intended phase, not via timing guesses.
test('pre-aborted observation sends no CDP commands', async () => {
  const session = fixture(8);
  const signal = AbortSignal.abort(new Error('pre-aborted'));
  await assert.rejects(resolveScrollableBackendIds(session, signal), /pre-aborted/);
  await assert.rejects(annotateIframeBoundingBoxes(session, makeFrames(8), signal), /pre-aborted/);
  assert.equal(session.stats.calls, 0);
});

test('queued cancellation removes work without waiting for active commands', async () => {
  const started = deferred(), release = deferred();
  let calls = 0;
  const session = { async send(method) {
    assert.equal(method, 'DOM.getBoxModel');
    if (++calls === 8) started.resolve();
    await release.promise;
    return {model:{content:[0,0,1,0,1,1,0,1]}};
  }};
  const running = annotateIframeBoundingBoxes(session, makeFrames(8));
  await started.promise;
  const controller = new AbortController();
  const frames = makeFrames(8);
  const geometry = annotateIframeBoundingBoxes(session, frames, controller.signal);
  const scroll = resolveScrollableBackendIds(session, controller.signal);
  const rejected = Promise.all([
    assert.rejects(geometry, /queued abort/), assert.rejects(scroll, /queued abort/),
  ]);
  controller.abort(new Error('queued abort'));
  try {
    await rejected;
    assert.equal(calls, 8);
    assert.ok([...frames.values()].every(f=>!f.absoluteBoundingBox));
  } finally { release.resolve(); await running; }
});

test('abort during description drains in-flight commands before releasing group', async () => {
  const gate = deferred(), started = deferred();
  const base = fixture(32);
  let inFlight = 0, dispatched = 0;
  const session = {async send(m,p) {
    if(m === 'DOM.describeNode') {
      inFlight++; if(++dispatched===8) started.resolve();
      try { await gate.promise; return await base.send(m,p); } finally {inFlight--;}
    }
    if(m === 'Runtime.releaseObjectGroup') assert.equal(inFlight,0);
    return base.send(m,p);
  }};
  const controller = new AbortController();
  const work = resolveScrollableBackendIds(session, controller.signal);
  let settled = false;
  const rejected = assert.rejects(work, /during description/).then(()=>{settled=true;});
  await started.promise;
  controller.abort(new Error('during description'));
  await new Promise(r=>setImmediate(r));
  try {
    assert.equal(settled,false);
    assert.equal(inFlight,8);
    assert.equal(base.stats.groups,1);
  } finally { gate.resolve(); await rejected; }
  assert.equal(dispatched,8);
  assert.equal(base.stats.groups,0);
  assert.equal(base.stats.released,1);
  assert.deepEqual([...await resolveScrollableBackendIds(session)],Array.from({length:32},(_,i)=>i+1));
});

test('cancellation after geometry replies have begun publishes no partial boxes', async () => {
  const gate = deferred(), started = deferred();
  const frames=makeFrames(16);
  let calls=0;
  const session={async send(){
    const id=++calls;
    if(id===9)started.resolve();
    if(id>8)await gate.promise;
    return {model:{content:[id,0,id+2,0,id+2,3,id,3]}};
  }};
  const controller=new AbortController();
  const rejected=assert.rejects(annotateIframeBoundingBoxes(session,frames,controller.signal),/geometry abort/);
  await started.promise;
  controller.abort(new Error('geometry abort'));
  gate.resolve(); await rejected;
  assert.ok([...frames.values()].every(f=>!f.absoluteBoundingBox));
});

test('deadline cancels queued requests and releases budget after dispatched commands settle', async () => {
  const session=fixture(64);
  const signal=AbortSignal.timeout(20);
  await assert.rejects(resolveScrollableBackendIds(session,signal),{name:'TimeoutError'});
  assert.equal(session.stats.active,0);
  assert.equal(session.stats.groups,0);
  assert.ok(session.stats.calls<70);
  assert.equal((await resolveScrollableBackendIds(session)).size,64);
});

test('transport failure stops new scroll work, drains active commands and releases remote objects', async () => {
  const gate = deferred(), started = deferred();
  const base=fixture(64);
  let calls=0, inFlight=0;
  const session={async send(m,p){
    if(m==='DOM.describeNode'){
      const id=++calls;inFlight++;
      if(id===8)started.resolve();
      try {await gate.promise; if(id===1)throw Error('Target closed');return await base.send(m,p);}
      finally{inFlight--;}
    }
    if(m==='Runtime.releaseObjectGroup')assert.equal(inFlight,0);
    return base.send(m,p);
  }};
  const result=assert.rejects(resolveScrollableBackendIds(session),/Target closed/);
  await started.promise;gate.resolve();await result;
  assert.equal(calls,8);assert.equal(base.stats.groups,0);
  assert.equal((await resolveScrollableBackendIds(session)).size,64);
});

test('fatal geometry error does not publish incomplete results', async () => {
  const frames=makeFrames(32);const base=fixture(32);let calls=0;
  const session={async send(m,p){if(++calls===1)throw Error('Session closed');return base.send(m,p);}};
  await assert.rejects(annotateIframeBoundingBoxes(session,frames),/Session closed/);
  assert.ok([...frames.values()].every(f=>!f.absoluteBoundingBox));assert.ok(calls<=8);
});

test('cleanup failure is visible; original failure is preserved alongside it', async () => {
  for(const failPrimary of [false,true]){
    const base=fixture(4);
    const session={async send(m,p){
      if(m==='Runtime.getProperties'&&failPrimary)throw Error('primary failure');
      if(m==='Runtime.releaseObjectGroup')throw Error('cleanup failure');
      return base.send(m,p);
    }};
    await assert.rejects(resolveScrollableBackendIds(session),error=>{
      if(failPrimary){assert.ok(error instanceof AggregateError);assert.deepEqual(error.errors.map(e=>e.message),['primary failure','cleanup failure']);}
      else assert.equal(error.message,'cleanup failure');return true;
    });
  }
});

// Virtual time makes the production 30s command deadline deterministic and fast.
test('stalled command quarantines the session and rejects all queued and active observations', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const entered = deferred(), release = deferred();
  let calls=0, active=0;
  const session={async send(){
    if(++calls===8)entered.resolve();
    active++;
    try {await release.promise; return {model:{content:[0,0,1,0,1,1,0,1]}};}
    finally {active--;}
  }};
  const maps=Array.from({length:4},()=>makeFrames(16));
  const rejected=Promise.all(maps.map(frames=>assert.rejects(annotateIframeBoundingBoxes(session,frames),{name:'ObservationSessionTimeoutError'})));
  await entered.promise;
  t.mock.timers.tick(30_000);
  await rejected;
  assert.equal(calls,8);assert.equal(active,8);
  assert.ok(maps.every(frames=>[...frames.values()].every(f=>!f.absoluteBoundingBox)));
  await assert.rejects(resolveScrollableBackendIds(session),/session quarantined/);
  assert.throws(()=>assertObservationSessionHealthy(session),{name:"ObservationSessionTimeoutError"});
  assert.doesNotThrow(()=>assertObservationSessionHealthy({}));
  release.resolve();
  await new Promise(r=>setImmediate(r));
  assert.equal(active,0);
  await assert.rejects(annotateIframeBoundingBoxes(session,makeFrames(1)),/session quarantined/);
  assert.equal(calls,8);
});

test('stalled remote evaluation fails closed without issuing unsafe group cleanup', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const started=deferred(), late=deferred(); const methods=[];
  const session={async send(method){methods.push(method);if(method==='Page.getFrameTree')return {frameTree:{frame:{id:'root',loaderId:'doc'}}};if(method==='Page.createIsolatedWorld')return {executionContextId:17};started.resolve();await late.promise;throw Error('late transport rejection');}};
  const failed=assert.rejects(resolveScrollableBackendIds(session),{name:'ObservationSessionTimeoutError'});
  await started.promise; t.mock.timers.tick(30_000); await failed;
  assert.deepEqual(methods,['Page.getFrameTree','Page.createIsolatedWorld','Runtime.evaluate']);
  late.resolve();await new Promise(r=>setImmediate(r));
  await assert.rejects(resolveScrollableBackendIds(session),/session quarantined/);
  assert.deepEqual(methods,['Page.getFrameTree','Page.createIsolatedWorld','Runtime.evaluate']);
});

test('stalled cleanup does not report a successful observation', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const started=deferred(), late=deferred(); let releases=0;
  const session={async send(method){
    if(method==='Page.getFrameTree')return {frameTree:{frame:{id:'root',loaderId:'doc'}}};
    if(method==='Page.createIsolatedWorld')return {executionContextId:17};
    if(method==='Runtime.evaluate')return {result:{objectId:'group'}};
    if(method==='Runtime.getProperties')return {result:[]};
    if(method==='Runtime.releaseObjectGroup'){releases++;started.resolve();await late.promise;return {};}
    throw Error(`unexpected ${method}`);
  }};
  const failed=assert.rejects(resolveScrollableBackendIds(session),/Runtime.releaseObjectGroup timed out/);
  await started.promise;t.mock.timers.tick(30_000);await failed;
  assert.equal(releases,1);late.resolve();await new Promise(r=>setImmediate(r));
  await assert.rejects(resolveScrollableBackendIds(session),/session quarantined/);
});

test('quarantine is isolated; a fresh session can continue', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const started=deferred(), late=deferred();
  const failedSession={async send(){started.resolve();await late.promise;return {};}};
  const failed=assert.rejects(annotateIframeBoundingBoxes(failedSession,makeFrames(1)),/session quarantined/);
  await started.promise;t.mock.timers.tick(30_000);await failed;
  const good={async send(){return {model:{content:[0,0,1,0,1,1,0,1]}};}};
  const frames=makeFrames(1);await annotateIframeBoundingBoxes(good,frames);
  assert.equal(frames.get(0).absoluteBoundingBox.width,1);late.resolve();
});

test('shared cancellation signal needs only one listener and leaves none after abort', async () => {
  const {getEventListeners}=await import('node:events');
  const started=deferred(), release=deferred();let calls=0;
  const session={async send(){if(++calls===8)started.resolve();await release.promise;return {model:{content:[0,0,1,0,1,1,0,1]}};}};
  const blocker=annotateIframeBoundingBoxes(session,makeFrames(8));
  await started.promise;
  const controller=new AbortController();
  const jobs=Array.from({length:31},()=>assert.rejects(annotateIframeBoundingBoxes(session,makeFrames(8),controller.signal),/shared abort/));
  assert.equal(getEventListeners(controller.signal,'abort').length,1);
  controller.abort(new Error('shared abort'));await Promise.all(jobs);
  assert.equal(getEventListeners(controller.signal,'abort').length,0);assert.equal(calls,8);
  release.resolve();await blocker;
  await annotateIframeBoundingBoxes(session,makeFrames(1));assert.equal(calls,9);
});

test('first observed fatal error is preserved despite out-of-order worker completion', async () => {
  const entered=deferred(), second=deferred(), first=deferred();let calls=0;
  const session={async send(m,p){
    if(++calls===8)entered.resolve();
    if(p.backendNodeId===1){await first.promise;throw Error('later error');}
    if(p.backendNodeId===2){await second.promise;throw Error('first observed error');}
    await first.promise;return {model:{content:[0,0,1,0,1,1,0,1]}};
  }};
  const result=assert.rejects(annotateIframeBoundingBoxes(session,makeFrames(16)),/first observed error/);
  await entered.promise;second.resolve();await new Promise(r=>setImmediate(r));first.resolve();await result;assert.equal(calls,8);
});

test('a transport timeout takes precedence over a different worker failure', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const entered=deferred(), first=deferred(), stalled=deferred();let calls=0;
  const session={async send(m,p){
    if(++calls===8)entered.resolve();
    if(p.backendNodeId===1){await first.promise;throw Error('other failure');}
    await stalled.promise;return {model:{content:[0,0,1,0,1,1,0,1]}};
  }};
  const result=assert.rejects(annotateIframeBoundingBoxes(session,makeFrames(16)),{name:'ObservationSessionTimeoutError'});
  await entered.promise;first.resolve();await new Promise(r=>setImmediate(r));t.mock.timers.tick(30_000);await result;stalled.resolve();
});


test('document change during scan discards IDs and still releases handles', async () => {
  const base = fixture(8); let frameReads = 0;
  const session = { async send(method, params) {
    if (method === 'Page.getFrameTree') return {frameTree:{frame:{id:'root',loaderId:++frameReads === 1 ? 'old' : 'new'}}};
    return base.send(method, params);
  }};
  await assert.rejects(resolveScrollableBackendIds(session), /invalidated by navigation/);
  assert.equal(base.stats.groups, 0); assert.equal(base.stats.released, 1);
});

test('isolated-world setup failure does not allocate a remote object group', async () => {
  const base = fixture(8); const methods=[];
  const session = {async send(method, params) {
    methods.push(method);
    if (method === 'Page.createIsolatedWorld') throw Error('Frame detached');
    return base.send(method, params);
  }};
  await assert.rejects(resolveScrollableBackendIds(session), /Frame detached/);
  assert.deepEqual(methods, ['Page.getFrameTree', 'Page.createIsolatedWorld']);
  assert.equal(base.stats.groups,0);
});
