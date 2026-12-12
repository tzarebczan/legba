import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { z } from 'zod';
import { BrowserPool } from '../skills/legba/scripts/runtime/browser.mjs';
import {
  capture,
  asJobError,
  errorResult,
  JobError,
  jobSchema,
  originPolicy,
  parse,
  webURL,
} from '../skills/legba/scripts/runtime/job.mjs';
import {
  codeReserve,
  program,
  programSchema,
  continuationSchema,
} from '../skills/legba/scripts/runtime/code.mjs';
import { readJob, authorization } from '../skills/legba/scripts/runtime/http.mjs';

const manual = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('click'),
    x: z.number().int().min(0).max(1365),
    y: z.number().int().min(0).max(767),
  }),
  z.strictObject({ action: z.literal('type'), text: z.string().min(1).max(1024) }),
  z.strictObject({ action: z.literal('key'), key: z.enum(['Tab', 'Enter', 'Escape', 'Backspace', 'Space']) }),
  z.strictObject({ action: z.literal('scroll'), delta: z.number().int().min(-900).max(900) }),
]);
const open = z.strictObject({
  url: webURL,
  ttlMs: z.number().int().min(1000).max(1_800_000).default(600_000),
});
const empty = z.strictObject({});

// A single trust domain and one active job OR a leased page. The worker
// enforces the lease even if a coordinator disappears.
export async function startWorker({
  origins,
  tenant,
  region,
  token,
  port = 0,
  code = false,
  maxJobs = 500,
  guest = false,
}) {
  if (!origins?.length || !region || !tenant || !Number.isInteger(maxJobs) || maxJobs < 1) {
    throw new JobError('CONFIG', 'Worker needs a tenant, region, trusted origins and a positive job limit.');
  }
  let expected = Buffer.from(authorization(token));
  let instance = randomUUID(),
    claimed = !guest;
  const policy = originPolicy(origins);
  const newPool = () => new BrowserPool({ warm: 1, proxy: policy.proxy });
  let pool = newPool();
  let lease,
    active,
    closed,
    jobs = 0,
    cycles = 0;
  const interpreters = code ? codeReserve() : null;
  try {
    await Promise.all([pool.start(), interpreters?.start()]);
  } catch (err) {
    await Promise.allSettled([pool.close(), interpreters?.close()]);
    throw err;
  }

  function describe() {
    return {
      tenant,
      region,
      code,
      instance,
      busy: Boolean(active),
      connected: pool.connected,
      jobs,
      cycles,
      ready: pool.ready,
      rss: process.memoryUsage().rss,
      lease: lease?.id ?? null,
    };
  }

  async function release(item) {
    if (item) {
      clearTimeout(item.timer);
      if (lease === item) lease = undefined;
      await item.context.close().catch(() => {});
    }
  }

  async function execute({ op, input, id, hold }, signal) {
    if (closed || active) throw new JobError('BUSY', 'Worker unavailable.', 429);
    const workflow = op === 'workflow' || op === 'continue';
    if (hold && (!guest || !workflow))
      throw new JobError('INVALID_INPUT', 'Page retention requires a workflow VM.');
    const existing =
      ['step', 'session-code', 'frame', 'manual', 'close'].includes(op) || (op === 'continue' && hold);
    if (existing && (!lease || lease.id !== id)) throw new JobError('GONE', 'Environment ended.', 410);
    if (!existing && lease) throw new JobError('BUSY', 'Worker holds an environment.', 429);
    const isCode = op === 'code' || op === 'session-code' || workflow;
    if (isCode && !code) throw new JobError('DISABLED', 'Worker has code mode disabled.', 403);
    const schema = isCode
      ? op === 'continue'
        ? continuationSchema
        : programSchema
      : { render: jobSchema, open, manual, step: jobSchema.shape.steps, frame: empty, close: empty }[op];
    if (!schema?.safeParse) throw new JobError('INVALID_INPUT', 'Invalid operation.');
    const job = parse(schema, input);
    if (job.url) policy.check(job.url);
    const timeout = AbortSignal.timeout(job.timeoutMs ?? (existing ? 12_000 : 30_000));
    const combined = AbortSignal.any(existing ? [signal, timeout, lease.expired.signal] : [signal, timeout]);
    const started = performance.now();
    let slot = existing ? lease : undefined;
    const abort = () => {
      if (slot) void release(slot);
    };
    combined.addEventListener('abort', abort, { once: true });
    active = { id, op };
    try {
      combined.throwIfAborted();
      if (op === 'close') {
        await release(slot);
        return { closed: true };
      }
      // The coordinator retires the whole VM after a single job or lease.
      slot ??= await pool.take(!guest);
      combined.throwIfAborted();
      const { page } = slot;
      const acquired = performance.now();
      if (op === 'render' || isCode) {
        const result = isCode
          ? await program(
              page,
              policy.check,
              workflow ? { ...job, workflow: true } : job,
              combined,
              interpreters,
              !guest || workflow || existing,
            )
          : await capture(page, job, policy.check);
        if (hold && result.snapshot) {
          slot.id = id;
          slot.expired ??= new AbortController();
          lease = slot;
        } else if (hold) lease = undefined;
        result.timing.acquireMs = acquired - started;
        result.timing.totalMs = performance.now() - started;
        return result;
      }
      if (op === 'open') {
        const response = await page.goto(job.url, { waitUntil: 'load' });
        policy.check(page.url());
        if (!response?.ok()) throw new JobError('HTTP_STATUS', 'Page failed to load.', 502);
        slot.id = id;
        slot.expired = new AbortController();
        slot.timer = setTimeout(() => {
          slot.expired.abort(new JobError('GONE', 'Environment ended.', 410));
          if (lease === slot) void release(slot);
        }, job.ttlMs);
        page.once('close', () => {
          if (lease === slot) void release(slot);
        });
        lease = slot;
        return { id, expiresAt: Date.now() + job.ttlMs };
      }
      policy.check(page.url());
      if (op === 'manual') {
        if (job.action === 'click') await page.mouse.click(job.x, job.y);
        if (job.action === 'type') await page.keyboard.insertText(job.text);
        if (job.action === 'key') await page.keyboard.press(job.key);
        if (job.action === 'scroll') await page.mouse.wheel(0, job.delta);
      }
      if (op === 'step') {
        for (const item of job) {
          const target = page.locator(item.selector);
          if (item.action === 'wait') await target.waitFor({ state: 'visible' });
          if (item.action === 'click') await target.click();
          if (item.action === 'fill') await target.fill(item.value);
          if (item.action === 'press') await target.press(item.key);
          policy.check(page.url());
        }
        const text = await page.locator('body').innerText();
        if (Buffer.byteLength(text) > 1024 * 1024)
          throw new JobError('RESULT_LIMIT', 'Text exceeds 1 MiB.', 413);
        return { text };
      }
      policy.check(page.url());
      const image = await page.screenshot({ type: 'jpeg', quality: 72, timeout: 5000 });
      return { jpeg: image.toString('base64'), width: 1366, height: 768 };
    } catch (err) {
      throw asJobError(combined.aborted ? combined.reason : err);
    } finally {
      combined.removeEventListener('abort', abort);
      if (slot && slot !== lease) await release(slot);
      if (op !== 'frame') jobs++;
      if (!lease && jobs >= maxJobs && !closed) {
        await pool.close();
        pool = newPool();
        cycles++;
        jobs = 0;
      }
      active = undefined;
    }
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const cancel = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) cancel.abort();
    });
    function send(status, body) {
      if (!res.destroyed)
        res
          .writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify(body));
    }
    try {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return send(401, {});
      if (guest && req.method === 'GET' && req.url === '/ready') {
        const ready =
          !active &&
          (lease
            ? await lease.page.title().then(
                () => true,
                () => false,
              )
            : await pool.verifyReady());
        return send(ready ? 200 : 503, { ...describe(), claimed });
      }
      if (!claimed && req.method === 'POST' && req.url === '/claim') {
        const body = parse(
          z.strictObject({ token: z.string().regex(/^[a-f0-9]{64}$/), instance: z.string().uuid() }),
          await readJob(req),
        );
        if (claimed) return send(409, {});
        expected = Buffer.from(authorization(body.token));
        claimed = true;
        instance = body.instance;
        return send(200, { instance });
      }
      if (!claimed) return send(403, {});
      if (req.method === 'GET' && req.url === '/health') return send(200, describe());
      if (req.method !== 'POST' || req.url !== '/run') return send(404, {});
      const body = await readJob(req, 1536 * 1024);
      const result = await execute(body, cancel.signal);
      send(200, result);
    } catch (err) {
      send(err.status ?? 500, { error: errorResult(err) });
    }
  });
  try {
    server.listen(port, guest ? '0.0.0.0' : '127.0.0.1');
    await once(server, 'listening');
  } catch (err) {
    await Promise.all([pool.close(), interpreters?.close()]);
    throw err;
  }
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async close() {
      closed = true;
      server.close();
      server.closeAllConnections();
      await release(lease);
      await Promise.all([pool.close(), interpreters?.close()]);
    },
  };
}
