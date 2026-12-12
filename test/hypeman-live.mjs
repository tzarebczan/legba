import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { workload } from '../bench/fixture.mjs';

const temp = await mkdtemp(join(tmpdir(), 'legba-vm-live-'));
const cfg = JSON.parse(await readFile('examples/hypeman.json'));
const { LEGBA_VM_IMAGE: image, LEGBA_VM_SUBNET: subnet, HYPEMAN_TOKEN } = process.env;
assert.ok(image && subnet && HYPEMAN_TOKEN, 'Use a dedicated Hypeman test host and the Legba guest image.');
Object.assign(cfg.workers[0].hypeman, { image, subnet });
if (process.env.HYPEMAN_API) cfg.workers[0].hypeman.api = process.env.HYPEMAN_API;
const fixture = await workload(subnet + '.1');
cfg.workers[0].origins.push(fixture.url);
cfg.workflows.path = join(temp, 'runs.sqlite');
const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
cfg.port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const path = join(temp, 'config.json');
await writeFile(path, JSON.stringify(cfg));
const token = () => randomBytes(32).toString('hex');
const env = {
  ...process.env,
  LEGBA_LOCAL_TOKEN: token(),
  LEGBA_AGENT_TOKEN: token(),
  LEGBA_WORKFLOW_KEY: token(),
};
let child, closed;
async function start() {
  child = spawn(process.execPath, ['platform/start.mjs', path], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  closed = once(child, 'close');
  await Promise.race([
    once(child.stdout, 'data', { signal: AbortSignal.timeout(90000) }),
    closed.then(() => {
      throw Error('Coordinator failed to start.');
    }),
  ]);
}
async function stop() {
  if (!child) return;
  child.kill('SIGTERM');
  const [status] = await closed;
  child = null;
  assert.equal(status, 0);
}
async function run(body) {
  const response = await fetch('http://127.0.0.1:' + cfg.port + (body ? '/api/run' : '/api/state'), {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.LEGBA_AGENT_TOKEN },
    signal: AbortSignal.timeout(60000),
  });
  const value = await response.json();
  assert.ok(response.ok, JSON.stringify(value.error));
  return value;
}
try {
  await start();
  const source = await readFile('examples/approval.js', 'utf8');
  const first = await run({ op: 'workflow', isolation: 'vm', input: { source } });
  assert.equal(first.workflow.state, 'paused');
  assert.equal(first.workflow.mode, 'vm');
  assert.equal(first.snapshot, undefined);
  assert.equal(first.ticket, undefined);
  console.log('Paused after filling a form. Stopping coordinator.');
  await stop();
  await start();
  const { id, revision } = first.workflow;
  const state = await run();
  assert.equal(state.workflows[0].id, id);
  assert.equal((await run({ op: 'checkpoint', id, revision })).label, first.workflow.label);
  // A second job in this slot must receive a clean browser while the form is parked.
  const independent = await run({
    op: 'code',
    isolation: 'vm',
    input: {
      source:
        'const b = tools.browser; await b.open({url:"http://127.0.0.1:7332/"}); await b.click({selector:"button"}); return await b.text({selector:"output"});',
    },
  });
  assert.equal(independent.value, 'Total $187');
  const resumed = await run({ op: 'continue', id, revision, input: { value: 'yes' } });
  assert.deepEqual(resumed.value, { unit: 187, output: 'Total $561', correct: true });
  assert.deepEqual(
    resumed.trace.map((item) => item.name),
    ['click', 'text'],
  );
  console.log('Restored the same page and interpreter after a restart.', resumed.value);
  const { id: page } = await run({ op: 'open', isolation: 'vm', input: { url: 'http://127.0.0.1:7332/' } });
  const ref = { id: page, revision: 0, isolation: 'vm' };
  await delay(1650); // Exercise a health check after replacing the previous VM.
  assert.equal((await run()).workers[0].session.id, page);
  await run({ ...ref, op: 'step', input: [{ action: 'fill', selector: '#qty', value: '5' }] });
  const answer = await run({
    ...ref,
    op: 'session-code',
    input: {
      source:
        'await tools.browser.click({selector:"button"});return await tools.browser.text({selector:"output"});',
    },
  });
  assert.equal(answer.value, 'Total $935');
  assert.match((await run({ ...ref, op: 'step', input: [] })).text, /Total \$935/);
  await run({ ...ref, op: 'end' });
  console.log('Verified a clean second VM and switching from direct steps to Code Mode and back.');
  const samples = [],
    summary = {};
  const modes = ['order', 'immediate', 'delayed'];
  const rounds = Number(process.env.ROUNDS ?? 7);
  assert.ok(Number.isInteger(rounds) && rounds >= 3);
  for (let round = 0; round < rounds; round++)
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[(i + round) % modes.length];
      const until = Date.now() + 30000;
      while (!(await run()).workers[0].ready) {
        assert.ok(Date.now() < until);
        await delay(50);
      }
      const job = mode === 'order' ? null : fixture.job(mode === 'delayed');
      const before = performance.now();
      const result = await run({
        op: 'render',
        isolation: 'vm',
        input: job?.input ?? { url: 'http://127.0.0.1:7332' },
      });
      const ms = performance.now() - before;
      if (job) job.verify(result.content);
      else assert.equal(result.title, 'Order review');
      samples.push({
        mode,
        round,
        ms,
        queueMs: result.queueMs,
        acquireMs: result.timing.acquireMs,
        ...job?.count,
      });
    }
  for (const mode of modes) {
    const median = (key) =>
      samples
        .filter((s) => s.mode === mode)
        .map((s) => s[key])
        .sort((a, b) => a - b)[Math.floor(rounds / 2)];
    summary[mode] = { endToEndMs: median('ms'), queueMs: median('queueMs'), acquireMs: median('acquireMs') };
  }
  console.table(summary);
  if (process.env.BENCH_RESULT)
    await writeFile(
      process.env.BENCH_RESULT,
      JSON.stringify(
        {
          date: new Date(),
          node: process.version,
          rounds,
          backend: 'firecracker',
          resumed: resumed.value,
          afterResume: resumed.trace.map((row) => row.name),
          summary,
          samples,
        },
        null,
        2,
      ) + '\n',
    );
} finally {
  await fixture.close();
  await stop();
  await rm(temp, { force: true, recursive: true });
}
