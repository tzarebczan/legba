import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../test/site.mjs';
import { createFleet } from '../platform/fleet.mjs';
import { supervise } from '../platform/supervise.mjs';

const seconds = Number(process.env.SOAK_SECONDS || 60);
assert.ok(Number.isInteger(seconds) && seconds > 0 && seconds <= 604800, 'Use 1–604800 seconds');
const actor = { tenant: 'workshop', role: 'operator' };
const handles = [],
  workers = [];
const counts = {},
  samples = [],
  maxJobs = 25;
let fleet,
  peakWorkerRSS = 0,
  completed = 0;
const web = await fixture();
const url = web.url;
const sample = () => {
  const state = fleet.state(actor);
  peakWorkerRSS = Math.max(peakWorkerRSS, ...state.workers.map((w) => w.rss ?? 0));
  assert.ok(state.history.length <= 150);
  web.hits.length = 0;
};

async function lane(region, end) {
  const run = (op, input, session) =>
    fleet.run(actor, { op, region, input, id: session?.id, revision: session?.revision });
  for (let i = 0; performance.now() < end; i++) {
    const start = performance.now();
    let name;
    switch (i % 10) {
      case 1: {
        name = 'handoff';
        const session = { ...(await run('open', { url })), revision: 0 };
        await run('step', [{ action: 'fill', selector: '#q', value: 'ok' }], session);
        const taken = await run('take', {}, session);
        await run('manual', { action: 'key', key: 'Tab' }, taken);
        const returned = await run('return', {}, taken);
        const result = await run(
          'session-code',
          {
            source:
              'await tools.browser.click({selector:"button"}); return await tools.browser.text({selector:"output"});',
          },
          returned,
        );
        assert.equal(result.value, 'ok');
        await run('close', {}, returned);
        break;
      }
      case 3:
        name = 'delayed';
        assert.equal((await run('render', { url: url + '/slow', waitFor: '#done' })).content, 'Ready now');
        break;
      case 5:
        name = 'timeout';
        await assert.rejects(run('render', { url: url + '/hang', timeoutMs: 250 }), { code: 'TIMEOUT' });
        // A cancelled worker returns to service after its next idle health check.
        for (let poll = 0; poll < 100; poll++) {
          const node = fleet.state(actor).workers.find((w) => w.region === region);
          if (node.online && !node.busy) break;
          await delay(50);
        }
        break;
      case 7: {
        name = 'program';
        const result = await run('code', {
          source:
            'await tools.browser.open({url:"' +
            url +
            '"}); return (await tools.browser.all({selector:"a"})).length;',
        });
        assert.equal(result.value, 2);
        break;
      }
      default: {
        name = 'cleanStorage';
        const result = await run('render', { url: url + '/state' });
        assert.equal(result.region, region);
        assert.equal(result.content, 'clean');
      }
    }
    counts[name] = (counts[name] ?? 0) + 1;
    samples[completed++ % 10000] = performance.now() - start;
    sample();
  }
}
try {
  for (const region of ['east', 'west']) {
    const options = {
      name: region,
      region,
      tenant: actor.tenant,
      maxJobs,
      origins: [url],
      code: true,
      token: randomBytes(32).toString('hex'),
    };
    const handle = await supervise(options);
    handles.push(handle);
    workers.push({ ...options, url: handle.url });
  }
  fleet = createFleet({ workers, perTenant: 2, probeMs: 100 });
  await fleet.start();
  const start = performance.now();
  await Promise.all(workers.map((w) => lane(w.region, start + seconds * 1000)));
  await fleet.refresh();
  sample();
  const state = fleet.state(actor);
  assert.equal(state.active.length, 0);
  assert.ok(state.workers.every((w) => !w.session && w.online));
  samples.sort((a, b) => a - b);
  const output =
    JSON.stringify(
      {
        date: new Date(),
        node: process.version,
        fixture: 'local Chromium, two supervised processes on one host',
        targetSeconds: seconds,
        elapsedSeconds: (performance.now() - start) / 1000,
        maxJobs,
        completed,
        counts,
        sampled: samples.length,
        mixedCycleP95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
        peakSampledWorkerNodeRSSBytes: peakWorkerRSS,
        historyEntries: state.history.length,
        workers: state.workers.map((w, i) => ({ name: w.name, cycles: w.cycles, starts: handles[i].starts })),
      },
      null,
      2,
    ) + '\n';
  if (process.env.BENCH_RESULT) await writeFile(process.env.BENCH_RESULT, output);
  process.stdout.write(output);
} finally {
  await fleet?.close();
  await Promise.all(handles.map((h) => h.close()));
  await web.close();
}
