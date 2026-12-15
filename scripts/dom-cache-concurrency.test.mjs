import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { domSnapshotCache: cache, markDomSnapshotDirty } = require('../dist/context-providers/a11y-dom/dom-cache.js');
class FakePage extends EventEmitter { isClosed() { return false; } }
const snapshot = domState => ({domState,elements:new Map(),xpathMap:{},backendNodeMap:{},frameMap:new Map()});

test('navigation or action invalidation prevents stale publication',()=>{
  const page=new FakePage(); const old=cache.beginCapture(page); markDomSnapshotDirty(page);
  assert.equal(cache.isCurrent(page,old),false);
  assert.equal(cache.publish(page,old,snapshot('old')),'invalidated');
  assert.equal(cache.get(page),null);
  const fresh=cache.beginCapture(page); const result=snapshot('fresh');
  assert.equal(cache.publish(page,fresh,result),'stored'); assert.equal(cache.get(page),result);
});
test('out-of-order completions cannot overwrite newer state',()=>{
  const page=new FakePage(); const a=cache.beginCapture(page); const b=cache.beginCapture(page); const result=snapshot('new');
  assert.equal(cache.publish(page,b,result),'stored');
  assert.equal(cache.publish(page,a,snapshot('old')),'superseded'); assert.equal(cache.get(page),result);
  assert.equal(cache.publish(page,b,snapshot('duplicate')),'superseded');
});
test('token cannot be reused on another page',()=>{
  const a=new FakePage(),b=new FakePage();const x=cache.beginCapture(a);const y=cache.beginCapture(b);
  assert.equal(cache.publish(b,x,snapshot('wrong page')),'invalidated');
  assert.equal(cache.publish(b,y,snapshot('right page')),'stored');
  cache.invalidate(a);assert.equal(cache.get(b).domState,'right page');
});
test('TTL expiry does not invalidate a capture already in progress',t=>{
  t.mock.method(Date,'now',()=>1000); const page=new FakePage();
  const token=cache.beginCapture(page);cache.publish(page,token,snapshot('old'));
  const newer=cache.beginCapture(page);Date.now.mock.mockImplementation(()=>2001);
  assert.equal(cache.get(page),null);assert.equal(cache.isCurrent(page,newer),true);
  assert.equal(cache.publish(page,newer,snapshot('fresh')),'stored');
});
for (const count of [32,128,1024]) {
  test(`${count} reversed completion order captures preserve latest publication`,()=>{
    const page=new FakePage();const tokens=Array.from({length:count},()=>cache.beginCapture(page));
    for(let i=count-1;i>=0;i--)assert.equal(cache.publish(page,tokens[i],snapshot(String(i))),i===count-1?'stored':'superseded');
    assert.equal(cache.get(page).domState,String(count-1));
    cache.invalidate(page);assert.equal(cache.get(page),null);
    for(const token of tokens)assert.equal(cache.publish(page,token,snapshot('stale')),'invalidated');
  });
}


test('frame navigation, attachment, detachment and crash invalidate in-flight observations', () => {
  const page = new FakePage();
  for (const event of ['framenavigated', 'frameattached', 'framedetached', 'crash']) {
    const previous=cache.beginCapture(page); cache.publish(page, previous, snapshot('previous'));
    const pending=cache.beginCapture(page); page.emit(event);
    assert.equal(cache.get(page),null);
    assert.equal(cache.publish(page,pending,snapshot('stale')),'invalidated');
    assert.equal(page.listenerCount(event),1);
  }
  const beforeClose=cache.beginCapture(page);page.emit('close');
  assert.equal(cache.publish(page,beforeClose,snapshot('closed')),'invalidated');
  assert.throws(()=>cache.beginCapture(page),/closed page/);
  for (const event of ['framenavigated','frameattached','framedetached','crash','close']) assert.equal(page.listenerCount(event),0);
});
