import { startWorker } from '../../platform/worker.mjs';
import { exampleSite } from '../../platform/example-site.mjs';

if (process.getuid() === 0) throw Error('The browser guest requires an unprivileged user.');
const token = process.env.LEGBA_WORKER_TOKEN;
delete process.env.LEGBA_WORKER_TOKEN;
const { origins, tenant, region, code, maxJobs, demo } = JSON.parse(process.env.LEGBA_GUEST_CONFIG);
delete process.env.LEGBA_GUEST_CONFIG;
if (demo) await exampleSite();
try {
  await startWorker({ guest: true, port: 7340, tenant, region, origins, code, maxJobs, token });
  console.log('Legba worker ready.');
} catch (error) {
  console.error('Legba worker failed to start.', error.code ?? error.name);
  process.exit(1);
}
