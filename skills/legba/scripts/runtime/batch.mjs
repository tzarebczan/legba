import { once } from 'node:events';
import { errorResult, JobError } from './job.mjs';

// Drop oversized lines while reading instead of buffering them to the newline.
async function* lines(source) {
  const limit = 64 * 1024;
  let parts = [], size = 0;
  for await (const chunk of source) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      size += end - start;
      if (size <= limit) parts.push(chunk.subarray(start, end));
      if (newline === -1) break;
      yield size > limit ? null : Buffer.concat(parts).toString();
      parts = [];
      size = 0;
      start = end + 1;
    }
  }
  if (size) yield size > limit ? null : Buffer.concat(parts).toString();
}

export async function batch(runtime, source, output, signal) {
  const pending = new Set();
  const { concurrency } = runtime.stats();
  let line = 0, failures = 0;
  async function submit(raw, index) {
    let result;
    try {
      if (raw === null) throw new JobError('BODY_LIMIT', 'Line exceeds 64 KiB.', 413);
      let job;
      try { job = JSON.parse(raw); }
      catch { throw new JobError('INVALID_JSON', 'Invalid JSON.'); }
      result = { line: index, result: await runtime.run(job, { signal }) };
    } catch (error) {
      failures++;
      result = { line: index, error: errorResult(error) };
    }
    if (!output.write(JSON.stringify(result) + '\n')) await once(output, 'drain');
  }

  for await (const raw of lines(source)) {
    line++;
    if (signal.aborted) break;
    if (raw?.trim() === '') continue;
    const task = submit(raw, line);
    pending.add(task);
    task.then(() => pending.delete(task), () => {});
    if (pending.size >= concurrency) await Promise.race(pending);
  }
  await Promise.all(pending);
  return failures;
}
