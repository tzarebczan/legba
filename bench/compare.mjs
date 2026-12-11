import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createRuntime } from '@tzarebczan/legba';
import { listen } from '../skills/legba/scripts/runtime/http.mjs';
import { command } from '../test/site.mjs';
import { workload } from './fixture.mjs';

const baseline = '6f36a8b15fe9f64a3aaedee84fa6efc61874603d';
const rounds = Number(process.env.ROUNDS ?? 7);
if (!Number.isInteger(rounds) || rounds < 5) throw Error('Use at least 5 rounds.');
const profile = process.argv.includes('--profile');
const target = process.env.BENCH_RESULT ?? 'bench/latest.json';
const dir = await mkdtemp(join(tmpdir(), 'legba-bench-'));
const original = join(dir, 'render.mjs');
const renderer = resolve('skills/legba/scripts/render.mjs');
const cli = resolve('skills/legba/scripts/browser.mjs');
const env = { LEGBA_PLAYWRIGHT_BASE: resolve('package.json') };
const token = randomBytes(32).toString('hex');
const metadata = { baseline, node: process.version, platform: process.platform, cores: availableParallelism(),
  load: loadavg(), rounds, started: new Date().toISOString() };
const samples = [];
const workers = 4, batchSize = 12;
let http;

async function cliRender(job, upstream, wait, debug = false) {
  const args = [job.input.url, '--proxy', fixture.url];
  if (wait !== undefined) args.push('--wait', String(wait));
  if (!upstream && job.input.waitFor) args.push('--wait-for', job.input.waitFor);
  const run = await command(upstream ? original : renderer, args, '', debug ? { ...env, DEBUG: 'pw:browser,pw:api' } : env);
  if (run.code !== 0) throw Error('Renderer exit ' + run.code + ' ' + run.signal);
  if (debug) {
    for (const line of run.stderr.split('\n')) {
      const event = line.match(/^(\S+) pw:\w+ .*?(<launching>|<launched>|<process did exit|waiting for timeout|(?:=>|<=) (?:browserType\.launch|page\.goto|page\.waitForTimeout|page\.content|browser\.close))/);
      if (event) console.error(event[1], event[2]);
    }
  }
  return run.stdout;
}

async function serviceRender(job) {
  const res = await fetch(http.url + '/v1/render', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(job.input), signal: AbortSignal.timeout(35_000),
  });
  if (!res.ok) throw Error('Service HTTP ' + res.status);
  return res.json();
}

async function localCLI(job, connect) {
  const args = ['render', job.input.url, '--format', 'html'];
  if (connect) args.push('--connect', new URL(http.url).port);
  else args.push('--allow-origin', fixture.url);
  const run = await command(cli, args, '', connect ? { LEGBA_LOCAL_TOKEN: token } : {});
  if (run.code !== 0) throw Error('Local CLI exit ' + run.code + ' ' + run.signal);
  return run.stdout;
}

async function originalBatch(jobs) {
  const output = [];
  let next = 0;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < jobs.length) {
      const index = next++;
      try { output[index] = await cliRender(jobs[index], true, 0); }
      catch { output[index] = null; }
    }
  }));
  return output;
}

async function localBatch(jobs) {
  const input = jobs.map(job => JSON.stringify(job.input)).join('\n') + '\n';
  const run = await command(cli, ['batch', '--concurrency', String(workers), '--allow-origin', fixture.url], input);
  const output = [];
  for (const line of run.stdout.trim().split('\n')) {
    const row = JSON.parse(line);
    if (row.line < 1 || row.line > jobs.length || Object.hasOwn(output, row.line - 1)) throw Error('Bad batch correlation');
    output[row.line - 1] = row.result?.content;
  }
  if (run.code !== 0) throw Error('Batch process failed.');
  return output;
}

async function measure(name, round) {
  const batch = name.startsWith('batch');
  const delayed = name.includes('hydration');
  const jobs = Array.from({ length: batch ? batchSize : 1 }, () => fixture.job(delayed));
  let output = [], error, stages;
  const start = performance.now();
  try {
    if (batch) output = await (name === 'batchUpstream' ? originalBatch : localBatch)(jobs);
    else if (name.endsWith('CLI')) output = [await localCLI(jobs[0], name === 'connectedCLI')];
    else if (name.endsWith('Http')) {
      const result = await serviceRender(jobs[0]);
      stages = result.timing;
      output = [result.content];
    } else {
      const wait = name === 'tuned' ? 0 : name === 'hydrationUpstream' ? 200 : undefined;
      output = [await cliRender(jobs[0], name !== 'coldFork', wait)];
    }
  } catch (e) { error = e.message; }
  const ms = performance.now() - start;
  let failed = 0;
  for (const [i, job] of jobs.entries()) {
    try { job.verify(output[i]); }
    catch (e) { failed++; error ??= e.message.slice(0, 120); }
  }
  samples.push({ name, round, ms, attempted: jobs.length, failed, error, stages,
    docs: jobs.reduce((n, j) => n + j.count.doc, 0), data: jobs.reduce((n, j) => n + j.count.data, 0) });
  console.error(round, name, ms.toFixed(1) + 'ms', jobs.length - failed + '/' + jobs.length, error ?? '');
}

const fixture = await workload();
const pool = createRuntime({ origins: [fixture.url], concurrency: workers, warm: 2 });
try {
  for (const file of ['render.mjs', 'apikey.mjs']) {
    await writeFile(join(dir, file), execFileSync('git', ['show', baseline + ':skills/legba/scripts/' + file]));
  }
  const browser = await chromium.launch({ chromiumSandbox: true });
  metadata.chromium = browser.version();
  await browser.close();
  const started = performance.now();
  await pool.start();
  http = await listen(pool, { port: 0, token });
  metadata.startMs = performance.now() - started;
  const prime = fixture.job();
  prime.verify((await serviceRender(prime)).content);
  if (profile) {
    const job = fixture.job();
    job.verify(await cliRender(job, true, undefined, true));
    const warm = fixture.job();
    const result = await serviceRender(warm);
    warm.verify(result.content);
    console.error({ metadata, warm: result.timing, stats: pool.stats() });
  } else {
    const cases = ['original', 'readyHttp', 'tuned', 'coldFork', 'localCLI', 'connectedCLI',
      'hydrationUpstream', 'hydrationHttp', 'batchUpstream', 'batchFork'];
    for (let round = 1; round <= rounds; round++) {
      for (const name of round % 2 ? cases : cases.toReversed()) await measure(name, round);
    }
    const summary = {};
    for (const name of cases) {
      const rows = samples.filter(item => item.name === name);
      const times = rows.map(item => item.ms).sort((a, b) => a - b);
      const failed = rows.reduce((n, row) => n + row.failed, 0);
      const median = (times[Math.floor((rounds - 1) / 2)] + times[Math.floor(rounds / 2)]) / 2;
      summary[name] = {
        attempted: rows.reduce((n, row) => n + row.attempted, 0), failed,
        ...(failed ? {} : { median, min: times[0], max: times.at(-1) }),
      };
      if (failed) process.exitCode = 1;
    }
    metadata.endLoad = loadavg();
    await writeFile(target, JSON.stringify({ metadata, workers, batchSize, summary, samples }, null, 2) + '\n');
    console.table(summary);
  }
} finally {
  await http?.close();
  await pool.close();
  await fixture.close();
  await rm(dir, { recursive: true, force: true });
}
