#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { errorResult, JobError } from './runtime/errors.mjs';

const usage = `legba render URL [--format text|html|links] [--wait-for CSS] [--timeout MS]
                 [--screenshot FILE.png] [--out FILE] [--json] [--connect PORT]
legba code FILE   Run a Psychoscript program. Requires Node 24 and --allow-origin or --connect.
legba batch       Read one JSON job per line from stdin. Results include line numbers.
legba serve       HTTP on 127.0.0.1. Set LEGBA_LOCAL_TOKEN and pass --allow-origin.
legba mcp         MCP over stdio. Pass --allow-origin or --connect FLEET_PORT.
legba doctor      Launch and close sandboxed Chromium to verify the installation.

Options
  --allow-origin ORIGIN   Repeat once per trusted site or asset origin.
  --concurrency N         Maximum running jobs (default 4, maximum 32).
  --warm N                Clean pages to keep ready (default 1 on services).
  --max-queue N           Pending jobs beyond concurrency (default 64).
  --connect PORT          Use an existing local server and LEGBA_LOCAL_TOKEN.
  --isolation vm|process  Pin connected MCP calls to a worker type.
  --region NAME           Pin connected MCP calls to a fleet region.
  --code                  Enable program execution on serve or mcp (Node 24+).
  --port N                HTTP port (default 7331, 0 picks an available port).

These commands run directly on your machine. They never use a Legba account.`;

const invalid = message => new JobError('USAGE', message);

function parseCLI() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['-h', '--help', 'help'].includes(command) || args.includes('--help')) return {};
  if (!['render', 'code', 'batch', 'serve', 'mcp', 'doctor'].includes(command)) throw invalid('Unknown command. Try legba help.');
  const string = { type: 'string' };
  const options = { 'allow-origin': { ...string, multiple: true } };
  if (command === 'render') Object.assign(options, {
    connect: string, format: string, 'wait-for': string, timeout: string, screenshot: string, out: string, json: { type: 'boolean' },
  });
  if (command === 'code') Object.assign(options, { connect: string, timeout: string });
  if (command === 'mcp') Object.assign(options, { connect: string, isolation: string, region: string });
  if (['serve', 'mcp'].includes(command)) options.code = { type: 'boolean' };
  if (command === 'serve') options.port = string;
  if (['serve', 'mcp', 'batch'].includes(command)) Object.assign(options, {
    concurrency: string, warm: string, 'max-queue': string,
  });
  let parsed;
  try { parsed = parseArgs({ args, allowPositionals: true, options }); }
  catch { throw invalid('Unknown option or missing value. Try legba help.'); }
  const { values, positionals } = parsed;
  const service = ['mcp', 'serve'].includes(command);
  if (positionals.length !== Number(['render', 'code'].includes(command))) throw invalid('Expected a URL for render, a file for code, or no positional arguments.');
  if ((service || command === 'code') && values.connect === undefined && !values['allow-origin'])
    throw invalid('Provide --allow-origin for each trusted origin.');
  if (values.connect !== undefined && command === 'mcp' &&
      Object.keys(values).some(key => !['connect', 'isolation', 'region'].includes(key)))
    throw invalid('Configure execution and origins on the fleet.');
  if (values.connect === undefined && (values.isolation !== undefined || values.region !== undefined))
    throw invalid('Placement requires a connected fleet.');
  if (values.isolation !== undefined && !['vm', 'process'].includes(values.isolation))
    throw invalid('Use --isolation vm or process.');
  if (values.region !== undefined && !/^[a-zA-Z0-9_-]{1,48}$/.test(values.region))
    throw invalid('Invalid region.');
  if (values.connect !== undefined && values['allow-origin']) throw invalid('Configure origins on the server.');
  const port = Number(values.connect ?? values.port ?? 7331);
  if (!Number.isInteger(port) || port < Number(values.connect !== undefined) || port > 65535) throw invalid('Invalid port.');
  if (values.screenshot && values.screenshot === values.out) throw invalid('Use different output paths.');
  return {
    command, values, port, url: positionals[0],
    config: {
      code: command === 'code' || Boolean(values.code), origins: values['allow-origin'], warm: Number(values.warm ?? (service ? 1 : 0)),
      concurrency: Number(values.concurrency ?? 4), maxQueue: Number(values['max-queue'] ?? 64),
    },
  };
}

async function render(runtime, { command, url, values }, signal) {
  if (command === 'code') {
    const source = await readFile(url, 'utf8').catch(() => { throw invalid('Cannot read the program file.'); });
    const result = await runtime.code({ source, timeoutMs: Number(values.timeout ?? 30_000) }, { signal });
    return process.stdout.write(JSON.stringify(result) + '\n');
  }
  const result = await runtime.run({
    url, format: values.format, waitFor: values['wait-for'], screenshot: Boolean(values.screenshot),
    timeoutMs: Number(values.timeout ?? 30_000),
  }, { signal });
  if (values.screenshot) {
    await writeFile(values.screenshot, Buffer.from(result.pngBase64, 'base64'), { mode: 0o600 });
    delete result.pngBase64;
  }
  const content = values.json ? result : result.content;
  const data = typeof content === 'string' ? content : JSON.stringify(content);
  if (values.out) await writeFile(values.out, data, { mode: 0o600 });
  else process.stdout.write(data + '\n');
}

async function main() {
  const args = parseCLI();
  if (!args.command) return process.stdout.write(usage + '\n');
  let runtime;
  const exit = new AbortController();
  const stop = () => {
    exit.abort();
    if (args.command === 'batch') process.stdin.destroy();
  };
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(name, stop);
  let service;
  try {
    if (args.values.connect !== undefined) {
      if (args.command === 'mcp') {
        const { fleetClient } = await import('./runtime/fleet-client.mjs');
        const { connect } = await import('./runtime/mcp.mjs');
        runtime = await fleetClient(args.port, process.env.LEGBA_LOCAL_TOKEN, args.values);
        process.stdin.once('end', stop);
        service = await connect(runtime);
        if (!exit.signal.aborted) await once(exit.signal, 'abort');
        return;
      }
      const { localClient } = await import('./runtime/http.mjs');
      return await render(localClient(args.port, process.env.LEGBA_LOCAL_TOKEN), args, exit.signal);
    }
    const { createRuntime } = await import('./runtime/index.mjs');
    runtime = createRuntime(args.config);
    if (['render', 'code'].includes(args.command)) return await render(runtime, args, exit.signal);
    if (args.command === 'batch') {
      const { batch } = await import('./runtime/batch.mjs');
      if (await batch(runtime, process.stdin, process.stdout, exit.signal)) process.exitCode = 1;
      return;
    }
    if (args.command === 'mcp') process.stdin.once('end', stop);
    await runtime.start();
    if (args.command === 'doctor') return process.stdout.write(JSON.stringify(runtime.stats()) + '\n');
    if (args.command === 'serve') {
      const { listen } = await import('./runtime/http.mjs');
      service = await listen(runtime, { port: args.port, token: process.env.LEGBA_LOCAL_TOKEN });
      process.stderr.write('Listening on ' + service.url + '\n');
    } else {
      const { connect } = await import('./runtime/mcp.mjs');
      service = await connect(runtime);
    }
    if (!exit.signal.aborted) await once(exit.signal, 'abort');
  } finally {
    await Promise.all([service?.close(), runtime?.close()]);
  }
}

main().catch(error => {
  const result = errorResult(error);
  process.stderr.write(JSON.stringify(result) + '\n');
  process.exitCode = result.code === 'BROWSER_UNAVAILABLE' ? 3 : 1;
});
