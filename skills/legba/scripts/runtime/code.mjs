import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { asJobError, JobError, parse, webURL } from './job.mjs';

export const programSchema = z.strictObject({
  source: z.string().trim().min(1).max(32_768),
  timeoutMs: z.number().int().min(1).max(120_000).default(30_000),
});
// Only the coordinator can supply a saved program to a worker.
export const continuationSchema = z.strictObject({
  snapshot: z.string().min(1).max(1_398_104),
  value: z.string().max(4096).default(''),
  timeoutMs: programSchema.shape.timeoutMs,
  bytesRead: z
    .number()
    .int()
    .min(0)
    .max(2 * 1024 * 1024),
});
const css = z.string().trim().min(1).max(1024);
const signatures = {
  open: z.tuple([webURL]),
  text: z.union([z.tuple([]), z.tuple([css])]),
  all: z.tuple([css]),
  wait: z.tuple([css]),
  click: z.tuple([css]),
  fill: z.tuple([css, z.string().max(8192)]),
  press: z.tuple([css, z.enum(['Enter', 'Tab', 'Escape', 'Space'])]),
};

async function call(page, check, name, args) {
  if (!Object.hasOwn(signatures, name)) throw new JobError('INVALID_INPUT', 'Unknown browser operation.');
  const [target, value] = parse(signatures[name], args);
  if (name === 'open') {
    check(target);
    const response = await page.goto(target, { waitUntil: 'load', timeout: 0 });
    check(page.url());
    if (!response?.ok()) throw new JobError('HTTP_STATUS', 'Navigation returned a non-success status.', 502);
    return response.status();
  }
  check(page.url());
  const locator = page.locator(target ?? 'body');
  switch (name) {
    case 'text':
      return locator.innerText();
    case 'all':
      return locator.allInnerTexts();
    case 'wait':
      await locator.waitFor({ state: 'visible' });
      break;
    case 'click':
      await locator.click();
      break;
    case 'press':
      await locator.press(value);
      break;
    case 'fill':
      await locator.fill(value);
      break;
  }
  check(page.url());
  return null;
}

function createInterpreter(prewarm = false) {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    throw new JobError('NODE_VERSION', 'Code mode requires Node 24 or newer.');
  }
  const worker = new Worker(new URL('./interpreter.mjs', import.meta.url), {
    env: {},
    execArgv: [],
    workerData: { prewarm },
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 },
  });
  const ready = new Promise((resolve, reject) => {
    worker.once('message', () => resolve(worker));
    worker.once('error', () =>
      reject(new JobError('CODE_UNAVAILABLE', 'Install code mode dependencies on Node 24 or newer.', 503)),
    );
    worker.once('exit', () =>
      reject(new JobError('CODE_UNAVAILABLE', 'Interpreter exited during startup.', 503)),
    );
  });
  ready.catch(() => {});
  return { worker, ready };
}

// Preload the library once per clean interpreter. Never warm an interpreter
// by running customer code and never recycle a used VM into this reserve.
export function codeReserve() {
  let idle,
    closed = false,
    started = false;
  return {
    start() {
      started = true;
      idle ??= createInterpreter(true);
      return idle.ready;
    },
    take(refill = true) {
      const next = idle ?? createInterpreter();
      idle = undefined;
      if (started && !closed && refill) idle = createInterpreter(true);
      return next;
    },
    async close() {
      closed = true;
      await idle?.worker.terminate();
    },
  };
}

export async function program(page, check, job, signal, reserve, refill = true) {
  signal.throwIfAborted();
  const start = performance.now();
  const { worker, ready } = reserve?.take(refill) ?? createInterpreter();
  let calls = 0,
    bytes = job.bytesRead ?? 0,
    elapsed = 0;
  let active = false;
  const trace = [];
  const result = Promise.withResolvers();
  const stop = () => result.reject(asJobError(signal.reason));
  signal.addEventListener('abort', stop, { once: true });
  const failed = () =>
    result.reject(new JobError('CODE_FAILED', 'Interpreter stopped or exceeded its memory limit.', 422));
  worker.once('error', failed);
  worker.once('exit', failed);
  worker.on('message', async (message) => {
    try {
      if (message.type === 'ready') return;
      signal.throwIfAborted();
      if (active) {
        await page
          .context()
          .close()
          .catch(() => {});
        throw new JobError('UNFINISHED_CALL', 'Await every browser operation before returning.', 422);
      }
      if (message.type === 'result') return result.resolve(message);
      if (message.type === 'checkpoint' && job.workflow) return result.resolve(message);
      if (message.kind === 'ToolCallLimitExceeded')
        throw new JobError('CALL_LIMIT', 'Code mode permits 64 browser calls per program.', 422);
      if (message.kind === 'TimeoutExceeded') throw new JobError('TIMEOUT', 'Program timed out.', 504);
      if (message.type === 'depth')
        throw new JobError('RESULT_LIMIT', 'Return values may nest up to 16 levels.', 413);
      if (message.type === 'limit') throw new JobError('RESULT_LIMIT', 'Code output exceeds 256 KiB.', 413);
      if (message.type !== 'call') {
        const where = message.line ? ' at line ' + message.line + ', column ' + message.column : '';
        throw new JobError('CODE_FAILED', (message.kind ?? 'Execution failed') + where + '.', 422);
      }
      if (++calls > 64)
        throw new JobError('CALL_LIMIT', 'Code mode permits 64 browser calls per program.', 422);
      active = true;
      const before = performance.now();
      const value = await call(page, check, message.name, message.args);
      const ms = performance.now() - before;
      active = false;
      trace.push({ name: message.name, ms });
      elapsed += ms;
      bytes += Buffer.byteLength(JSON.stringify(value));
      if (bytes > 2 * 1024 * 1024) throw new JobError('RESULT_LIMIT', 'Browser reads exceed 2 MiB.', 413);
      worker.postMessage(value);
    } catch (error) {
      result.reject(asJobError(error));
    }
  });
  try {
    ready
      .then(() => {
        if (!signal.aborted) worker.postMessage(job);
      })
      .catch(result.reject);
    const { value, logs, snapshot, label } = await result.promise;
    return {
      ...(snapshot ? { snapshot, label } : {}),
      value,
      logs,
      trace,
      calls,
      bytesRead: bytes,
      timing: { browserMs: elapsed, programMs: performance.now() - start },
    };
  } finally {
    signal.removeEventListener('abort', stop);
    await worker.terminate();
  }
}
