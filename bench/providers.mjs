import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { availableParallelism, loadavg } from 'node:os';
import { chromium } from 'playwright';
import { createRuntime } from '@tzarebczan/legba';
import { listen } from '../skills/legba/scripts/runtime/http.mjs';
import { capture } from '../skills/legba/scripts/runtime/job.mjs';
import { BrowserPool, launchOptions } from '../skills/legba/scripts/runtime/browser.mjs';
import { workload } from './fixture.mjs';
import { exampleSite } from '../platform/example-site.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { command } from '../test/site.mjs';

const rounds = Number(process.env.ROUNDS ?? 25);
if (!Number.isInteger(rounds) || rounds < 5) throw Error('Use at least 5 rounds.');
const orders = process.env.WORKFLOW === 'orders';
const original = process.env.ORIGINAL === '1';
if (orders && original)
  throw Error('The public Legba renderer has no form action API. Use the document workload.');
const fixture = orders
  ? await orderWorkload(process.env.BENCH_FIXTURE)
  : await workload(undefined, process.env.BENCH_FIXTURE);
const secret = randomBytes(32).toString('hex');
const warm = Number(process.env.STANDBY ?? 1);
const pool = createRuntime({ origins: [fixture.url], warm, code: orders });
const samples = [],
  cleanup = [];
const metadata = {
  started: new Date().toISOString(),
  rounds,
  warm,
  workflow: orders ? 'orders' : 'documents',
  node: process.version,
  cores: availableParallelism(),
  load: loadavg(),
  browsers: {},
  setupMs: {},
  transport: process.env.BENCH_FIXTURE ? 'external-fixture' : 'loopback',
};
const providers = new Map();
const endpoints = {
  kernel: process.env.KERNEL_CDP,
  browserless: process.env.BROWSERLESS_CDP,
  browserbase: process.env.BROWSERBASE_CDP,
};

async function orderWorkload(external) {
  const site = external ? { origin: new URL(external).origin, close() {} } : await exampleSite(0);
  const source = (await readFile(new URL('../examples/orders.js', import.meta.url), 'utf8')).replace(
    'http://127.0.0.1:7332',
    site.origin,
  );
  return {
    url: site.origin,
    close: site.close,
    job() {
      return {
        input: { source },
        verifyExternal(value) {
          assert.deepEqual(value, {
            unit: 187,
            checks: [1, 3, 5].map((qty) => ({
              qty,
              output: 'Total $' + 187 * qty,
              correct: true,
            })),
          });
        },
      };
    },
  };
}

// Same work as examples/orders.js, driven directly by Playwright.
async function orderCheck(page) {
  const response = await page.goto(fixture.url);
  assert.ok(response?.ok());
  const prices = (await page.locator('.price').allInnerTexts()).map(Number);
  const unit = prices.reduce((sum, price) => sum + price, 0);
  const checks = [];
  for (const qty of [1, 3, 5]) {
    await page.locator('#qty').fill(String(qty));
    await page.locator('button').click();
    const output = await page.locator('output').innerText();
    checks.push({ qty, output, correct: output === 'Total $' + unit * qty });
  }
  return { unit, checks };
}

// A caller-owned, already-running browser per provider. Identical context,
// readiness, extraction and disposal. No account creation or implicit billing.
async function register(name, endpoint) {
  const start = performance.now();
  const browser = endpoint
    ? await chromium.connectOverCDP(endpoint, { timeout: 15_000 })
    : await chromium.launch(launchOptions());
  const reserve = new BrowserPool({ warm, chromium: { launch: async () => browser } });
  cleanup.push(() => reserve.close());
  await reserve.start();
  metadata.setupMs[name] = performance.now() - start;
  metadata.browsers[name] = browser.version();
  providers.set(name, async (input) => {
    const { context, page } = await reserve.take();
    const timer = setTimeout(() => void context.close().catch(() => {}), 25_000);
    try {
      if (orders) return await orderCheck(page);
      return (await capture(page, { ...input, waitUntil: 'load', steps: [] }, () => {})).content;
    } finally {
      clearTimeout(timer);
      await context.close();
    }
  });
}

function summarize(rows) {
  const failed = rows.filter((x) => !x.ok).length;
  if (failed) return { attempted: rows.length, failed };
  const ms = rows.map((x) => x.ms).sort((a, b) => a - b);
  const pct = (n) => +ms[Math.ceil(n * ms.length) - 1].toFixed(2);
  return { attempted: ms.length, failed, min: +ms[0].toFixed(2), p50: pct(0.5), p95: pct(0.95), max: pct(1) };
}

let stage = 'setup';
try {
  await register('playwright');
  if (original) {
    const baseline = '6f36a8b15fe9f64a3aaedee84fa6efc61874603d';
    const dir = await mkdtemp(join(tmpdir(), 'legba-original-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    for (const file of ['render.mjs', 'apikey.mjs']) {
      await writeFile(
        join(dir, file),
        execFileSync('git', ['show', baseline + ':skills/legba/scripts/' + file]),
      );
    }
    metadata.baseline = baseline;
    for (const name of ['original', 'originalTuned', 'legbaColdCLI']) {
      metadata.browsers[name] = metadata.browsers.playwright;
      providers.set(name, async (input) => {
        const cold = name === 'legbaColdCLI';
        const args = cold
          ? ['render', input.url, '--allow-origin', fixture.url, '--format', 'html']
          : [input.url, '--proxy', fixture.url];
        if (name === 'originalTuned') args.push('--wait', input.waitFor ? '200' : '0');
        if (cold && input.waitFor) args.push('--wait-for', input.waitFor);
        const result = await command(
          cold ? resolve('skills/legba/scripts/browser.mjs') : join(dir, 'render.mjs'),
          args,
          '',
          { LEGBA_PLAYWRIGHT_BASE: resolve('package.json') },
        );
        if (result.code !== 0) throw Error('CLI failed.');
        return result.stdout;
      });
    }
  }
  for (const [name, endpoint] of Object.entries(endpoints)) {
    if (!endpoint) continue;
    stage = name;
    await register(name, endpoint);
  }
  stage = 'legba';
  const start = performance.now();
  await pool.start();
  const http = await listen(pool, { port: 0, token: secret });
  cleanup.push(() => http.close());
  metadata.setupMs.legba = performance.now() - start;
  metadata.browsers.legba = metadata.browsers.playwright;
  providers.set('legba', async (input) => {
    const response = await fetch(http.url + (orders ? '/v1/code' : '/v1/render'), {
      method: 'POST',
      body: JSON.stringify(input),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
      signal: AbortSignal.timeout(35_000),
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    const result = await response.json();
    if (orders) {
      assert.equal(result.calls, 11);
      return result.value;
    }
    return result.content;
  });
  const names = [...providers.keys()];
  for (const name of names) {
    stage = name + ' warmup';
    const job = fixture.job();
    await job.verifyExternal(await providers.get(name)(job.input));
  }
  const summary = {};
  for (const task of orders ? ['orders'] : ['immediate', 'delayed']) {
    for (let round = 0; round < rounds; round++) {
      for (let i = 0; i < names.length; i++) {
        const name = names[(i + round) % names.length];
        const job = fixture.job(task === 'delayed');
        const begin = performance.now();
        let ms,
          ok = false;
        try {
          const output = await providers.get(name)(job.input);
          ms = performance.now() - begin;
          await job.verifyExternal(output);
          ok = true;
        } catch {
          process.exitCode = 1;
        }
        samples.push({ task, name, round, ok, ms: ms ?? performance.now() - begin, ...job.count });
      }
    }
    summary[task] = Object.fromEntries(
      names.map((name) => [name, summarize(samples.filter((s) => s.name === name && s.task === task))]),
    );
    console.table(summary[task]);
  }
  metadata.endLoad = loadavg();
  await writeFile(
    process.env.BENCH_RESULT ?? 'bench/latest-providers.json',
    JSON.stringify({ metadata, summary, samples }, null, 2) + '\n',
  );
} catch (err) {
  console.error(
    'Provider benchmark failed at ' + stage + ' (' + err.name + '). Verify browser and fixture connectivity.',
  );
  process.exitCode = 1;
} finally {
  await Promise.allSettled(cleanup.map((fn) => fn()));
  await pool.close();
  await fixture.close();
}
