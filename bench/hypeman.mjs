import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { hypemanClient } from '../platform/hypeman.mjs';

const {
  HYPEMAN_API: api = 'http://127.0.0.1:4973',
  HYPEMAN_TOKEN: apiToken,
  LEGBA_VM_IMAGE: image,
  LEGBA_VM_SUBNET: subnet,
  BENCH_RESULT,
} = process.env;
const url = 'http://127.0.0.1:7332';
const rounds = Number(process.env.ROUNDS ?? 7);
assert.ok(Number.isInteger(rounds) && rounds >= 3 && image && apiToken && subnet);
const client = hypemanClient({
  api,
  apiToken,
  image,
  subnet,
  tenant: 'benchmark',
  region: 'local',
  origins: [url],
  code: true,
  demo: true,
});
const samples = [],
  owned = new Set();
async function launch(template) {
  const vm = await client.launch(template);
  owned.add(vm);
  return vm;
}
async function release(vm) {
  await client.remove(vm);
  owned.delete(vm);
}
const summary = {};
const render = async (vm) => {
  const reply = await client.run(
    vm,
    { op: 'render', id: randomUUID(), input: { url } },
    AbortSignal.timeout(20000),
  );
  assert.equal(reply.title, 'Order review');
  assert.match(reply.content, /Maple desk tray/);
};
async function measure(mode, round, template) {
  const start = performance.now();
  let vm;
  if (mode === 'restore') {
    const saved = await client.claim(await launch(template));
    const park = performance.now();
    await client.standby(saved);
    const standbyMs = performance.now() - park;
    vm = await client.restore(saved, null);
    vm.timing.standbyMs = standbyMs;
    owned.delete(saved);
    owned.add(vm);
  } else {
    vm = await client.claim(await launch(mode === 'fork' ? template : undefined));
    vm.timing.claimedMs = performance.now() - start;
  }
  const ready = performance.now();
  await render(vm);
  const firstRenderMs = performance.now() - ready;
  const next = performance.now();
  await render(vm);
  const warmRenderMs = performance.now() - next;
  samples.push({
    mode,
    round,
    ...vm.timing,
    firstRenderMs,
    warmRenderMs,
    firstResultMs: (vm.timing.claimedMs ?? vm.timing.browserReadyMs) + firstRenderMs,
  });
  await release(vm);
}
try {
  const template = await launch();
  await client.standby(template);
  const modes = ['cold', 'fork', 'restore'];
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < modes.length; i++) await measure(modes[(i + round) % 3], round, template);
  }
  for (const mode of modes) {
    const rows = samples.filter((x) => x.mode === mode);
    summary[mode] = {};
    for (const key of Object.keys(rows[0]).filter((k) => k.endsWith('Ms'))) {
      const values = rows.map((r) => r[key]).sort((a, b) => a - b);
      summary[mode][key] = +values[Math.floor(values.length / 2)].toFixed(2);
    }
  }
  console.table(summary);
  await writeFile(
    BENCH_RESULT ?? 'bench/latest-hypeman.json',
    JSON.stringify(
      { date: new Date(), rounds, backend: 'firecracker', node: process.version, summary, samples },
      null,
      2,
    ) + '\n',
  );
} finally {
  await Promise.all([...owned].map(release));
}
