import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fleetClient, recommendBrowserMode } from '@tzarebczan/legba';
import { createFleet } from '../platform/fleet.mjs';
import { serveFleet } from '../platform/server.mjs';
import { openWorkflows } from '../platform/workflows.mjs';
import { supervise } from '../platform/supervise.mjs';
import { fixture } from './site.mjs';

const skip = Number(process.versions.node.split('.')[0]) < 24;
const key = () => randomBytes(32).toString('hex');
const actor = { tenant: 'lab', role: 'agent' };
const operator = { ...actor, role: 'operator' };

async function setup(t) {
  const temp = await mkdtemp(join(tmpdir(), 'legba-checkpoint-'));
  const web = await fixture();
  const options = { path: join(temp, 'runs.sqlite'), key: key(), maxPaused: 2 };
  const worker = {
    tenant: actor.tenant,
    region: 'east',
    name: 'one',
    token: key(),
    origins: [web.url],
    code: true,
  };
  let handle, workflows, fleet;
  async function close() {
    await fleet?.close();
    await handle?.close();
    workflows?.close();
    handle = fleet = workflows = undefined;
  }
  async function start(settings = options) {
    await close();
    workflows = openWorkflows(settings);
    handle = await supervise(worker);
    fleet = createFleet({ workers: [{ ...worker, url: handle.url }], workflows, probeMs: 100 });
    await fleet.start();
    return fleet;
  }
  t.after(async () => {
    await close();
    await web.close();
    await rm(temp, { recursive: true, force: true });
  });
  return { web, start, options, worker, close };
}
test('mode guidance handles unavailable features and fixed sequences without a browser', () => {
  const features = { code: true, workflows: true };
  assert.equal(recommendBrowserMode({ output: 'screenshot', turns: 3 }, features).mode, 'raw');
  assert.equal(recommendBrowserMode({ turns: 3 }, features).mode, 'code');
  assert.equal(recommendBrowserMode({ output: 'computed' }, { code: false }).mode, 'raw');
  assert.equal(recommendBrowserMode({ samePageAfterResume: true }, features).mode, null);
  assert.equal(
    recommendBrowserMode({ samePageAfterResume: true }, { ...features, vmWorkflows: true }).isolation,
    'vm',
  );
});
test(
  'persist the real interpreter, restart the worker, resume twice, and never repeat earlier browser calls',
  { skip },
  async (t) => {
    const { web, start, options, worker } = await setup(t);
    let fleet = await start();
    const source =
      'const b=tools.browser; await b.open({url:"' +
      web.url +
      '/once"}); const a=[await b.text({selector:"h1"})]; for(let i=0;i<2;i++) a.push(await tools.workflow.checkpoint({label:"round "+i}));return a;';
    const first = await fleet.run(actor, { op: 'workflow', input: { source } });
    assert.equal(first.workflow.label, 'round 0');
    assert.equal(first.workflow.mode, 'fresh');
    assert.equal(first.calls, 2);
    assert.ok(!('snapshot' in first));
    assert.equal((await readFile(options.path)).includes('round 0'), false);
    const { id, revision } = first.workflow;
    const next = { op: 'continue', id, revision, input: { value: 'saved' } };
    assert.deepEqual(fleet.state({ tenant: 'other' }).workflows, []);
    await assert.rejects(fleet.run({ tenant: 'other', role: 'operator' }, next), { code: 'GONE' });
    await assert.rejects(fleet.run(actor, { ...next, input: { snapshot: 'forged' } }), {
      code: 'INVALID_INPUT',
    });
    await assert.rejects(fleet.run(actor, { ...next, isolation: 'vm' }), { code: 'NO_ROUTE' });
    fleet = await start({ ...options, key: key() });
    await assert.rejects(fleet.run(actor, next), { code: 'CHECKPOINT_INVALID' });
    worker.origins = [web.url, 'https://example.com'];
    fleet = await start();
    await assert.rejects(fleet.run(actor, next), { code: 'POLICY_CHANGED' });
    worker.origins = [web.url];
    fleet = await start();
    const attempts = await Promise.allSettled([fleet.run(actor, next), fleet.run(actor, next)]);
    const second = attempts.find((x) => x.status === 'fulfilled').value;
    assert.equal(attempts.find((x) => x.status === 'rejected').reason.code, 'STALE');
    assert.equal(second.workflow.label, 'round 1');
    assert.equal(second.workflow.revision, 2);
    const done = await fleet.run(actor, { ...next, revision: 2, input: { value: 'done' } });
    assert.deepEqual(done.value, ['Hello 🌊', 'saved', 'done']);
    assert.equal(done.workflow.state, 'completed');
    assert.equal(web.hits.filter((x) => x === '/once').length, 1);
    await assert.rejects(fleet.run(actor, { ...next, revision: 2 }), { code: 'STALE' });
    assert.ok(!JSON.stringify(fleet.state(actor)).includes('saved'));
  },
);
test('a claimed checkpoint cannot be retried after a failed continuation or a crash', { skip }, async (t) => {
  const { start, options, worker } = await setup(t);
  const fleet = await start();
  const source = 'await tools.workflow.checkpoint({label:"pause"});return missing.field;';
  const first = await fleet.run(actor, { op: 'workflow', input: { source } });
  const next = { op: 'continue', id: first.workflow.id, revision: first.workflow.revision };
  await assert.rejects(fleet.run(actor, next), { code: 'CODE_FAILED' });
  await assert.rejects(fleet.run(actor, next), { code: 'STALE' });
  assert.equal(fleet.state(actor).workflows[0].state, 'interrupted');
  const second = await fleet.run(actor, { op: 'workflow', input: { source } });
  const { id, revision } = second.workflow;
  const other = openWorkflows(options);
  const checkpoint = other.claim(actor.tenant, id, revision);
  other.begin(worker, checkpoint);
  other.close();
  await assert.rejects(fleet.run(actor, { op: 'continue', id, revision }), { code: 'STALE' });
  await assert.rejects(fleet.run(actor, { op: 'discard', id, revision }), { code: 'DENIED' });
  assert.deepEqual(await fleet.run(operator, { op: 'discard', id, revision }), { discarded: true });
});
test(
  'connected MCP chooses a path, switches raw and code on one page, then resumes a workflow',
  { skip },
  async (t) => {
    const { web, start } = await setup(t);
    const fleet = await start();
    const token = key();
    const http = await serveFleet(fleet, { port: 0, identities: [{ ...actor, token }] });
    t.after(() => http.close());
    const port = new URL(http.url).port;
    await assert.rejects(fleetClient(Number(port), token, { isolation: 'vm' }), { code: 'NO_ROUTE' });
    const client = new Client({ name: 'agent', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      env: { ...process.env, LEGBA_LOCAL_TOKEN: token },
      args: [
        resolve('skills/legba/scripts/browser.mjs'),
        'mcp',
        '--connect',
        port,
        '--region',
        'east',
        '--isolation',
        'process',
      ],
    });
    t.after(() => client.close());
    await client.connect(transport);
    async function call(name, input = {}) {
      const result = await client.callTool({ name, arguments: input });
      assert.equal(Boolean(result.isError), false, result.content[0]?.text);
      return JSON.parse(result.content[0].text);
    }
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of [
      'render_page',
      'run_browser_code',
      'start_browser_workflow',
      'open_browser',
      'code_on_browser',
    ])
      assert.ok(names.includes(name));
    assert.equal((await call('choose_browser_mode', { turns: 1 })).mode, 'raw');
    assert.equal((await call('choose_browser_mode', { turns: 4 })).mode, 'code');
    const { id } = await call('open_browser', { url: web.url });
    const ref = { id, revision: 0 };
    await call('browser_steps', { ...ref, steps: [{ action: 'fill', selector: '#q', value: 'from raw' }] });
    const computed = await call('code_on_browser', {
      ...ref,
      source:
        'await tools.browser.click({selector:"button"});return await tools.browser.text({selector:"output"});',
    });
    assert.equal(computed.value, 'from raw');
    assert.match((await call('browser_steps', { ...ref, steps: [] })).text, /from raw/);
    await call('end_browser', ref);
    const { workflow } = await call('start_browser_workflow', {
      isolation: 'process',
      source: 'const first=4; return first+Number(await tools.workflow.checkpoint({label:"amount"}));',
    });
    const state = await call('browser_stats');
    assert.equal(state.workflows[0].id, workflow.id);
    const prompt = await call('get_browser_checkpoint', { id: workflow.id, revision: workflow.revision });
    assert.equal(prompt.label, 'amount');
    assert.ok(!Object.hasOwn(prompt, 'snapshot'));
    const resumed = await call('resume_browser_workflow', {
      id: workflow.id,
      revision: workflow.revision,
      value: '6',
    });
    assert.equal(resumed.value, 10);
  },
);
test('checkpoint capacity, expiry and validation apply before dispatch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'legba-storage-'));
  const path = join(dir, 'db.sqlite');
  const node = { tenant: actor.tenant, name: 'node', region: 'us', origins: ['https://example.com'] };
  assert.throws(() => openWorkflows({ path, key: 'wrong' }), { code: 'CONFIG' });
  const storage = openWorkflows({ path, key: key(), ttlMs: 1000, maxPaused: 1 });
  t.after(async () => {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  const row = storage.begin(node);
  const result = storage.finish(row, node, { snapshot: 'saved', label: 'hello', bytesRead: 0 }, 100);
  assert.throws(() => storage.begin(node), { code: 'WORKFLOW_LIMIT' });
  assert.throws(() => storage.discard(actor.tenant, row.id, 0), { code: 'STALE' });
  const clock = t.mock.method(Date, 'now', () => result.workflow.expiresAt);
  assert.throws(() => storage.claim(actor.tenant, row.id, 1), { code: 'GONE' });
  assert.deepEqual(storage.list(actor.tenant), []);
  const next = storage.begin(node);
  assert.notEqual(next.id, row.id);
  assert.throws(() => storage.finish(next, node, { snapshot: 'saved', bytesRead: 0 }, 0), {
    code: 'TIMEOUT',
  });
  clock.mock.restore();
});
test('a mixed fleet never silently falls back to a process worker or loses a pause to an active discard', async (t) => {
  const { web, worker, options } = await setup(t);
  const handle = await supervise({ ...worker, code: false });
  const workflows = openWorkflows(options);
  const waiting = Promise.withResolvers(),
    started = Promise.withResolvers();
  const vm = {
    profile: 'lab',
    available: () => true,
    async rpc(request) {
      if (!request) return { tenant: actor.tenant, region: 'west', code: true, connected: true };
      if (request.op === 'workflow') {
        started.resolve(request.id);
        await waiting.promise;
        return { value: 'finished' };
      }
      return { content: 'VM' };
    },
  };
  const fleet = createFleet({
    workers: [
      { ...worker, url: handle.url, code: false },
      { ...worker, name: 'fire', region: 'west', vm },
    ],
    workflows,
  });
  t.after(async () => {
    waiting.resolve();
    await fleet.close();
    await handle.close();
    workflows.close();
  });
  await fleet.start();
  const render = { op: 'render', input: { url: web.url } };
  const result = await fleet.run(actor, render);
  assert.equal(result.worker, 'fire');
  await assert.rejects(fleet.run(actor, { ...render, region: 'east' }), { code: 'NO_ROUTE' });
  const done = fleet.run(actor, { op: 'workflow', input: { source: 'return 1' } });
  const id = await started.promise;
  await assert.rejects(fleet.run(operator, { op: 'discard', id, revision: 0 }), { code: 'BUSY' });
  waiting.resolve();
  assert.equal((await done).workflow.state, 'completed');
  await fleet.run(operator, { op: 'drain', id: 'fire' });
  await assert.rejects(fleet.run(actor, render), { code: 'NO_ROUTE' });
  await assert.rejects(fleet.run(actor, { ...render, isolation: 'vm' }), { code: 'NO_ROUTE' });
  assert.equal((await fleet.run(actor, { ...render, isolation: 'process' })).worker, 'one');
});

test('a refilled VM can dispatch while an earlier health check is still pending', async (t) => {
  let spare = true,
    checks = 0,
    used = 0;
  const refill = Promise.withResolvers(),
    stale = Promise.withResolvers();
  const vm = {
    available: () => spare,
    pending: () => refill.promise,
    async rpc(message) {
      if (!message) {
        if (++checks === 2) await stale.promise;
        return { tenant: actor.tenant, region: 'west', busy: checks === 2 };
      }
      if (++used === 1) spare = false;
      return { n: used };
    },
  };
  const fleet = createFleet({
    workers: [{ name: 'vm', region: 'west', tenant: actor.tenant, vm }],
    probeMs: 60000,
  });
  t.after(async () => {
    stale.resolve();
    await fleet.close();
  });
  await fleet.start();
  const render = { op: 'render', input: { url: 'https://example.com/', timeoutMs: 1000 } };
  await fleet.run(actor, render);
  const probe = fleet.refresh();
  const result = fleet.run(actor, render);
  assert.equal(used, 1);
  spare = true;
  refill.resolve();
  const second = await result;
  assert.equal(second.n, 2);
  stale.resolve();
  await probe;
  assert.equal((await fleet.run(actor, render)).n, 3);
});
