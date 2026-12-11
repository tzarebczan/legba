#!/usr/bin/env node
// Compatibility entry point. Keep route selection explicit: local execution
// must never silently replace a requested or managed network route.
import { parseArgs } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveKey } from './apikey.mjs';
import { chromiumEngine, launchOptions, preparePage, contextOptions } from './runtime/browser.mjs';
import { asJobError, capture, JobError, jobSchema, parse } from './runtime/job.mjs';

const usage = 'render.mjs URL [--local | --country US | --proxy URL] [--profile NAME] [--wait-for CSS] [--wait MS] [--timeout MS] [--out FILE] [--screenshot FILE]';
const string = { type: 'string' };
function options() {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true, options: {
        proxy: string, country: string, 'client-id': string, profile: string, wait: string,
        'wait-for': string, timeout: string, out: string, screenshot: string,
        local: { type: 'boolean' }, help: { type: 'boolean' },
      },
    });
  } catch { throw new JobError('USAGE', usage); }
  const { values: v, positionals } = args;
  if (v.help) return;
  const wait = Number(v.wait ?? 0);
  if (positionals.length !== 1 || !Number.isInteger(wait) || wait < 0 || wait > 120_000 ||
      (v.profile !== undefined && !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(v.profile)) ||
      (v.country !== undefined && !/^[a-zA-Z]{2}$/.test(v.country)) ||
      (v.local && (v.proxy !== undefined || v.country !== undefined || v['client-id'] !== undefined)) ||
      (v.proxy !== undefined && (!v.proxy || v.country || v['client-id']))) throw new JobError('USAGE', usage);
  const job = parse(jobSchema, {
    url: positionals[0], format: 'html', waitFor: v['wait-for'],
    timeoutMs: Number(v.timeout ?? 90_000), screenshot: Boolean(v.screenshot),
    waitUntil: v.wait !== undefined ? 'domcontentloaded' : 'load',
  });
  return { v, wait, job };
}

function suppliedProxy(value) {
  const url = URL.parse(value);
  if (!url || !['http:', 'https:', 'socks5:'].includes(url.protocol)) {
    throw new JobError('USAGE', 'Expected an HTTP, HTTPS or SOCKS5 proxy URL.');
  }
  return {
    server: url.protocol + '//' + url.host,
    username: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
  };
}

async function provision(v, signal) {
  const key = await resolveKey();
  const base = process.env.LEGBA_BASE || process.env.LEGBA_API_BASE || 'https://skill.legba.xyz';
  const request = async (path, method, timeout) => {
    const response = await fetch(base + path, {
      method, signal: timeout, redirect: 'error', headers: { 'X-API-Key': key },
    });
    if (!response.ok) throw new JobError('ROUTE_FAILED', 'Route service returned HTTP ' + response.status + '.');
    return response;
  };
  const params = new URLSearchParams({ country: v.country ?? 'US', client_id: v['client-id'] ?? 'default' });
  const response = await request('/proxy?' + params, 'GET', signal);
  const body = await response.json();
  if (!body?.proxy_id) throw new JobError('ROUTE_FAILED', 'Route service omitted the release identifier.');
  return {
    proxy() {
      const p = body.rules.singleProxy;
      const { server } = suppliedProxy(p.scheme + '://' + p.host + ':' + (p.port || (p.scheme === 'https' ? 443 : 80)));
      return { server, username: body.auth.username, password: body.auth.password };
    },
    async release() {
      const result = await request('/proxy/' + encodeURIComponent(body.proxy_id) + '/release', 'POST', AbortSignal.timeout(10_000));
      await result.body?.cancel();
    },
  };
}

async function main() {
  const args = options();
  if (!args) return process.stdout.write(usage + '\n');
  const { v, wait, job } = args;
  const chromium = chromiumEngine();
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.once(name, () => stop.abort());
  const signal = AbortSignal.any([AbortSignal.timeout(job.timeoutMs), stop.signal]);
  let browser, context, managed;
  try {
    if (!v.local && !v.proxy) managed = await provision(v, signal);
    const proxy = v.proxy ? suppliedProxy(v.proxy) : managed?.proxy();
    const opts = launchOptions(proxy);
    signal.throwIfAborted();
    try {
      if (v.profile) {
        const directory = join(homedir(), '.cache', 'chromium-profiles', v.profile);
        await mkdir(directory, { mode: 0o700, recursive: true });
        context = await chromium.launchPersistentContext(directory, { ...opts, ...contextOptions });
      } else {
        browser = await chromium.launch(opts);
        context = await browser.newContext(contextOptions);
      }
    } catch {
      throw new JobError('BROWSER_UNAVAILABLE', 'Could not start sandboxed Chromium. Check the installation and profile.');
    }
    signal.addEventListener('abort', () => { void context.close().catch(() => {}); }, { once: true });
    signal.throwIfAborted();
    const { page } = await preparePage(context);
    const result = await capture(page, job, () => {}, wait);
    if (v.screenshot) await writeFile(v.screenshot, Buffer.from(result.pngBase64, 'base64'), { mode: 0o600 });
    if (v.out) await writeFile(v.out, result.content, { mode: 0o600 });
    else process.stdout.write(result.content);
    process.stderr.write('# captured ' + Buffer.byteLength(result.content) + ' bytes\n');
  } catch (error) {
    throw asJobError(signal.aborted ? signal.reason : error);
  } finally {
    try {
      try { await context?.close(); } finally { await browser?.close(); }
    } finally {
      await managed?.release();
    }
  }
}

main().catch(error => {
  const failure = asJobError(error);
  process.stderr.write(failure.code + ': ' + failure.message + '\n');
  process.exitCode = failure.code === 'BROWSER_UNAVAILABLE' ? 3 : 1;
});
