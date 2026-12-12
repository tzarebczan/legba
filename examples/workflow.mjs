import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exampleSite } from '../platform/example-site.mjs';
import { createFleet } from '../platform/fleet.mjs';
import { supervise } from '../platform/supervise.mjs';
import { openWorkflows } from '../platform/workflows.mjs';

const dir = await mkdtemp(join(tmpdir(), 'legba-demo-'));
const store = { path: join(dir, 'demo.sqlite'), key: randomBytes(32).toString('hex') };
const actor = { tenant: 'workshop', role: 'agent' };
const site = await exampleSite(0);
const source = (await readFile(new URL('./workflow.js', import.meta.url), 'utf8')).replace(
  'http://127.0.0.1:7332',
  site.origin,
);

async function segment(request) {
  const spec = {
    name: 'sample',
    tenant: actor.tenant,
    region: 'local',
    origins: [site.origin],
    code: true,
    token: randomBytes(32).toString('hex'),
  };
  const handle = await supervise(spec);
  const workflows = openWorkflows(store);
  const fleet = createFleet({ workers: [{ ...spec, url: handle.url }], workflows });
  try {
    await fleet.start();
    const result = await fleet.run(actor, request);
    console.log(
      result.workflow.state,
      result.trace.map((row) => row.name),
      result.workflow.label ?? result.value,
    );
    return result;
  } finally {
    await fleet.close();
    await handle.close();
    workflows.close();
  }
}

try {
  const { workflow } = await segment({ op: 'workflow', isolation: 'process', input: { source } });
  assert.equal(workflow.state, 'paused');
  console.log('Starting another worker and reopening SQLite.');
  const result = await segment({
    op: 'continue',
    id: workflow.id,
    revision: workflow.revision,
    input: { value: '3' },
  });
  assert.deepEqual(result.value, { unit: 187, output: 'Total $561', correct: true });
  assert.deepEqual(
    result.trace.map((row) => row.name),
    ['open', 'fill', 'click', 'text'],
  );
} finally {
  await site.close();
  await rm(dir, { recursive: true, force: true });
}
