import { createServer } from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { errorResult, JobError } from './errors.mjs';

const limit = 64 * 1024;

export async function readJob(req, maxBytes = limit) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new JobError('CONTENT_TYPE', 'Send an application/json request.', 415);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new JobError('BODY_LIMIT', 'Request exceeds ' + maxBytes / 1024 + ' KiB.', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new JobError('INVALID_JSON', 'Invalid JSON.'); }
}

export function authorization(token) {
  if (typeof token !== 'string' || !/^[!-~]{32,256}$/.test(token)) {
    throw new JobError('CONFIG', 'Set LEGBA_LOCAL_TOKEN to a random key of 32 to 256 printable ASCII characters.');
  }
  return 'Bearer ' + token;
}

export function localClient(port, token) {
  const auth = authorization(token);
  function invoke(path) {
    return async (job, { signal }) => {
      if (!Number.isInteger(job.timeoutMs) || job.timeoutMs < 1 || job.timeoutMs > 120_000) {
        throw new JobError('INVALID_INPUT', 'Expected a timeout between 1 and 120000 ms.');
      }
      const deadline = AbortSignal.timeout(job.timeoutMs + 2000);
      try {
        const response = await fetch('http://127.0.0.1:' + port + path, {
          method: 'POST', redirect: 'error', body: JSON.stringify(job),
          headers: { 'content-type': 'application/json', authorization: auth },
          signal: AbortSignal.any([signal, deadline]),
        });
        const body = await response.json();
        if (!response.ok && body?.error?.code) {
          throw new JobError(body.error.code, body.error.message, response.status);
        }
        if (!response.ok || !body || !Object.hasOwn(body, path === '/v1/render' ? 'content' : 'value')) throw Error();
        return body;
      } catch (error) {
        if (error instanceof JobError) throw error;
        if (signal.aborted) throw new JobError('CANCELLED', 'Job cancelled.', 499);
        if (deadline.aborted) throw new JobError('TIMEOUT', 'Local service did not respond in time.', 504);
        throw new JobError('CONNECTION', 'Check the local Legba service and port.', 503);
      }
    };
  }
  return { run: invoke('/v1/render'), code: invoke('/v1/code') };
}

export async function listen(runtime, { port = 7331, token }) {
  const expected = Buffer.from(authorization(token));
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const id = randomUUID();
    const cancelled = new AbortController();
    res.on('close', () => { if (!res.writableFinished) cancelled.abort(); });
    function send(status, body) {
      if (res.destroyed) return;
      if (!req.complete) {
        res.setHeader('connection', 'close');
        req.resume();
      }
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-request-id': id,
      });
      res.end(JSON.stringify(body));
    }
    try {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
        throw new JobError('UNAUTHORIZED', 'Bearer token required.', 401);
      }
      if (req.method === 'GET' && req.url === '/v1/stats') return send(200, runtime.stats());
      if (req.method !== 'POST' || !['/v1/render', '/v1/code'].includes(req.url)) {
        throw new JobError('NOT_FOUND', 'Use POST /v1/render or GET /v1/stats.', 404);
      }
      const input = await readJob(req);
      const execute = req.url === '/v1/code' ? runtime.code : runtime.run;
      const result = await execute(input, { signal: cancelled.signal });
      send(200, result);
    } catch (error) {
      if (error?.code === 'QUEUE_FULL') res.setHeader('retry-after', '1');
      send(error instanceof JobError ? error.status : 500, { error: errorResult(error) });
    }
  });
  server.timeout = 130_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close() {
      const stopped = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      return stopped;
    },
  };
}
