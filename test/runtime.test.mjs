import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime } from '@tzarebczan/legba';
import { BrowserPool, chromiumEngine } from '../skills/legba/scripts/runtime/browser.mjs';
import { fixture } from './site.mjs';

let origin, runtime, web;
before(async () => {
  web = await fixture();
  origin = web.url;
  runtime = createRuntime({ origins: [origin], concurrency: 3, warm: 2 });
  await runtime.start();
});
after(async () => { await runtime?.close(); await web?.close(); });

test('loads JavaScript and waits for the requested result, captures PNG and full HTML', async () => {
  const result = await runtime.run({ url: origin + '/slow', waitFor: '#done', format: 'html', screenshot: true });
  assert.match(result.content, /<b id="done">Ready now<\/b>/);
  assert.equal(result.status, 200);
  assert.equal(Buffer.from(result.pngBase64, 'base64').subarray(1, 4).toString(), 'PNG');
  assert.ok(result.timing.totalMs >= result.timing.actionsMs);
});

test('executes ordered steps and returns visible text or resolved links', async () => {
  const result = await runtime.run({
    url: origin, steps: [
      { action: 'wait', selector: '#q' }, { action: 'fill', selector: '#q', value: 'completed' },
      { action: 'press', selector: '#q', key: 'Tab' }, { action: 'click', selector: 'button' },
    ], waitFor: 'output',
  });
  assert.match(result.content, /completed/);
  assert.match(result.content, /Hello 🌊/);
  assert.equal(result.title, 'Fixture');
  const links = await runtime.run({ url: origin, format: 'links' });
  assert.deepEqual(links.content, [{ href: origin + '/next', text: 'Next' }]);
});

test('shared Chromium never reuses cookies or storage across queued and subsequent jobs', async () => {
  const results = await Promise.all(Array.from({ length: 9 }, () => runtime.run({ url: origin + '/state' })));
  assert.ok(results.every(result => result.content === 'clean'));
  assert.equal(runtime.stats().launches, 1);
  assert.equal(runtime.stats().queued, 0);
  assert.equal(runtime.stats().running, 0);
});

test('rejects invalid requests before opening a browser and reports HTTP failures', async () => {
  const pool = createRuntime();
  try {
    for (const job of [{ url: 'file:///etc/hosts' }, { url: 'https://name:value@example.com' },
      { url: origin, steps: [{ action: 'evaluate' }] }, { url: origin, timeoutMs: 0 }, { url: origin, typo: 1 }]) {
      await assert.rejects(pool.run(job), { code: 'INVALID_INPUT' });
    }
    assert.equal(pool.stats().launches, 0);
  } finally { await pool.close(); }
  await assert.rejects(runtime.run({ url: origin + '/error' }), { code: 'HTTP_STATUS' });
  await assert.rejects(runtime.run({
    url: origin + '/navigation', steps: [{ action: 'click', selector: 'a' }], waitFor: '#never',
  }), { code: 'HTTP_STATUS' });
  await assert.rejects(runtime.run({ url: origin + '/large', format: 'html' }), { code: 'RESULT_LIMIT' });
});

test('a disconnected browser loses its entire reserve and the next job launches a replacement', async t => {
  const browsers = [];
  const pool = new BrowserPool({
    warm: 2,
    chromium: { async launch(options) {
      const browser = await chromiumEngine().launch(options);
      browsers.push(browser);
      return browser;
    } },
  });
  t.after(() => pool.close());
  await pool.start();
  assert.equal(pool.ready, 2);
  await browsers[0].close();
  assert.equal(pool.ready, 0);
  const { page, context } = await pool.take();
  await page.goto(origin + '/state');
  assert.equal(await page.innerText('body'), 'clean');
  assert.equal(pool.launches, 2);
  await context.close();
});

test('enforces exact origins on navigation, cross-origin redirects, and nested resources', async t => {
  const other = await fixture();
  t.after(() => other.close());
  await assert.rejects(runtime.run({ url: other.url }), { code: 'ORIGIN_DENIED' });
  const redirect = origin + '/redirect?to=' + encodeURIComponent(other.url + '/secret');
  await assert.rejects(runtime.run({ url: redirect }), { code: 'ROUTE_FAILED' });
  const asset = src => runtime.run({ url: origin + '/asset?src=' + encodeURIComponent(src), format: 'html' });
  assert.match((await asset(origin + '/script')).content, /data-asset="loaded"/);
  assert.doesNotMatch((await asset(other.url + '/script')).content, /data-asset="loaded"/);
  assert.doesNotMatch((await asset(redirect)).content, /data-asset="loaded"/);
  assert.deepEqual(other.hits, []);
});

test('queue saturation, queued expiry, active cancellation, and subsequent recovery', async t => {
  const pool = createRuntime({ concurrency: 1, maxQueue: 1, warm: 1 });
  t.after(() => pool.close());
  await pool.start();
  const controller = new AbortController();
  const hanging = pool.run({ url: origin + '/hang' }, { signal: controller.signal });
  const expiring = pool.run({ url: origin + '/never', timeoutMs: 70 });
  await assert.rejects(pool.run({ url: origin }), { code: 'QUEUE_FULL' });
  await assert.rejects(expiring, { code: 'TIMEOUT' });
  assert.equal(pool.stats().queued, 0);
  assert.ok(!web.hits.includes('/never'));
  controller.abort();
  await assert.rejects(hanging, { code: 'CANCELLED' });
  const next = await pool.run({ url: origin + '/state' });
  assert.equal(next.content, 'clean');
  await assert.rejects(pool.run({ url: origin, waitFor: '#missing', timeoutMs: 120 }), { code: 'TIMEOUT' });
  const stats = pool.stats();
  assert.equal(stats.timedOut, 2);
  assert.equal(stats.cancelled, 1);
  assert.equal(stats.failed, 3);
  assert.equal(stats.rejected, 1);
});

test('shutdown cancels active and waiting jobs, cleans up once, and refuses future work', async () => {
  const pool = createRuntime({ concurrency: 1 });
  await pool.start();
  const work = [pool.run({ url: origin + '/hang' }), pool.run({ url: origin })];
  await delay(30);
  const stopped = Promise.all(work.map(p => assert.rejects(p, { code: 'CANCELLED' })));
  await Promise.all([pool.close(), pool.close(), stopped]);
  assert.equal(pool.stats().running, 0);
  assert.equal(pool.stats().connected, false);
  await assert.rejects(pool.run({ url: origin }), { code: 'CLOSED' });
});
