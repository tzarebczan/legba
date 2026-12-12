import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { errorResult, JobError, parse } from '../skills/legba/scripts/runtime/job.mjs';
import { readJob, authorization } from '../skills/legba/scripts/runtime/http.mjs';
import { label } from './fleet.mjs';

const hash = (value) => createHash('sha256').update(value).digest();
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/app.css', ['app.css', 'text/css']],
  ['/geist.woff2', ['geist.woff2', 'font/woff2']],
  ['/mono.woff2', ['mono.woff2', 'font/woff2']],
]);

export async function serveFleet(fleet, { identities, port = 7331, demo = false }) {
  const keys = identities.map(({ token, tenant, role }) => {
    parse(label, tenant);
    if (!['operator', 'agent'].includes(role)) throw new JobError('CONFIG', 'Invalid role.');
    return { digest: hash(authorization(token)), tenant, role };
  });
  if (!keys.length || new Set(identities.map((x) => x.token)).size !== keys.length) {
    throw new JobError('CONFIG', 'Use a unique token per tenant and role.');
  }
  const files = new Map();
  for (const [path, [file, type]] of assets) {
    files.set(path, { type, content: await readFile(new URL('./dist/' + file, import.meta.url)) });
  }
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const cancel = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) cancel.abort();
    });
    const host = '127.0.0.1:' + server.address().port;
    function send(status, data, mime = 'application/json') {
      if (res.destroyed) return;
      res.writeHead(status, {
        'content-type': mime,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
          "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
      });
      res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    }
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
        throw new JobError('ORIGIN_DENIED', 'Use the local console address.', 403);
      }
      if (req.method === 'GET' && files.has(req.url)) {
        const file = files.get(req.url);
        return send(200, file.content, file.type);
      }
      const digest = hash(req.headers.authorization ?? '');
      const actor = keys.find((k) => timingSafeEqual(k.digest, digest));
      if (!actor) throw new JobError('UNAUTHORIZED', 'Enter a valid access token.', 401);
      if (req.method === 'GET' && req.url === '/api/state') {
        return send(200, { ...fleet.state(actor), role: actor.role, demo });
      }
      if (req.method !== 'POST' || !['/api/run', '/v1/render', '/v1/code'].includes(req.url)) {
        throw new JobError('NOT_FOUND', 'Unknown endpoint.', 404);
      }
      const data = await readJob(req);
      const request =
        req.url === '/api/run'
          ? data
          : {
              op: req.url === '/v1/code' ? 'code' : 'render',
              input: data,
              region: req.headers['x-legba-region'],
              isolation: req.headers['x-legba-isolation'],
            };
      if (!request || typeof request.op !== 'string')
        throw new JobError('INVALID_INPUT', 'Operation required.');
      const result = await fleet.run(actor, request, cancel.signal);
      if (result.requestId) res.setHeader('x-request-id', result.requestId);
      send(200, result);
    } catch (err) {
      if (!res.headersSent && err.status === 429) res.setHeader('retry-after', '1');
      send(err instanceof JobError ? err.status : 500, { error: errorResult(err) });
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await fleet.close();
    },
  };
}
