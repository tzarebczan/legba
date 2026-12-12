import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { JobError, jobSchema, parse } from '../skills/legba/scripts/runtime/job.mjs';
import { programSchema, continuationSchema } from '../skills/legba/scripts/runtime/code.mjs';
import { authorization } from '../skills/legba/scripts/runtime/http.mjs';

export const label = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const offline = () =>
  new JobError('WORKER_LOST', 'Worker unavailable. Delivery may have occurred. Check before repeating.', 503);
const gone = () => new JobError('GONE', 'Environment unavailable.', 410);
const scripted = (op) => ['code', 'session-code', 'workflow', 'continue'].includes(op);
const durable = (op) => op === 'workflow' || op === 'continue';

async function rpc(worker, message, signal) {
  const timed = scripted(message?.op) || message?.op === 'render';
  const deadline = AbortSignal.timeout(
    message ? (timed ? (message.input.timeoutMs ?? 30_000) : 30_000) + 3000 : 3000,
  );
  try {
    if (worker.vm)
      return await worker.vm.rpc(message, signal ? AbortSignal.any([signal, deadline]) : deadline);
    const response = await fetch(worker.url + (message ? '/run' : '/health'), {
      method: message ? 'POST' : 'GET',
      body: message && JSON.stringify(message),
      headers: { authorization: authorization(worker.token), 'content-type': 'application/json' },
      redirect: 'error',
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    const result = await response.json();
    if (!response.ok) {
      if (!result.error?.code) throw offline();
      throw new JobError(result.error.code, result.error.message, response.status);
    }
    return result;
  } catch (err) {
    if (signal?.aborted) throw new JobError('CANCELLED', 'Request cancelled.', 499);
    if (err instanceof JobError) throw err;
    throw offline();
  }
}

export function createFleet({
  workers,
  workflows,
  maxQueue = 32,
  perTenant = 4,
  probeMs = 1500,
  historyLimit = 150,
}) {
  const entries = new Map(),
    sessions = new Map(),
    pending = new Set(),
    running = new Set();
  const history = new Map();
  const controller = new AbortController();
  const ids = new Set(),
    endpoints = new Set();
  const nodes = workers.map((worker) => {
    for (const key of ['name', 'region', 'tenant']) parse(label, worker[key]);
    if (ids.has(worker.name)) throw new JobError('CONFIG', 'Worker names must be unique.');
    ids.add(worker.name);
    if (worker.vm) return { ...worker, online: false, busy: false, last: 0, draining: false };
    const endpoint = new URL(worker.url);
    if (
      endpoint.origin !== worker.url ||
      !(
        endpoint.protocol === 'https:' ||
        (endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1')
      ) ||
      endpoints.has(worker.url)
    )
      throw new JobError('CONFIG', 'Use unique workers on loopback or HTTPS.');
    authorization(worker.token);
    endpoints.add(worker.url);
    return { ...worker, online: false, busy: false, last: 0, draining: false };
  });
  if (
    !nodes.length ||
    !Number.isInteger(maxQueue) ||
    maxQueue < 0 ||
    maxQueue > 1024 ||
    !Number.isInteger(perTenant) ||
    perTenant < 1 ||
    perTenant > 128
  )
    throw new JobError('CONFIG', 'Invalid fleet capacity.');

  let timer,
    sequence = 0;
  function expire(node) {
    if (node.session) sessions.delete(node.session.id);
    node.session = undefined;
  }

  // The VM slot owns its live spare. A background probe may describe the previous
  // fork, so never cache its availability until the next periodic refresh.
  const blocked = (node) => (node.vm ? !node.vm.available() : node.blocked);

  async function probe(node) {
    if (node.checking || node.busy || controller.signal.aborted) return;
    if (node.session?.expiresAt <= Date.now()) expire(node);
    node.checking = true;
    const revision = node.last;
    try {
      const health = await rpc(node);
      if (node.busy || revision !== node.last) return;
      if (health.tenant !== node.tenant || health.region !== node.region) throw offline();
      // The VM driver checks the claimed instance itself. A new lease may be
      // using a different spare than the last health sample.
      if (
        node.session &&
        ((!node.vm && health.instance !== node.instance) || health.lease !== node.session.id)
      )
        expire(node);
      Object.assign(node, {
        online: true,
        health,
        instance: health.instance,
        blocked: health.busy || Boolean(health.lease && !node.session),
      });
    } catch {
      if (node.last === revision && !node.busy) node.online = false;
    } finally {
      node.checking = false;
      drain();
    }
  }

  function record(entry, error, result) {
    const { id, op, tenant, node, start } = entry;
    const list = history.get(tenant) ?? [];
    list.unshift({
      id,
      op,
      worker: node?.name,
      region: node?.region ?? entry.region,
      state: error ? (error.code ?? 'FAILED') : 'ok',
      at: Date.now(),
      ms: performance.now() - start,
      queueMs: entry.queueMs,
      timing: result?.timing,
      calls: result?.calls,
    });
    list.length = Math.min(list.length, historyLimit);
    history.set(tenant, list);
  }

  function settle(entry, error, value) {
    if (!entries.delete(entry.id)) return;
    pending.delete(entry);
    running.delete(entry);
    entry.signal.removeEventListener('abort', entry.cancel);
    if (entry.op !== 'frame') record(entry, error, value);
    if (error) entry.reject(error);
    else entry.resolve(value);
  }

  async function dispatch(entry, node) {
    node.busy = true;
    node.last = ++sequence;
    pending.delete(entry);
    running.add(entry);
    entry.node = node;
    entry.queueMs = performance.now() - entry.start;
    const { signal, op, id, input, tenant } = entry;
    let row, result;
    try {
      if (durable(op)) {
        row = workflows.begin(node, entry.previous);
        entry.workflowId = row.id;
      }
      result = await rpc(
        node,
        { op, input, id: row?.id ?? entry.sessionId ?? id, ticket: row?.data?.ticket, expires: row?.expires },
        signal,
      );
      if (op === 'open') {
        node.session = { id, tenant, owner: 'agent', expiresAt: result.expiresAt, revision: 0 };
        sessions.set(id, node);
      }
      if (op === 'close') expire(node);
      if (signal.aborted) throw new JobError('CANCELLED', 'Job cancelled.', 499);
      if (row)
        result = workflows.finish(
          row,
          node,
          result,
          Math.floor(input.timeoutMs - (performance.now() - entry.start)),
        );
      settle(entry, null, {
        ...result,
        requestId: id,
        worker: node.name,
        region: node.region,
        queueMs: entry.queueMs,
      });
    } catch (err) {
      if (row) {
        try {
          workflows.fail(row);
        } catch {
          /* The durable claim still prevents replay. */
        }
        if (result?.ticket && node.vm) await node.vm.remove(result.ticket).catch(() => {});
      }
      if (err.code === 'GONE') expire(node);
      if (['WORKER_LOST', 'CANCELLED', 'BUSY', 'TIMEOUT', 'BROWSER_CLOSED'].includes(err.code)) {
        node.online = false;
      }
      settle(entry, signal.aborted ? entry.abortError() : err);
    } finally {
      node.busy = false;
      if (node.vm && !node.session && !node.vm.available()) void node.vm.pending().then(drain);
      if (!node.online) void probe(node);
      drain();
    }
  }

  function drain() {
    if (controller.signal.aborted) return;
    for (const entry of pending) {
      // An idle lease reserves a whole worker until close or expiry.
      if (
        nodes.filter((n) => n.tenant === entry.tenant && (n.busy || n.session || (!n.vm && n.blocked)))
          .length >= perTenant
      )
        continue;
      const node = nodes
        .filter(
          (n) =>
            n.tenant === entry.tenant &&
            !n.busy &&
            n.online &&
            !blocked(n) &&
            !n.draining &&
            !n.session &&
            (!entry.region || n.region === entry.region) &&
            entry.matches(n),
        )
        .sort((a, b) => a.last - b.last)[0];
      if (node) entry.task = dispatch(entry, node);
    }
  }

  async function run(actor, request, signal = new AbortController().signal) {
    const { tenant, role } = actor;
    const { id, region, revision } = request;
    const op = request.op;
    let { input = {} } = request;
    let previous;
    let isolation = request.isolation;
    if (isolation !== undefined) parse(z.enum(['vm', 'process']), isolation);
    // A mixed fleet never silently shifts new work to a process when VMs are busy.
    if (
      !isolation &&
      ['render', 'code', 'open', 'workflow'].includes(op) &&
      nodes.some((n) => n.tenant === tenant && n.vm)
    )
      isolation = 'vm';
    if (controller.signal.aborted || signal.aborted) throw new JobError('CLOSED', 'Request closed.', 503);
    if (region !== undefined) parse(label, region);
    if (durable(op) || op === 'discard' || op === 'checkpoint') {
      if (!workflows) throw new JobError('DISABLED', 'Configure workflow storage first.', 403);
      if (op === 'checkpoint') {
        const row = workflows.claim(tenant, id, revision);
        const worker = nodes.find((n) => n.name === row.worker && n.tenant === tenant);
        if (
          !worker ||
          (region && worker.region !== region) ||
          (isolation && (isolation === 'vm') !== Boolean(worker.vm))
        )
          throw gone();
        return { id, revision, mode: row.mode, label: row.data.label, expiresAt: row.expires };
      }
      if (op === 'discard') {
        if (role !== 'operator') throw new JobError('DENIED', 'Operator access required.', 403);
        if ([...running].some((e) => e.tenant === tenant && e.workflowId === id))
          throw new JobError('BUSY', 'Workflow is active.', 409);
        const discarded = workflows.discard(tenant, id, revision);
        const worker = nodes.find((n) => n.name === discarded.worker && n.tenant === tenant);
        if (discarded.ticket && worker?.vm?.profile === discarded.ticket.policy)
          await worker.vm.remove(discarded.ticket);
        return { discarded: true };
      }
      if (op === 'continue') {
        const { value } = parse(continuationSchema.pick({ value: true }).strict(), input);
        previous = workflows.claim(tenant, id, revision);
        input = {
          snapshot: previous.data.snapshot,
          value,
          timeoutMs: Math.max(1, Math.min(previous.data.remaining, previous.expires - Date.now())),
          bytesRead: previous.data.bytesRead,
        };
      } else {
        input = parse(programSchema, input);
        input.timeoutMs = Math.min(input.timeoutMs, workflows.ttlMs);
      }
    }
    const matches = (n) =>
      (!previous || n.name === previous.worker) &&
      (!isolation || (isolation === 'vm') === Boolean(n.vm)) &&
      (!durable(op) || n.vm || n.origins) &&
      (!scripted(op) || n.health?.code);
    if (op === 'drain' || op === 'resume') {
      const node = nodes.find((n) => n.tenant === tenant && n.name === id);
      if (!node || role !== 'operator') throw new JobError('DENIED', 'Operator access required.', 403);
      node.draining = op === 'drain';
      drain();
      return { draining: node.draining };
    }
    if (op === 'cancel') {
      const target = entries.get(id);
      if (!target || target.tenant !== tenant || role !== 'operator') throw gone();
      target.control.abort();
      return { cancelled: true };
    }
    let node;
    const scoped = !['render', 'open', 'code', 'workflow', 'continue'].includes(op);
    if (scoped) {
      node = sessions.get(id);
      if (
        node?.tenant !== tenant ||
        node.session.expiresAt <= Date.now() ||
        (region && node.region !== region)
      )
        throw gone();
      if (isolation && (isolation === 'vm') !== Boolean(node.vm)) throw gone();
      const session = node.session;
      if (node.busy && op !== 'frame') {
        const frame = [...running].find((e) => e.node === node && e.op === 'frame');
        if (frame) {
          await frame.task;
          return run(actor, request, signal);
        }
      }
      if (node.busy) throw new JobError('BUSY', 'Wait for the current action to finish.', 409);
      if (!node.online) throw offline();
      if (['take', 'return', 'manual', 'frame', 'close'].includes(op) && role !== 'operator') {
        throw new JobError('DENIED', 'Operator access required.', 403);
      }
      if (op !== 'frame' && revision !== session.revision)
        throw new JobError('STALE', 'Refresh the environment state.', 409);
      if (op === 'take' || op === 'return') {
        const owner = op === 'take' ? 'human' : 'agent';
        if (owner === session.owner) throw new JobError('STALE', 'Control already changed.', 409);
        session.owner = owner;
        session.revision++;
        record({ id: randomUUID(), op, tenant, node, start: performance.now() });
        return { ...session };
      }
      if (!['frame', 'close', 'end', 'step', 'manual', 'session-code'].includes(op)) throw gone();
      if (
        (op === 'manual' && session.owner !== 'human') ||
        (['step', 'session-code', 'end'].includes(op) && session.owner !== 'agent')
      ) {
        throw new JobError('CONTROL', 'The other controller owns this page.', 409);
      }
    } else {
      const available = nodes.filter(
        (n) =>
          n.tenant === tenant &&
          (!region || n.region === region) &&
          !n.draining &&
          (!isolation || (isolation === 'vm') === Boolean(n.vm)) &&
          (!previous || n.name === previous.worker),
      );
      if (!available.length) throw new JobError('NO_ROUTE', 'No matching worker configured.', 503);
      if (!available.some((n) => n.online)) throw offline();
      if (scripted(op) && !available.some(matches))
        throw new JobError('DISABLED', 'No code worker available.', 403);
      if (!available.some((n) => n.online && matches(n))) throw offline();
    }
    if (op === 'render') parse(jobSchema, input);
    if (op === 'code' || op === 'session-code') parse(programSchema, input);
    const timeout = AbortSignal.timeout(
      scripted(op) || op === 'render' ? (input.timeoutMs ?? 30_000) : 30_000,
    );
    const control = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal, timeout, control.signal]);
    const entry = {
      ...Promise.withResolvers(),
      id: randomUUID(),
      op: op === 'end' ? 'close' : op,
      tenant,
      region,
      matches,
      previous,
      control,
      start: performance.now(),
      sessionId: scoped ? id : undefined,
      input,
      signal: combined,
    };
    entry.abortError = () =>
      timeout.aborted
        ? new JobError('TIMEOUT', 'Request expired.', 504)
        : new JobError('CANCELLED', 'Request cancelled.', 499);
    entry.cancel = () => {
      if (pending.has(entry)) settle(entry, entry.abortError());
    };
    combined.addEventListener('abort', entry.cancel, { once: true });
    entries.set(entry.id, entry);
    if (node) entry.task = dispatch(entry, node);
    else {
      pending.add(entry);
      drain();
      if ([...pending].filter((e) => e.tenant === tenant).length > maxQueue || pending.size > 1024) {
        settle(entry, new JobError('QUEUE_FULL', 'Queue capacity reached.', 429));
      }
    }
    return entry.promise;
  }

  function state({ tenant }) {
    const workers = nodes
      .filter((n) => n.tenant === tenant)
      .map((n) => ({
        name: n.name,
        region: n.region,
        online: n.online,
        busy: n.busy || blocked(n),
        draining: n.draining,
        ready: n.vm ? Number(n.vm.available()) : n.health?.ready,
        jobs: n.health?.jobs,
        cycles: n.health?.cycles,
        code: n.health?.code,
        isolation: n.vm ? 'vm' : 'process',
        durable: Boolean(workflows && n.health?.code && (n.vm || n.origins)),
        rss: n.health?.rss,
        session: n.session ? { ...n.session } : null,
      }));
    return {
      tenant,
      workers,
      workflows: workflows?.list(tenant) ?? [],
      history: history.get(tenant) ?? [],
      active: [...entries.values()]
        .filter((e) => e.tenant === tenant && e.op !== 'frame')
        .map((e) => ({
          id: e.id,
          op: e.op,
          region: e.node?.region ?? e.region,
          worker: e.node?.name,
          ms: performance.now() - e.start,
        })),
    };
  }
  const refresh = () => Promise.all(nodes.map(probe));
  return {
    run,
    state,
    refresh,
    async start() {
      await refresh();
      timer = setInterval(refresh, probeMs).unref();
    },
    async close() {
      clearInterval(timer);
      controller.abort();
      await Promise.allSettled([...running].map((e) => e.task));
    },
  };
}
