import { startWorker } from './worker.mjs';

let service;
async function stop() {
  await service?.close();
  process.exit(0);
}
process.once('message', async (options) => {
  try {
    service = await startWorker(options);
    process.send({ url: service.url });
  } catch {
    process.stderr.write('Browser worker failed to start. Verify installation, port and origin policy.\n');
    process.exit(1);
  }
});
for (const name of ['disconnect', 'SIGTERM', 'SIGINT']) process.once(name, stop);
