import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createRuntime } from '@tzarebczan/legba';
import { listen } from '../skills/legba/scripts/runtime/http.mjs';
import { command, fixture, site } from './site.mjs';

const cli = resolve('skills/legba/scripts/browser.mjs');
const legacy = resolve('skills/legba/scripts/render.mjs');
let web, url;
before(async () => { web = await fixture(); url = web.url; });
after(() => web.close());

test('doctor identifies missing browser files without dumping local configuration', async t => {
  const empty = await mkdtemp(join(tmpdir(), 'legba-empty-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const run = await command(cli, ['doctor'], '', { PLAYWRIGHT_BROWSERS_PATH: empty });
  assert.equal(run.code, 3);
  assert.equal(JSON.parse(run.stderr).code, 'BROWSER_UNAVAILABLE');
  assert.match(run.stderr, /browser:install/);
  assert.ok(!run.stderr.includes(empty));
});

test('render CLI writes text, metadata, and PNG separately', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'legba-cli-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const screenshot = join(tmp, 'page.png');
  const out = join(tmp, 'result.json');
  const run = await command(cli, ['render', url + '/slow', '--wait-for', '#done', '--json', '--out', out, '--screenshot', screenshot]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, '');
  assert.equal(JSON.parse(await readFile(out)).content, 'Ready now');
  assert.equal((await readFile(screenshot)).subarray(1, 4).toString(), 'PNG');
});

test('batch returns one correlated result per nonblank line and exits nonzero for partial failure', async () => {
  const input = [JSON.stringify({ url: url + '/slow', waitFor: '#done' }), '', '{', 'x'.repeat(70000),
    JSON.stringify({ url: url + '/error' }), JSON.stringify({ url: url + '/state' })].join('\n');
  const run = await command(cli, ['batch', '--concurrency', '2'], input);
  assert.equal(run.code, 1, run.stderr);
  const rows = run.stdout.trim().split('\n').map(line => JSON.parse(line)).sort((a, b) => a.line - b.line);
  assert.deepEqual(rows.map(r => r.line), [1, 3, 4, 5, 6]);
  assert.equal(rows[0].result.content, 'Ready now');
  assert.deepEqual(rows.slice(1, 4).map(r => r.error.code), ['INVALID_JSON', 'BODY_LIMIT', 'HTTP_STATUS']);
  assert.equal(rows[4].result.content, 'clean');
});

test('compatibility command honors managed routing, explicit local, waits and release on failure', async t => {
  const events = [];
  const managed = await site((req, res) => {
    events.push([req.method, req.url]);
    const endpoint = new URL(url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      proxy_id: 'fixture', rules: { singleProxy: { scheme: 'http', host: endpoint.hostname, port: endpoint.port } },
      auth: { username: 'test-only', password: 'fixture-secret' },
    }));
  });
  t.after(() => managed.close());
  const env = { LEGBA_API_KEY: 'fixture-only', LEGBA_BASE: managed.url };
  const direct = await command(legacy, [url + '/slow', '--local', '--wait', '200'], '', env);
  assert.equal(direct.code, 0, direct.stderr);
  assert.match(direct.stdout, /Ready now/);
  assert.deepEqual(events, []);
  const viaService = await command(legacy, ['http://fixture.test/slow', '--wait-for', '#done'], '', env);
  assert.equal(viaService.code, 0, viaService.stderr);
  assert.match(viaService.stdout, /Ready now/);
  const failure = await command(legacy, ['http://fixture.test/error'], '', env);
  assert.notEqual(failure.code, 0);
  assert.doesNotMatch(failure.stderr, /fixture-secret|fixture-only/);
  assert.deepEqual(events, Array(2).fill([['GET', '/proxy?country=US&client_id=default'], ['POST', '/proxy/fixture/release']]).flat());
});

test('render --connect uses the existing service and never falls back to direct browsing', async t => {
  const token = 'local-test-'.repeat(4);
  const runtime = createRuntime({ origins: [url] });
  t.after(() => runtime.close());
  await runtime.start();
  const http = await listen(runtime, { token, port: 0 });
  t.after(() => http.close());
  const args = ['render', url + '/state', '--json', '--connect', new URL(http.url).port];
  const invoke = key => command(cli, args, '', { LEGBA_LOCAL_TOKEN: key, LEGBA_PLAYWRIGHT_BASE: 'invalid' });
  const bad = await invoke(token + 'wrong');
  assert.equal(bad.code, 1);
  assert.equal(JSON.parse(bad.stderr).code, 'UNAUTHORIZED');
  assert.equal(runtime.stats().accepted, 0);
  const result = await invoke(token);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).content, 'clean');
  assert.equal(runtime.stats().succeeded, 1);
  assert.equal(runtime.stats().launches, 1);
});

test('serve CLI reports readiness, accepts local CLI work and exits cleanly on SIGTERM', { timeout: 30_000 }, async t => {
  const env = { LEGBA_LOCAL_TOKEN: 'service-test-'.repeat(3) };
  const child = spawn(process.execPath, [cli, 'serve', '--allow-origin', url, '--port', '0', '--warm', '2'], {
    env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const stderr = createInterface({ input: child.stderr });
  const { value: line } = await stderr[Symbol.asyncIterator]().next();
  assert.match(line, /^Listening on http:\/\/127\.0\.0\.1:\d+$/);
  const service = new URL(line.split(' ').at(-1));
  const run = await command(cli, ['render', url, '--connect', service.port, '--json'], '', env);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).title, 'Fixture');
  const response = await fetch(new URL('/v1/stats', service), {
    headers: { authorization: 'Bearer ' + env.LEGBA_LOCAL_TOKEN },
  });
  assert.equal((await response.json()).succeeded, 1);
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [0, null]);
});

test('HTTP server authenticates, bounds input, returns structured outcomes, and drains on disconnect', async t => {
  const runtime = createRuntime({ origins: [url], concurrency: 1, maxQueue: 0 });
  t.after(() => runtime.close());
  const token = 'test-only-'.repeat(4);
  const http = await listen(runtime, { token, port: 0 });
  t.after(() => http.close());
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const stats = async () => (await fetch(http.url + '/v1/stats', { headers })).json();
  const post = (body, signal) => fetch(http.url + '/v1/render', { method: 'POST', headers, body, signal });
  assert.equal((await fetch(http.url + '/v1/stats')).status, 401);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post('x'.repeat(66000))).status, 413);
  assert.equal((await post(JSON.stringify({ url: 'https://example.org' }))).status, 403);
  assert.equal((await stats()).launches, 0);
  const result = await post(JSON.stringify({ url: url + '/slow', waitFor: '#done' }));
  assert.equal(result.status, 200);
  assert.equal((await result.json()).content, 'Ready now');
  const controller = new AbortController();
  const work = post(JSON.stringify({ url: url + '/hang' }), controller.signal);
  await waitFor(async () => (await stats()).running === 1);
  const busy = await post(JSON.stringify({ url }));
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get('retry-after'), '1');
  controller.abort();
  await assert.rejects(work, { name: 'AbortError' });
  await waitFor(async () => (await stats()).running === 0);
  assert.equal((await stats()).cancelled, 1);
});

async function waitFor(check) {
  const until = Date.now() + 5000;
  while (!await check()) {
    if (Date.now() >= until) assert.fail('Condition never became true');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('MCP SDK client discovers and calls real stdio tools, including image and error results', async t => {
  const client = new Client({ name: 'legba-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--allow-origin', url] });
  t.after(() => client.close());
  await client.connect(transport);
  const list = await client.listTools();
  assert.deepEqual(list.tools.map(tool => tool.name).sort(), ['browser_stats', 'render_page']);
  const result = await client.callTool({ name: 'render_page', arguments: { url: url + '/state', screenshot: true } });
  assert.equal(JSON.parse(result.content[0].text).content, 'clean');
  assert.equal(result.content[1].mimeType, 'image/png');
  const error = await client.callTool({ name: 'render_page', arguments: { url: 'https://example.org' } });
  assert.equal(error.isError, true);
  assert.equal(JSON.parse(error.content[0].text).code, 'ORIGIN_DENIED');
  const counters = await client.callTool({ name: 'browser_stats', arguments: {} });
  assert.equal(JSON.parse(counters.content[0].text).succeeded, 1);
});
