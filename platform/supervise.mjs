import { fork } from 'node:child_process';
import { once } from 'node:events';
import { JobError } from '../skills/legba/scripts/runtime/errors.mjs';

// Pass settings once via IPC. Keep other tenants' and operators' credentials
// out of the worker and its browser descendants.
export async function supervise(options) {
  if (options.code && Number(process.versions.node.split('.')[0]) < 24) {
    throw new JobError('NODE_VERSION', 'Code mode requires Node 24 or newer.');
  }
  const ready = Promise.withResolvers();
  let child,
    timer,
    port = options.port,
    stopped = false,
    tries = 0,
    starts = 0;
  const env = {};
  for (const key of [
    'PATH',
    'HOME',
    'TMPDIR',
    'TEMP',
    'TMP',
    'XDG_CACHE_HOME',
    'PLAYWRIGHT_BROWSERS_PATH',
    'SystemRoot',
    'USERPROFILE',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  function spawn() {
    const proc = fork(new URL('./process.mjs', import.meta.url), [], {
      env,
      execArgv: ['--max-old-space-size=256'],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    child = proc;
    const started = Date.now();
    const timeout = setTimeout(() => proc.kill('SIGKILL'), 40_000);
    proc.once('message', ({ url }) => {
      clearTimeout(timeout);
      port = Number(new URL(url).port);
      starts++;
      ready.resolve(url);
    });
    function lost() {
      clearTimeout(timeout);
      if (proc !== child) return;
      child = undefined;
      if (stopped) return;
      if (!starts) return ready.reject(new JobError('WORKER_START', 'Worker failed to start.'));
      if (Date.now() - started > 60_000) tries = 0;
      timer = setTimeout(spawn, Math.min(10_000, 300 * 2 ** Math.min(tries++, 6)));
    }
    proc.once('error', lost);
    proc.once('exit', lost);
    proc.send({ ...options, port });
  }
  spawn();
  return {
    url: await ready.promise,
    get pid() {
      return child?.pid;
    },
    get starts() {
      return starts;
    },
    async close() {
      stopped = true;
      clearTimeout(timer);
      if (!child) return;
      const proc = child;
      const exited = once(proc, 'exit');
      proc.kill('SIGTERM');
      const grace = setTimeout(() => proc.kill('SIGKILL'), 5000);
      await exited.finally(() => clearTimeout(grace));
    },
  };
}
