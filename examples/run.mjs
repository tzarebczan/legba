import { createRuntime } from '@tzarebczan/legba';
import { readFile } from 'node:fs/promises';
import { exampleSite } from '../platform/example-site.mjs';

if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Use Node 24 or newer for code mode.');
  process.exit(1);
}
const site = await exampleSite(0);
const runtime = createRuntime({ origins: [site.origin], code: true, warm: 0 });
try {
  const source = (await readFile(new URL('orders.js', import.meta.url), 'utf8')).replace(
    'http://127.0.0.1:7332',
    site.origin,
  );
  const result = await runtime.code({ source });
  console.table(result.value.checks);
  console.log(
    'One program · ' + result.calls + ' browser calls · ' + Math.round(result.timing.totalMs) + ' ms',
  );
  if (result.value.checks.length !== 3 || !result.value.checks.every((x) => x.correct)) process.exitCode = 1;
} finally {
  await runtime.close();
  site.close();
}
