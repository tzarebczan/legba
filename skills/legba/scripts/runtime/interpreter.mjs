import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';
import { CodeMode, Tool } from '@opencode/codemode';
import { Effect, Schema } from 'effect';

// A single page requires ordered side effects. Never start a second action
// until the host acknowledges the first one, even inside Promise.all.
let serial = Promise.resolve();
function tool(name, description, fields, output, args) {
  return Tool.make({
    description,
    input: Schema.Struct(fields),
    output,
    execute: (value) =>
      Effect.promise((signal) => {
        const result = serial.then(() => {
          signal.throwIfAborted();
          return new Promise((resolve) => {
            parentPort.once('message', resolve);
            parentPort.postMessage({ type: 'call', name, args: args(value) });
          });
        });
        serial = result.catch(() => {});
        return result;
      }),
  });
}
const selector = { selector: Schema.String };
const target = (input) => [input.selector];
const browser = {
  open: tool(
    'open',
    'Load an allowed URL and return HTTP status.',
    { url: Schema.String },
    Schema.Number,
    (x) => [x.url],
  ),
  text: tool(
    'text',
    'Read visible text, defaulting to body.',
    { selector: Schema.optionalKey(Schema.String) },
    Schema.String,
    (input) => (input.selector === undefined ? [] : target(input)),
  ),
  all: tool('all', 'Read all matching texts in DOM order.', selector, Schema.Array(Schema.String), target),
  wait: tool('wait', 'Wait until a single match is visible.', selector, Schema.Null, target),
  click: tool('click', 'Click a unique element. May change site state.', selector, Schema.Null, target),
  fill: tool('fill', 'Replace a field value.', { ...selector, value: Schema.String }, Schema.Null, (x) => [
    x.selector,
    x.value,
  ]),
  press: tool(
    'press',
    'Press a key on a unique element.',
    { ...selector, key: Schema.Literals(['Enter', 'Escape', 'Tab', 'Space']) },
    Schema.Null,
    (x) => [x.selector, x.key],
  ),
};
// Pay the interpreter's first-run initialization cost while the worker is
// idle. This throwaway program has no browser binding or caller data.
if (workerData.prewarm) {
  await Effect.runPromise(CodeMode.make().execute('return [1, 2].map(n => n + 1);'));
}
parentPort.postMessage({ type: 'ready' });
const [job] = await once(parentPort, 'message');
const maxOutputBytes = 256 * 1024;
const runner = CodeMode.make({
  tools: { browser },
  limits: { maxToolCalls: 64, timeoutMs: job.timeoutMs, maxOutputBytes },
});
function exceedsDepth(value, remaining = 16) {
  if (value === null || typeof value !== 'object') return false;
  return remaining === 0 || Object.values(value).some((child) => exceedsDepth(child, remaining - 1));
}
const result = await Effect.runPromise(runner.execute(job.source));
if (
  result.truncated ||
  result.error?.kind === 'Truncated' ||
  Buffer.byteLength(JSON.stringify([result.value, result.logs])) > maxOutputBytes
)
  parentPort.postMessage({ type: 'limit' });
else if (result.ok && exceedsDepth(result.value)) parentPort.postMessage({ type: 'depth' });
else if (result.ok) parentPort.postMessage({ type: 'result', value: result.value, logs: result.logs });
else
  parentPort.postMessage({
    type: 'failure',
    kind: result.error.kind,
    line: result.error.location?.line,
    column: result.error.location?.column,
  });
