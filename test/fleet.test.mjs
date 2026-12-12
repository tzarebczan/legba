import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createFleet } from '../platform/fleet.mjs';
import { supervise } from '../platform/supervise.mjs';
import { fixture } from './site.mjs';

const tenant = { tenant: 'studio', role: 'operator' };
const agent = { tenant: 'studio', role: 'agent' };
const second = { tenant: 'lab', role: 'operator' };
const handles = [];
let web, fleet, url;
async function until(predicate) {
  const end = Date.now() + 30000;
  while (!predicate()) {
    if (Date.now() >= end) assert.fail('Condition not reached in time');
    await delay(100);
    await fleet.refresh();
  }
}

before(async () => {
  web = await fixture();
  url = web.url;
  const workers = [];
  for (const [name, region, owner] of [
    ['a', 'west', tenant],
    ['b', 'east', tenant],
    ['c', 'east', second],
  ]) {
    const options = {
      tenant: owner.tenant,
      name,
      region,
      token: randomBytes(32).toString('hex'),
      origins: [url],
      code: Number(process.versions.node.split('.')[0]) >= 24,
      maxJobs: name === 'c' ? 2 : 50,
    };
    const handle = await supervise(options);
    handles.push(handle);
    workers.push({ ...options, url: handle.url });
  }
  fleet = createFleet({ workers, maxQueue: 1, perTenant: 1, probeMs: 150 });
  await fleet.start();
});
after(async () => {
  await fleet?.close();
  await Promise.all(handles.map((handle) => handle.close()));
  await web?.close();
});

test('real supervised workers respect placement, roles, draining, cancellation and tenant boundaries', async () => {
  const render = { op: 'render', input: { url }, region: 'west' };
  assert.equal((await fleet.run(agent, render)).worker, 'a');
  await assert.rejects(fleet.run(second, render), { code: 'NO_ROUTE' });
  assert.equal(fleet.state(second).history.length, 0);
  await assert.rejects(fleet.run(agent, { op: 'drain', id: 'a' }), { code: 'DENIED' });
  await fleet.run(tenant, { op: 'drain', id: 'a' });
  assert.equal((await fleet.run(agent, { ...render, region: undefined })).worker, 'b');
  await fleet.run(tenant, { op: 'resume', id: 'a' });
  const work = fleet.run(agent, { ...render, input: { url: url + '/hang' } });
  const cancelled = assert.rejects(work, { code: 'CANCELLED' });
  const pending = fleet.run(agent, render);
  await assert.rejects(fleet.run(agent, render), { code: 'QUEUE_FULL' });
  const id = fleet.state(tenant).active[0].id;
  await assert.rejects(fleet.run(second, { op: 'cancel', id }), { code: 'GONE' });
  await fleet.run(tenant, { op: 'cancel', id });
  await cancelled;
  assert.equal((await pending).worker, 'a');
  assert.equal(fleet.state(tenant).active.length, 0);
});

test('human and agent share one live environment with exclusive control and stale revision rejection', async () => {
  const { id } = await fleet.run(agent, { op: 'open', region: 'west', input: { url } });
  const run = (op, revision, input, actor = tenant) => fleet.run(actor, { op, id, revision, input });
  await assert.rejects(run('take', 0, {}, agent), { code: 'DENIED' });
  await assert.rejects(run('frame', 0, {}, second), { code: 'GONE' });
  const step = (input) => run('step', 0, input, agent);
  await step([{ action: 'fill', selector: '#q', value: 'agent' }]);
  const frame = await run('frame', 0);
  assert.equal(Buffer.from(frame.jpeg, 'base64').readUInt16BE(), 0xffd8);
  assert.equal((await run('take', 0)).owner, 'human');
  await assert.rejects(run('step', 1, [], agent), { code: 'CONTROL' });
  await assert.rejects(run('end', 1, {}, agent), { code: 'CONTROL' });
  await assert.rejects(run('manual', 1, { action: 'key', key: 'Enter' }, agent), { code: 'DENIED' });
  await run('manual', 1, { action: 'type', text: ' and human' });
  await run('return', 1);
  await assert.rejects(step([]), { code: 'STALE' });
  const result = await run('step', 2, [{ action: 'click', selector: 'button' }], agent);
  assert.ok(result.text.includes('agent and human'));
  if (Number(process.versions.node.split('.')[0]) >= 24) {
    assert.equal(
      (
        await run(
          'session-code',
          2,
          { source: 'return await tools.browser.text({selector:"output"});' },
          agent,
        )
      ).value,
      'agent and human',
    );
  }
  await run('close', 2);
  await assert.rejects(run('frame', 2), { code: 'GONE' });
  assert.ok(!JSON.stringify(fleet.state(tenant)).includes('agent and human'));
});

test('an idle lease counts toward tenant capacity across regions until explicitly released', async () => {
  const { id } = await fleet.run(agent, { op: 'open', region: 'west', input: { url } });
  const waiting = fleet.run(agent, { op: 'render', region: 'east', input: { url } });
  assert.equal(fleet.state(tenant).active[0].worker, undefined);
  await assert.rejects(fleet.run(agent, { op: 'open', region: 'east', input: { url } }), {
    code: 'QUEUE_FULL',
  });
  await fleet.run(tenant, { op: 'close', id, revision: 0 });
  assert.equal((await waiting).worker, 'b');
});

test('lease expiry stops an outstanding action and returns the worker to service', async () => {
  const { id } = await fleet.run(agent, { op: 'open', region: 'west', input: { url, ttlMs: 1000 } });
  await assert.rejects(
    fleet.run(agent, {
      op: 'step',
      id,
      revision: 0,
      input: [{ action: 'wait', selector: '#never' }],
    }),
    { code: 'GONE' },
  );
  assert.equal((await fleet.run(agent, { op: 'render', region: 'west', input: { url } })).title, 'Fixture');
});

test('lease expiry, worker recycling and process replacement release capacity without replay', async () => {
  const { id } = await fleet.run(second, { op: 'open', input: { url, ttlMs: 1000 } });
  await until(() => !fleet.state(second).workers[0].session);
  await assert.rejects(fleet.run(second, { op: 'frame', id }), { code: 'GONE' });
  await fleet.run(second, { op: 'render', input: { url } });
  await until(() => fleet.state(second).workers[0].cycles === 1);
  const path = '/hang?once';
  const job = fleet.run(second, { op: 'render', input: { url: url + path } });
  const failed = assert.rejects(job, { code: 'WORKER_LOST' });
  await until(() => web.hits.includes(path));
  process.kill(handles[2].pid, 'SIGTERM');
  await failed;
  await until(() => handles[2].starts > 1 && fleet.state(second).workers[0].online);
  assert.equal((await fleet.run(second, { op: 'render', input: { url } })).title, 'Fixture');
  assert.equal(web.hits.filter((v) => v === path).length, 1);
});
