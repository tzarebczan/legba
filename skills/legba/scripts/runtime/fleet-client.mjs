import { authorization } from './http.mjs';
import { JobError } from './errors.mjs';

export async function fleetClient(port, token, { isolation, region } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new JobError('CONFIG', 'Invalid fleet port.');
  const url = 'http://127.0.0.1:' + port;
  const headers = { authorization: authorization(token), 'content-type': 'application/json' };
  async function request(body, signal) {
    if (body?.isolation && isolation && body.isolation !== isolation)
      throw new JobError('NO_ROUTE', 'Requested isolation conflicts with the MCP configuration.', 403);
    const timeout = AbortSignal.timeout(125_000);
    try {
      const response = await fetch(url + (body ? '/api/run' : '/api/state'), {
        method: body ? 'POST' : 'GET',
        headers,
        redirect: 'error',
        body:
          body &&
          JSON.stringify({ ...body, region: region ?? body.region, isolation: isolation ?? body.isolation }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const data = await response.json();
      if (!response.ok)
        throw new JobError(
          data.error?.code ?? 'FLEET',
          data.error?.message ?? 'Fleet unavailable.',
          response.status,
        );
      return data;
    } catch (error) {
      if (error instanceof JobError) throw error;
      throw new JobError(
        signal?.aborted ? 'CANCELLED' : 'CONNECTION',
        'Check the fleet and job outcome before repeating.',
        503,
      );
    }
  }
  async function stats() {
    const state = await request();
    isolation ??= state.workers.some((w) => w.isolation === 'vm') ? 'vm' : 'process';
    const workers = state.workers.filter(
      (w) => (!region || region === w.region) && (!isolation || isolation === w.isolation),
    );
    const workflows = state.workflows.filter((row) => workers.some((w) => w.name === row.worker));
    return { workers, workflows };
  }
  const { workers } = await stats();
  if (!workers.length)
    throw new JobError('NO_ROUTE', 'No workers match the selected region and isolation mode.', 503);
  const capabilities = {
    code: workers.some((w) => w.code),
    workflows: workers.some((w) => w.durable),
    vmWorkflows: workers.some((w) => w.durable && w.isolation === 'vm'),
  };
  return {
    stats,
    capabilities,
    codeEnabled: capabilities.code,
    run: (input, { signal } = {}) => request({ op: 'render', input }, signal),
    code: (input, { signal } = {}) => request({ op: 'code', input }, signal),
    action: (body, signal) => request(body, signal),
    close: async () => {},
  };
}
