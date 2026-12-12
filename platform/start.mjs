import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { z } from 'zod';
import { createFleet, label } from './fleet.mjs';
import { serveFleet } from './server.mjs';
import { exampleSite } from './example-site.mjs';
import { supervise } from './supervise.mjs';
import { createVMWorker } from './hypeman.mjs';
import { openWorkflows } from './workflows.mjs';
import { originPolicy, parse, JobError } from '../skills/legba/scripts/runtime/job.mjs';
import { authorization } from '../skills/legba/scripts/runtime/http.mjs';

const token = () => randomBytes(32).toString('hex');
const secret = (name) => {
  const value = process.env[name];
  authorization(value);
  return value;
};
const port = z.number().int().min(1).max(65535);
const tokenEnv = z.string().regex(/^[A-Z][A-Z0-9_]+$/);
const local = z.strictObject({
  name: label,
  tenant: label,
  region: label,
  origins: z.array(z.string()).min(1),
  code: z.boolean().default(false),
  maxJobs: z.number().int().min(1).max(100000).optional(),
  port: port.optional(),
  tokenEnv: tokenEnv.optional(),
});
const config = z.strictObject({
  port: port.default(7331),
  maxQueue: z.number().int().min(0).max(1024).optional(),
  perTenant: z.number().int().min(1).max(128).optional(),
  workflows: z
    .strictObject({
      path: z.string().min(1),
      keyEnv: tokenEnv,
      ttlMs: z.number().int().min(1000).max(86400000).default(3600000),
      maxPaused: z.number().int().min(1).max(128).default(8),
    })
    .optional(),
  identities: z
    .array(z.strictObject({ tenant: label, role: z.enum(['agent', 'operator']), tokenEnv }))
    .min(1),
  workers: z
    .array(
      z.union([
        local,
        local.omit({ port: true, tokenEnv: true }).extend({
          hypeman: z.strictObject({
            api: z.string().url().default('http://127.0.0.1:4973'),
            tokenEnv,
            subnet: z.string(),
            image: z.string().min(1),
            demo: z.boolean().default(false),
          }),
        }),
        z.strictObject({
          name: label,
          tenant: label,
          region: label,
          url: z.string().url(),
          tokenEnv,
        }),
      ]),
    )
    .min(1)
    .max(128),
});

async function main() {
  const args = process.argv.slice(2);
  const demo = args[0] === '--demo';
  const standalone = args[0] === '--worker';
  if (args.length !== (standalone ? 2 : 1))
    throw new JobError('USAGE', 'Use --demo, a fleet JSON file, or --worker worker.json.');
  const handles = [];
  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGHUP', 'SIGTERM']) process.once(name, () => stop.abort());
  try {
    const input = demo ? undefined : JSON.parse(await readFile(args.at(-1), 'utf8'));
    if (standalone) {
      const settings = parse(local, input);
      if (!settings.tokenEnv || !settings.port)
        throw new JobError('CONFIG', 'Standalone workers require tokenEnv and port.');
      const worker = await supervise({ ...settings, token: secret(settings.tokenEnv) });
      handles.push(worker);
      console.log('Worker listening on ' + worker.url);
    } else {
      let settings;
      if (demo) {
        const example = await exampleSite();
        handles.push(example);
        settings = {
          port: 7331,
          ...(process.env.LEGBA_WORKFLOW_KEY
            ? { workflows: { keyEnv: 'LEGBA_WORKFLOW_KEY', path: '.legba/workflows.sqlite' } }
            : {}),
          workers: ['local-a', 'local-b'].map((name) => ({
            name,
            tenant: 'workshop',
            region: 'local',
            origins: [example.origin],
            code: true,
          })),
        };
      } else settings = parse(config, input);
      const identities = demo
        ? [{ tenant: 'workshop', role: 'operator', token: secret('LEGBA_LOCAL_TOKEN') }]
        : settings.identities.map((i) => ({ ...i, token: secret(i.tokenEnv) }));
      const workers = [];
      const credentials = [
        ...identities.map((i) => i.token),
        ...settings.workers.filter((w) => w.tokenEnv).map((w) => secret(w.tokenEnv)),
        ...(settings.workflows ? [secret(settings.workflows.keyEnv)] : []),
        ...new Set(settings.workers.filter((w) => w.hypeman).map((w) => secret(w.hypeman.tokenEnv))),
      ];
      if (new Set(credentials).size !== credentials.length)
        throw new JobError('CONFIG', 'Use independent user, worker, workflow and Hypeman credentials.');
      let workflows;
      if (settings.workflows) {
        const key = secret(settings.workflows.keyEnv);
        workflows = openWorkflows({ ...settings.workflows, key });
        handles.push(workflows);
      }
      for (const record of settings.workers) {
        if (record.hypeman) {
          const { hypeman, ...descriptor } = record;
          const apiToken = secret(hypeman.tokenEnv);
          const vm = await createVMWorker({ ...descriptor, ...hypeman, apiToken });
          handles.push(vm);
          workers.push({ ...descriptor, vm });
          continue;
        }
        const worker = { ...record, token: record.tokenEnv ? secret(record.tokenEnv) : token() };
        if (!record.url) {
          originPolicy(record.origins);
          const localWorker = await supervise(worker);
          handles.push(localWorker);
          worker.url = localWorker.url;
        }
        workers.push(worker);
      }
      const fleet = createFleet({
        workers,
        workflows,
        maxQueue: settings.maxQueue,
        perTenant: settings.perTenant,
      });
      handles.push(fleet);
      await fleet.start();
      const server = await serveFleet(fleet, { identities, port: settings.port, demo });
      handles.push(server);
      console.log('Legba console listening on ' + server.url);
    }
    if (!stop.signal.aborted) await once(stop.signal, 'abort');
  } finally {
    for (const handle of handles.reverse()) await handle.close();
  }
}

main().catch((err) => {
  console.error(
    err instanceof JobError
      ? err.message
      : 'Could not start fleet. Check configuration, ports and dashboard build.',
  );
  process.exitCode = 1;
});
