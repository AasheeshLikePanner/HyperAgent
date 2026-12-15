import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const { getA11yDOM } = require('../dist/context-providers/a11y-dom/index.js');
const { domSnapshotCache } = require('../dist/context-providers/a11y-dom/dom-cache.js');
const { disposeCDPClientForPage } = require('../dist/cdp/index.js');

function assertElement(snapshot, name) {
  assert.ok(!snapshot.domState.startsWith('Error:'), snapshot.domState);
  const entry = [...snapshot.elements].find(([, node]) => node.name === name);
  assert.ok(entry, `Missing accessible element ${name}: ${snapshot.domState}`);
  assert.ok(snapshot.backendNodeMap[entry[0]], `Missing backend ID for ${name}`);
  return entry[0];
}

test('real browser provider preserves identity, invalidates on navigation and emits cached-frame chunks', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    headless: true,
    args: ['--disable-dev-shm-usage'],
    timeout: 60_000,
  });
  const page = await browser.newPage();
  try {
    await page.setContent('<button>Primary control</button>');
    const first = await getA11yDOM(page, false, false, undefined, {useCache: true});
    assertElement(first, 'Primary control');
    assert.equal(domSnapshotCache.get(page), first);
    await page.reload({waitUntil: 'domcontentloaded'});
    assert.equal(domSnapshotCache.get(page), null);
    await page.setContent('<button>Replacement control</button><iframe srcdoc="<div><section><button>Frame control</button></section></div>"></iframe><iframe srcdoc="<div><section><button>Sibling control</button></section></div>"></iframe>');
    await page.frameLocator('iframe').first().getByRole('button', {name: 'Frame control'}).waitFor({state: 'attached'});
    const fresh = await getA11yDOM(page, false, false, undefined, {useCache: true});
    assertElement(fresh, 'Replacement control');
    const frameId = assertElement(fresh, 'Frame control');
    assert.ok(!frameId.startsWith('0-'), 'iframe element must have its own frame index');
    const siblingId = assertElement(fresh, 'Sibling control');
    assert.notEqual(frameId.split('-')[0], siblingId.split('-')[0], 'siblings must not share frame IDs');
    assert.ok(![...fresh.elements.values()].some(node => node.name === 'Primary control'));
    const cachedText = fresh.domState;
    const chunks = [];
    const streamed = await getA11yDOM(page, false, false, undefined, {
      useCache: true,
      enableStreaming: true,
      onFrameChunk: chunk => chunks.push(chunk),
    });
    assertElement(streamed, 'Replacement control');
    assertElement(streamed, 'Frame control');
    assertElement(streamed, 'Sibling control');
    assert.ok(chunks.length >= 3, 'streaming observation must emit main and iframe chunks even when a snapshot is cached');
    assert.deepEqual(chunks.map(chunk => chunk.order).sort((a, b) => a - b), chunks.map((_, i) => i));
    assert.equal(fresh.domState, cachedText, 'streaming must not mutate the shared snapshot');
  } finally {
    await disposeCDPClientForPage(page);
    await browser.close();
  }
});
