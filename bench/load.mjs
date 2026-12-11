import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { availableParallelism, loadavg } from 'node:os';
import { createRuntime } from '@tzarebczan/legba';
import { listen } from '../skills/legba/scripts/runtime/http.mjs';
import { workload } from './fixture.mjs';

const fixture = await workload();
const workers = 4, clients = 8, total = 200;
const token = randomBytes(32).toString('hex');
const runtime = createRuntime({ origins: [fixture.url], concurrency: workers, warm: 2, maxQueue: clients });
const samples = [];
const metadata = { started: new Date().toISOString(), node: process.version, platform: process.platform,
  cores: availableParallelism(), load: loadavg(), workers, clients, total };
let http, next = 0;

async function request() {
  const job = fixture.job();
  const start = performance.now();
  const result = await fetch(http.url + '/v1/render', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(job.input), signal: AbortSignal.timeout(35_000),
  });
  if (!result.ok) throw Error('HTTP ' + result.status);
  const { content, timing } = await result.json();
  const ms = performance.now() - start;
  job.verify(content);
  return { ms, queueMs: timing.queueMs, totalMs: timing.totalMs };
}

async function client() {
  while (next < total) {
    const job = ++next;
    try { samples.push({ job, ...await request() }); }
    catch (error) { samples.push({ job, error: error.message.slice(0, 120) }); }
  }
}

function distribution(field) {
  const values = samples.map(row => row[field]).sort((a, b) => a - b);
  const at = p => values[Math.ceil(values.length * p) - 1];
  return { p50: at(.50), p95: at(.95), p99: at(.99), max: at(1) };
}

try {
  await runtime.start();
  http = await listen(runtime, { token, port: 0 });
  await request(); // Unmeasured, verified warm-up.
  const started = performance.now();
  await Promise.all(Array.from({ length: clients }, client));
  const elapsedMs = performance.now() - started;
  const stats = runtime.stats();
  const failed = samples.filter(row => row.error).length;
  const valid = !failed && samples.length === total && stats.succeeded === total + 1 &&
    stats.running === 0 && stats.queued === 0 && stats.launches === 1;
  const summary = { valid, attempted: samples.length, failed, elapsedMs,
    ...(valid ? { perSecond: total * 1000 / elapsedMs, callerMs: distribution('ms'),
      queueMs: distribution('queueMs'), runtimeMs: distribution('totalMs') } : {}) };
  metadata.endLoad = loadavg();
  await writeFile(process.env.BENCH_RESULT ?? 'bench/latest-load.json',
    JSON.stringify({ metadata, stats, summary, samples }, null, 2) + '\n');
  console.log({ summary, stats });
  if (!valid) process.exitCode = 1;
} finally {
  await http?.close();
  await runtime.close();
  await fixture.close();
}
