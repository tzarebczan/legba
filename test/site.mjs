import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';

export async function site(handler, host = '127.0.0.1') {
  const server = createServer(handler);
  server.listen(0, host);
  await once(server, 'listening');
  const url = 'http://' + host + ':' + server.address().port;
  return {
    url,
    close() {
      const result = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      return result;
    },
  };
}

export async function fixture() {
  const hits = [];
  const server = await site((req, res) => {
    const url = new URL(req.url, 'http://fixture.test');
    hits.push(req.url);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (url.pathname === '/hang') return;
    if (url.pathname === '/navigation') return res.end('<a href="/error">Broken</a>');
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: url.searchParams.get('to') });
      return res.end();
    }
    if (url.pathname === '/script') {
      res.setHeader('content-type', 'text/javascript');
      return res.end('document.body.dataset.asset = "loaded"');
    }
    if (url.pathname === '/error') {
      res.writeHead(503);
      return res.end('down');
    }
    if (url.pathname === '/slow') {
      return res.end('<body>Loading<script>setTimeout(() => { document.body.innerHTML = "<b id=done>Ready now</b>" }, 90)</script>');
    }
    if (url.pathname === '/large') return res.end('<main>' + 'A'.repeat(8 * 1024 * 1024) + '</main>');
    if (url.pathname === '/state') {
      return res.end('<body><script>document.body.textContent = [document.cookie,localStorage.getItem("test"),sessionStorage.getItem("test")].filter(Boolean).join(" ") || "clean";document.cookie = "test=1";localStorage.setItem("test","used");sessionStorage.setItem("test","used");</script>');
    }
    if (url.pathname === '/asset') {
      const src = new URL(url.searchParams.get('src'));
      return res.end('<body><script src="' + src.href + '"></script>content');
    }
    res.end('<!doctype html><meta charset=utf-8><title>Fixture</title><h1>Hello 🌊</h1><a href="/next">Next</a><a href="mailto:a@b">Mail</a><input id=q><button onclick="document.querySelector(\'output\').textContent = q.value">Go</button><output></output>');
  });
  return { ...server, hits };
}

export function command(file, args, input = '', env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], {
      env: { ...process.env, ...env }, stdio: 'pipe', timeout: 45_000,
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    child.stdin.end(input);
  });
}
