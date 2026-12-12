import { z } from 'zod';
import { asJobError, capture, JobError, jobSchema, originPolicy, parse, webURL } from './job.mjs';
import { BrowserPool } from './browser.mjs';
import { codeReserve, program, programSchema } from './code.mjs';

export { errorResult, JobError } from './job.mjs';
export { recommendBrowserMode } from './strategy.mjs';
export { fleetClient } from './fleet-client.mjs';

const optionsSchema = z.strictObject({
  code: z.boolean().default(false),
  concurrency: z.number().int().min(1).max(32).default(4),
  maxQueue: z.number().int().min(0).max(1024).default(64),
  warm: z.number().int().min(0).max(32).default(1),
  origins: z.array(webURL).min(1).max(128).optional(),
}).refine(o => o.warm <= o.concurrency, 'warm must not exceed concurrency.');

export function createRuntime(options = {}) {
  const config = parse(optionsSchema, options);
  if (config.code && !config.origins) throw new JobError('CONFIG', 'Code mode requires trusted origins.');
  const policy = originPolicy(config.origins);
  const pool = new BrowserPool({ warm: config.warm, proxy: policy.proxy });
  const interpreters = config.code ? codeReserve() : null;
  const pending = new Set();
  const active = new Set();
  const counts = { accepted: 0, succeeded: 0, failed: 0, rejected: 0, cancelled: 0, timedOut: 0 };
  const shutdown = new AbortController();
  let closing;

  function stats() {
    return {
      ...counts, running: active.size, queued: pending.size, ready: pool.ready,
      launches: pool.launches, connected: pool.connected, closed: shutdown.signal.aborted,
      concurrency: config.concurrency, maxQueue: config.maxQueue,
    };
  }

  function settle(entry, error, value) {
    if (entry.done) return;
    entry.done = true;
    entry.signal.removeEventListener('abort', entry.cancel);
    if (error) {
      counts.failed++;
      if (error.code === 'CANCELLED') counts.cancelled++;
      if (error.code === 'TIMEOUT') counts.timedOut++;
      entry.reject(error);
    } else {
      counts.succeeded++;
      entry.resolve(value);
    }
  }

  async function execute(entry) {
    const dequeued = performance.now();
    let value, error, captured;
    try {
      const { page, context } = await pool.take();
      entry.context = context;
      entry.signal.throwIfAborted();
      const acquired = performance.now();
      value = entry.code ? await program(page, policy.check, entry.job, entry.signal, interpreters)
        : await capture(page, entry.job, policy.check);
      captured = performance.now();
      Object.assign(value.timing, { queueMs: dequeued - entry.start, acquireMs: acquired - dequeued });
    } catch (cause) {
      error = asJobError(cause);
    } finally {
      try {
        if (entry.context) await dispose(entry);
      } catch (cause) {
        error ??= asJobError(cause);
      }
      if (!error && value) {
        const now = performance.now();
        value.timing.closeMs = now - captured;
        value.timing.totalMs = now - entry.start;
        if (value.timing.totalMs > entry.job.timeoutMs) error = asJobError({ name: 'TimeoutError' });
      }
      active.delete(entry);
      settle(entry, error, value);
      drain();
    }
  }

  function dispose(entry) {
    entry.disposing ??= entry.context.close();
    return entry.disposing;
  }

  function drain() {
    if (shutdown.signal.aborted) return;
    while (pending.size && active.size < config.concurrency) {
      const entry = pending.values().next().value;
      pending.delete(entry);
      active.add(entry);
      entry.work = execute(entry);
    }
  }

  async function submit(code, input, { signal } = {}) {
    const start = performance.now();
    let job;
    try {
      if (code && !config.code) throw new JobError('DISABLED', 'Code mode is disabled.', 403);
      job = parse(code ? programSchema : jobSchema, input);
      if (!code) policy.check(job.url);
      if (shutdown.signal.aborted) throw new JobError('CLOSED', 'Runtime is closing.', 503);
      if (signal?.aborted) throw new JobError('CANCELLED', 'Job cancelled.', 499);
      if (active.size >= config.concurrency && pending.size >= config.maxQueue) {
        throw new JobError('QUEUE_FULL', 'Job queue is full.', 429);
      }
    } catch (error) {
      counts.rejected++;
      throw error;
    }

    const deadline = AbortSignal.timeout(job.timeoutMs);
    const combined = AbortSignal.any([deadline, shutdown.signal, ...(signal ? [signal] : [])]);
    const entry = { ...Promise.withResolvers(), start, job, code, signal: combined };
    entry.cancel = () => {
      pending.delete(entry);
      settle(entry, deadline.aborted ? asJobError(deadline.reason) :
        new JobError('CANCELLED', 'Job cancelled.', 499));
      // Keep the worker occupied until cleanup finishes, even after the
      // caller's deadline. A burst of cancellations cannot create extra slots.
      if (entry.context) void dispose(entry).catch(() => {});
    };
    combined.addEventListener('abort', entry.cancel, { once: true });
    counts.accepted++;
    pending.add(entry);
    drain();
    return entry.promise;
  }

  async function stop() {
    shutdown.abort();
    await Promise.allSettled([...active].map(entry => entry.work));
    await Promise.all([pool.close(), interpreters?.close()]);
  }

  return {
    async start() { await Promise.all([pool.start(), interpreters?.start()]); },
    run: submit.bind(null, false), code: submit.bind(null, true),
    codeEnabled: config.code, stats, close: () => (closing ??= stop()),
  };
}
