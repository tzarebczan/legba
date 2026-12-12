import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { site } from '../test/site.mjs';

export async function workload(host, external) {
  const hits = new Map();
  const payload = Array.from({ length: 256 }, (_, i) => ({ id: i, price: 3 * i + 5 }));
  const expected = payload.map(row => '<tr><td>' + row.id + '</td><td>' + row.price + '</td></tr>').join('');
  const checksum = payload.reduce((sum, row) => sum + row.price, 0);
  const server = external ? { url: new URL(external).origin, close() {} } : await site((req, res) => {
    const url = new URL(req.url, 'http://fixture.test');
    const id = url.searchParams.get('id');
    if (host && /^([a-f0-9-]{36})$/.test(id)) {
      if (url.pathname === '/counts') {
        const value = hits.get(id);
        hits.delete(id);
        return res.end(JSON.stringify(value ?? null));
      }
      if (!hits.has(id) && hits.size < 2500) hits.set(id, { doc: 0, data: 0 });
    }
    if (!hits.has(id)) { res.writeHead(404); return res.end(); }
    const count = hits.get(id);
    res.setHeader('cache-control', 'no-store');
    if (url.pathname === '/data') {
      count.data++;
      res.setHeader('content-type', 'application/json');
      return setTimeout(() => res.end(JSON.stringify(payload)), 150);
    }
    count.doc++;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    const load = url.pathname === '/delayed'
      ? 'fetch("/data?id=' + id + '").then(r => r.json()).then(draw)'
      : 'draw(' + JSON.stringify(payload) + ')';
    res.end('<!doctype html><title>Orders</title><table><tbody></tbody></table><script>' +
      'function draw(rows) { let sum = 0; const body = document.querySelector("tbody");' +
      'for (const r of rows) { const tr = body.insertRow(); tr.insertCell().textContent = r.id;' +
      'tr.insertCell().textContent = r.price; sum += r.price; }' +
      'const total = document.createElement("output"); total.id = "ready";' +
      'total.textContent = "' + id + ':" + sum; document.body.append(total); }' + load + '</script>');
  }, host);
  return {
    ...server,
    job(delayed = false) {
      const id = randomUUID();
      const count = { doc: 0, data: 0 };
      hits.set(id, count);
      return {
        input: { url: server.url + (delayed ? '/delayed' : '/orders') + '?id=' + id, format: 'html',
          ...(delayed ? { waitFor: '#ready' } : {}) },
        async verifyExternal(html) {
          if (external) {
            const res = await fetch(server.url + '/counts?id=' + id, { signal: AbortSignal.timeout(3000) });
            Object.assign(count, await res.json());
          }
          this.verify(html);
        },
        verify(html) {
          assert.deepEqual(count, { doc: 1, data: Number(delayed) });
          assert.ok(html.includes('<output id="ready">' + id + ':' + checksum + '</output>'), 'missing result or wrong checksum');
          assert.ok(html.includes('<tbody>' + expected + '</tbody>'), 'rows missing or incorrect');
        },
        count,
      };
    },
  };
}
