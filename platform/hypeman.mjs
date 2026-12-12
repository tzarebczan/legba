import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { JobError, originPolicy } from '../skills/legba/scripts/runtime/job.mjs';
import { authorization } from '../skills/legba/scripts/runtime/http.mjs';

const key = () => randomBytes(32).toString('hex');
const name = () => 'legba-' + randomUUID();
const unavailable = () => new JobError('VM_UNAVAILABLE', 'Hypeman could not prepare the browser VM.', 503);
const lost = () =>
  new JobError('WORKER_LOST', 'Browser VM unavailable. Check the outcome before repeating.', 503);
const idPath = (id) => {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(id)) throw unavailable();
  return '/instances/' + id;
};

// Run on the Hypeman host. The controller is the only process with an API credential.
// Traffic to port 7340 stays on the operator's private VM bridge.
export function hypemanClient({
  api,
  apiToken,
  subnet,
  image,
  tenant,
  region,
  origins,
  code,
  demo = false,
  hypervisor = 'firecracker',
}) {
  const address = new URL(api);
  if (address.origin !== api || address.protocol !== 'http:' || address.hostname !== '127.0.0.1') {
    throw new JobError('CONFIG', 'Use the Hypeman API on loopback.');
  }
  if (!isIPv4(subnet + '.1') || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(subnet + '.')) {
    throw new JobError('CONFIG', 'Specify the three octets of a private /24 bridge.');
  }
  authorization(apiToken);
  originPolicy(origins);
  const guest = { tenant, region, origins, code, demo };
  const policy = createHash('sha256')
    .update(JSON.stringify({ guest, api, image, subnet, hypervisor }))
    .digest('hex');
  async function control(path, method = 'GET', input) {
    try {
      const res = await fetch(api + path, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
        headers: { authorization: authorization(apiToken), 'content-type': 'application/json' },
        body: input && JSON.stringify(input),
      });
      if (method === 'DELETE' && (res.ok || res.status === 404)) return;
      if (!res.ok) throw unavailable();
      return await res.json();
    } catch {
      throw unavailable();
    }
  }
  async function worker(vm, path, input, signal) {
    const ip = vm.network?.ip;
    if (!isIPv4(ip) || !ip.startsWith(subnet + '.') || [0, 1, 255].includes(Number(ip.split('.')[3])))
      throw unavailable();
    try {
      const res = await fetch('http://' + ip + ':7340/' + path, {
        method: input ? 'POST' : 'GET',
        body: input && JSON.stringify(input),
        redirect: 'error',
        headers: { authorization: authorization(vm.token), 'content-type': 'application/json' },
        signal: signal ?? AbortSignal.timeout(2000),
      });
      const result = await res.json();
      if (!res.ok) {
        if (result.error?.code) throw new JobError(result.error.code, result.error.message, res.status);
        throw lost();
      }
      return result;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error instanceof JobError ? error : lost();
    }
  }
  async function ready(vm, claimed, lease = null) {
    const end = performance.now() + 40_000;
    while (performance.now() < end) {
      const status = await worker(vm, 'ready').catch(() => null);
      if (status) {
        if (
          status.tenant !== tenant ||
          status.region !== region ||
          status.claimed !== claimed ||
          status.code !== code ||
          status.lease !== lease ||
          !status.connected ||
          (vm.instance && status.instance !== vm.instance)
        )
          throw unavailable();
        return status;
      }
      await sleep(35);
    }
    throw unavailable();
  }
  const remove = (vm) => control(idPath(vm.id) + '?graceful_shutdown=false', 'DELETE');
  const renew = (vm, ttl = '2h') => control(idPath(vm.id), 'PATCH', { ttl });
  async function launch(template) {
    const started = performance.now();
    const token = template?.token ?? key();
    const vmName = name();
    const result = template
      ? await control(idPath(template.id) + '/fork', 'POST', { name: vmName, target_state: 'Running' })
      : await control('/instances', 'POST', {
          name: vmName,
          image,
          hypervisor,
          size: '2GB',
          vcpus: 2,
          overlay_size: '1GB',
          skip_kernel_headers: true,
          ttl: '2h',
          network: { enabled: true },
          env: { LEGBA_WORKER_TOKEN: token, LEGBA_GUEST_CONFIG: JSON.stringify(guest) },
        });
    const vm = { id: result.id, network: result.network, token, policy };
    const apiMs = performance.now() - started;
    try {
      // Forked instances in v0.5.0 do not inherit the template expiration.
      if (template) await renew(vm);
      await ready(vm, false);
      vm.timing = { apiMs, browserReadyMs: performance.now() - started };
      return vm;
    } catch (error) {
      await remove(vm);
      throw error;
    }
  }
  async function claim(vm) {
    const token = key();
    const instance = randomUUID();
    const claimed = await worker(vm, 'claim', { token, instance });
    if (claimed.instance !== instance) throw unavailable();
    Object.assign(vm, { token, instance });
    return vm;
  }
  async function standby(vm) {
    const result = await control(idPath(vm.id) + '/standby', 'POST', {});
    if (result.state !== 'Standby') throw unavailable();
  }
  async function restore(ticket, lease) {
    if (ticket.policy !== policy) throw new JobError('POLICY_CHANGED', 'The VM profile changed.', 409);
    const started = performance.now();
    const result = await control(idPath(ticket.id) + '/restore', 'POST', {});
    const apiMs = performance.now() - started;
    const vm = { ...ticket, network: result.network };
    try {
      await ready(vm, true, lease);
    } catch (error) {
      await remove(vm).catch(() => {});
      throw error;
    }
    vm.timing = { apiMs, browserReadyMs: performance.now() - started };
    return vm;
  }
  return {
    launch,
    claim,
    ready,
    standby,
    restore,
    remove,
    renew,
    policy,
    runHealth: (vm) => worker(vm, 'health'),
    run: (vm, request, signal) => worker(vm, 'run', request, signal),
  };
}

// A slot is one available fork. A workflow pause parks its own VM, leaving
// both the clean template and the next spare independent of that browser.
export async function createVMWorker(settings) {
  const { tenant, region, code } = settings;
  const client = hypemanClient(settings);
  const template = await client.launch();
  let spare,
    preparing,
    active,
    closed = false,
    count = 0,
    lastFailure;
  const retiring = new Set();
  const retire = (vm) => {
    if (!vm) return;
    const task = client
      .remove(vm)
      .catch(() => orphaned.add(vm.id))
      .finally(() => retiring.delete(task));
    retiring.add(task);
    return task;
  };
  const orphaned = new Set();
  async function replenish() {
    if (closed || spare || preparing || (lastFailure && Date.now() - lastFailure < 1000)) return preparing;
    preparing = (async () => {
      let vm;
      try {
        await client.renew(template);
        vm = await client.launch(template);
        await client.claim(vm);
        if (closed) await retire(vm);
        else spare = vm;
        lastFailure = undefined;
      } catch {
        lastFailure = Date.now();
        await retire(vm);
      } finally {
        preparing = undefined;
      }
    })();
    return preparing;
  }
  try {
    await client.standby(template);
    await replenish();
    if (!spare) throw unavailable();
  } catch (error) {
    await retire(template);
    throw error;
  }
  const maintenance = setInterval(async () => {
    for (const id of orphaned)
      await client.remove({ id }).then(
        () => orphaned.delete(id),
        () => {},
      );
    await client.renew(template).catch(() => {});
    if (spare) await client.renew(spare).catch(() => {});
  }, 600_000).unref();
  async function rpc(request, signal) {
    if (closed) throw unavailable();
    if (!request) {
      if (!spare) void replenish();
      const vm = active ?? spare;
      const wasActive = Boolean(active);
      if (!vm) return { tenant, region, code, busy: true, ready: 0, jobs: count };
      let status;
      try {
        status = await client.runHealth(vm);
        if (
          !status.connected ||
          status.instance !== vm.instance ||
          status.tenant !== tenant ||
          status.region !== region
        )
          throw unavailable();
      } catch (error) {
        if (spare === vm) {
          spare = undefined;
          void retire(vm);
          void replenish();
        }
        if (active === vm && !busy && wasActive) {
          active = undefined;
          void retire(vm);
        }
        throw error;
      }
      if (active === vm && !status.lease && !busy && wasActive) {
        active = undefined;
        void retire(vm);
      }
      return {
        ...status,
        busy: status.busy || (!active && !spare),
        ready: spare ? 1 : 0,
        jobs: count,
        cycles: count,
      };
    }
    const { op, id, ticket } = request;
    const workflow = op === 'workflow' || op === 'continue';
    let vm,
      keep = false;
    busy = true;
    try {
      if (ticket) {
        if (active) throw unavailable();
        vm = await client.restore(ticket, id);
      } else if (['workflow', 'render', 'code', 'open'].includes(op)) {
        if (active || !spare) throw unavailable();
        vm = spare;
        spare = undefined;
        void replenish();
      } else {
        if (!active) throw new JobError('GONE', 'Browser ended.', 410);
        vm = active;
        keep = op !== 'close';
      }
      signal.throwIfAborted();
      const result = await client.run(vm, { op, id, input: request.input, hold: workflow }, signal);
      if (op === 'open') {
        active = vm;
        keep = true;
      }
      if (workflow && result.snapshot) {
        const ttl = Math.max(1000, request.expires - Date.now());
        await client.renew(vm, ttl + 'ms');
        await client.standby(vm);
        result.ticket = { id: vm.id, instance: vm.instance, token: vm.token, policy: vm.policy };
        keep = true;
      }
      return result;
    } catch (err) {
      if (signal.aborted || err.code === 'WORKER_LOST' || err.code === 'GONE') keep = false;
      throw err;
    } finally {
      busy = false;
      if (vm && !keep) {
        if (active === vm) active = undefined;
        count++;
        void retire(vm);
      }
    }
  }
  let busy = false;
  return {
    rpc,
    profile: client.policy,
    remove: client.remove,
    available: () => Boolean(spare && !active),
    pending: () => preparing ?? Promise.resolve(),
    async close() {
      closed = true;
      clearInterval(maintenance);
      await preparing;
      await Promise.all([...retiring, ...[active, spare, template].map(retire)]);
      for (const id of orphaned) await client.remove({ id }).catch(() => {});
    },
  };
}
