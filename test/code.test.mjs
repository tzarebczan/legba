import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createRuntime } from '@tzarebczan/legba';
import { listen } from '../skills/legba/scripts/runtime/http.mjs';
import { command, fixture } from './site.mjs';

const cli = resolve('skills/legba/scripts/browser.mjs');
const skip = Number(process.versions.node.split('.')[0]) < 24;

async function setup(t) {
  const web = await fixture();
  const runtime = createRuntime({ code: true, origins: [web.url] });
  t.after(async () => {
    await runtime.close();
    await web.close();
  });
  const source =
    'const browser=tools.browser; await browser.open({url:"' +
    web.url +
    '"}); let sum=0; ' +
    'for (const n of [3,5,8]) { await browser.fill({selector:"#q",value:String(n)}); await browser.click({selector:"button"}); ' +
    'sum+=Number(await browser.text({selector:"output"})); } return [sum, (await browser.all({selector:"a"})).length, typeof process, typeof fetch];';
  return { url: web.url, runtime, source };
}

test('default SDK denies code and opting in requires an origin', async (t) => {
  assert.throws(() => createRuntime({ code: true }), { code: 'CONFIG' });
  const runtime = createRuntime();
  t.after(() => runtime.close());
  await assert.rejects(runtime.code({ source: 'return 1' }), { code: 'DISABLED' });
  assert.equal(runtime.stats().launches, 0);
});

test('one program can drive a real browser repeatedly, compute, then exit cleanly', { skip }, async (t) => {
  const { runtime, source, url } = await setup(t);
  const result = await runtime.code({ source });
  assert.deepEqual(result.value, [16, 2, 'undefined', 'undefined']);
  assert.equal(result.calls, 11);
  const reads = await runtime.code({
    source:
      'const b = tools.browser; await b.open({url:"' +
      url +
      '"}); return await Promise.all([b.text({selector:"h1"}), b.all({selector:"a"})]);',
  });
  assert.deepEqual(reads.value, ['Hello 🌊', ['Next', 'Mail']]);
  await assert.rejects(runtime.code({ source: 'await tools.browser.open({url:"https://example.com"})' }), {
    code: 'ORIGIN_DENIED',
  });
  await assert.rejects(runtime.code({ source: 'for (;;) {}', timeoutMs: 300 }), { code: 'TIMEOUT' });
  await assert.rejects(
    runtime.code({
      source:
        'await tools.browser.open({url:"' + url + '"}); for(;;) await tools.browser.text({selector:"h1"});',
    }),
    { code: 'CALL_LIMIT' },
  );
  await assert.rejects(runtime.code({ source: 'return "x".repeat(300000)' }), { code: 'RESULT_LIMIT' });
  await assert.rejects(
    runtime.code({ source: 'let a = []; for(let i = 0; i < 16; i++) a = [a]; return a;' }),
    { code: 'RESULT_LIMIT' },
  );
  await assert.rejects(runtime.code({ source: 'return invalid.foo' }), { code: 'CODE_FAILED' });
  assert.equal((await runtime.run({ url: url + '/state' })).content, 'clean');
});

test('file CLI works standalone and over HTTP, MCP discovers and calls the program', { skip }, async (t) => {
  const { runtime, source, url } = await setup(t);
  const token = 'local-test-'.repeat(4);
  const http = await listen(runtime, { port: 0, token });
  const temp = await mkdtemp(resolve(tmpdir(), 'legba-source-'));
  t.after(async () => {
    await http.close();
    await rm(temp, { recursive: true, force: true });
  });
  const file = resolve(temp, 'program.js');
  await writeFile(file, source);
  for (const args of [
    ['--allow-origin', url],
    ['--connect', new URL(http.url).port],
  ]) {
    const run = await command(cli, ['code', file, ...args], '', { LEGBA_LOCAL_TOKEN: token });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).value[0], 16);
  }
  const client = new Client({ name: 'legba-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', '--allow-origin', url, '--code'],
  });
  t.after(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({ name: 'run_browser_code', arguments: { source } });
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(result.content[0].text).calls, 11);
});
