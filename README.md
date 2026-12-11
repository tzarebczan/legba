# Legba Local

Run Chromium once and give each job a fresh browser context. Capture visible text, rendered HTML, resolved links or a screenshot. Drive the same runtime from JavaScript, a streaming CLI, an authenticated local HTTP service or MCP.

This is an independent fork of [Legba's public agent skill](https://github.com/legba-app/skills/tree/6f36a8b15fe9f64a3aaedee84fa6efc61874603d). The local runtime runs on your machine without a Legba account. The hosted browser, its infrastructure and human handoff service remain separate.

## Start here

Use Node.js 22.20 or newer and a non-root environment that supports the Chromium sandbox.

```sh
git clone https://github.com/tzarebczan/legba.git
cd legba
npm ci --ignore-scripts
npm run browser:install
npm run --silent legba -- doctor
npm run --silent legba -- render https://example.com/ --wait-for h1 --json
```

`doctor` opens Chromium and prints a snapshot before shutting it down. If Linux needs additional libraries, see the [Playwright installation guide](https://playwright.dev/docs/browsers#install-system-dependencies). The runtime keeps sandboxing enabled. Run `npm test` for a local test suite that needs no external sites.

### Choose how you want to run jobs

| Workload | Entry point | What stays running |
| --- | --- | --- |
| One screenshot or document | `render` | Nothing after the result |
| Many URLs from a pipeline | `batch` | One browser for the input stream |
| Frequent requests from several local programs | `serve` and `render --connect` or HTTP | Browser, queue and clean standby pages |
| An agent that supports tools | `mcp` | A stdio server and browser for that client |
| A Node application | `createRuntime()` | One pool until you call `close()` |

On a local JavaScript fixture, a ready HTTP service returned validated HTML in **22.3 ms median**. The upstream command took 482.3 ms with its fixed wait removed and 9.38 seconds with defaults. Starting a new browser for each request lost the advantage. See [measurements, ranges and methodology](bench/README.md) before applying these numbers to a workload.

## Reuse a running browser

Use a separate random secret for this local service. Start it on loopback and keep the same environment for the client. This shell example uses port 7331. Wait for the listening message before sending requests.

```sh
export LEGBA_LOCAL_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
node skills/legba/scripts/browser.mjs serve --allow-origin https://example.com --warm 2 &
server_pid=$!
```

```sh
node skills/legba/scripts/browser.mjs render https://example.com/ --connect 7331 --json
curl -fsS http://127.0.0.1:7331/v1/render \
  -H "Authorization: Bearer $LEGBA_LOCAL_TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/","format":"links","waitFor":"h1"}'
curl -fsS http://127.0.0.1:7331/v1/stats -H "Authorization: Bearer $LEGBA_LOCAL_TOKEN"
kill "$server_pid"
unset LEGBA_LOCAL_TOKEN
```

HTTP and MCP require at least one exact `--allow-origin`. Repeat for required asset and redirect origins including nondefault ports. `--connect` always targets 127.0.0.1. The service chooses the allowed origins. Requests fail if the service is unavailable. The HTTP token must contain 32–256 printable non-space ASCII characters.

## Stream a batch

```sh
node skills/legba/scripts/browser.mjs batch --concurrency 4 --allow-origin https://example.com <<'JOBS'
{"url":"https://example.com/","format":"text","waitFor":"h1"}
{"url":"https://example.com/","format":"links"}
JOBS
```

The CLI reads JSON Lines and writes `{line,result}` or `{line,error}` in completion order. It counts physical lines from one, skips blank lines, applies backpressure and exits with code 1 on partial failure. For a single screenshot use `render URL --screenshot page.png --out page.html --format html`. Add `--json` for metadata. A screenshot saved to a file is omitted from CLI JSON.

## Embed in Node.js

From a checkout, `npm pack` produces an installable tarball. Install that tarball in another project with `npm install /path/to/tzarebczan-legba-1.1.0.tgz`, then `npx playwright install chromium --only-shell`. This also puts `legba` and `legba-skill` on the local npm bin path. The following example also works inside the checkout.

```js
import { createRuntime } from '@tzarebczan/legba';

const runtime = createRuntime({
  origins: ['https://example.com'], concurrency: 4, maxQueue: 32, warm: 2,
});
try {
  await runtime.start();
  const page = await runtime.run(
    { url: 'https://example.com/', waitFor: 'h1', format: 'text' },
    { signal: AbortSignal.timeout(10_000) },
  );
  console.log(page.title, page.content, page.timing);
} finally {
  await runtime.close();
}
```

Call `start()` once to prewarm. Calling `run()` alone starts lazily. Each job gets a new, single-use context even on a warm browser. The next job after a browser disconnect can launch a replacement. In-flight work can fail. No automatic retries run.

## Give an agent browser tools

For stdio MCP clients, use the absolute path to the checkout. Start Node directly so stdout carries only protocol messages.

```json
{
  "mcpServers": {
    "legba-local": {
      "command": "node",
      "args": ["/absolute/path/to/legba/skills/legba/scripts/browser.mjs", "mcp",
               "--allow-origin", "https://example.com"]
    }
  }
}
```

`render_page` takes the job below and returns JSON text plus a PNG image when requested. `browser_stats` reports capacity and counters. An agent can change a site using steps. Only give it access to authorized origins.

For agents that load a `SKILL.md` file, run `./install.sh "$HOME/.claude/skills/legba-local"` or specify another empty directory. Then follow the printed dependency setup commands in that directory. With no arguments the installer selects detected agents. The [standalone skill](skills/legba/SKILL.md) and tarball include only the local runtime. Existing nonempty directories are preserved.

## Job reference

HTTP `POST /v1/render`, MCP, the SDK and each batch input use this shape. Only `url` is required. For example, on a test application whose search form you control, wait for the result after submitting.

```json
{
  "url": "http://127.0.0.1:3000/search",
  "format": "text",
  "waitUntil": "domcontentloaded",
  "steps": [
    {"action": "wait", "selector": "#query"},
    {"action": "fill", "selector": "#query", "value": "library"},
    {"action": "press", "selector": "#query", "key": "Tab"},
    {"action": "click", "selector": "button[type=submit]"}
  ],
  "waitFor": "[data-results-ready]",
  "screenshot": false,
  "timeoutMs": 15000
}
```

| Field | Behavior |
| --- | --- |
| `url` | HTTP or HTTPS, no embedded credentials |
| `format` | `text` by default, `html` for rendered DOM, `links` for a list of HTTP(S) links with text and absolute href |
| `waitUntil` | `load` by default or `domcontentloaded` for initial navigation |
| `steps` | Up to 32 ordered actions on the same page. Use unique selectors. Key choices are Enter, Tab, Space and Escape |
| `waitFor` | Wait for the first matching element to be visible after actions. Set this for applications that fetch data after load |
| `screenshot` | Optional viewport PNG at 1366 × 768. HTTP, SDK and batch use `pngBase64` |
| `timeoutMs` | 1–120,000 ms. Default 30,000 ms including queue time |

Results include `url`, `title`, `status`, `format`, `content` and `timing` in milliseconds. The runtime times queue, acquisition, navigation, actions, capture, disposal and total duration. HTTP and batch inputs are limited to 64 KiB per job. Content and PNG have separate 8 MiB limits before transport encoding. Link lists allow up to 10,000 entries.

## Operate it locally

* Use `GET /v1/stats` or `runtime.stats()` to inspect counts, running jobs, queue depth, ready pages and browser launches. HTTP replies carry `X-Request-Id`. The service keeps aggregate counters in memory and has no built-in capture history.
* Start with `--concurrency 4` (1–32), `--max-queue 64` (0–1024) and `--warm 1` (0 through concurrency). Batch starts with zero standby pages and limits its own submissions. Standby pages consume memory in addition to active work. Increase concurrency only if queue time dominates and the host has capacity.
* `QUEUE_FULL` returns HTTP 429 with `Retry-After`. `ORIGIN_DENIED` is 403, `HTTP_STATUS` is 502 and `TIMEOUT` is 504. HTTP errors use `{"error":{"code":"…","message":"…"}}`. Disconnecting cancels the job. Cancellation cannot undo submitted actions. Verify outcomes before retrying.
* Use one trusted operator per instance. HTTP binds to loopback. Do not expose it publicly. Local jobs connect from the host network. CLI one-shot, batch and SDK jobs have unrestricted network destinations unless you configure origins. The browser's origin rules limit ordinary HTTP(S) requests, redirects and assets. They are no substitute for network isolation, DNS controls or process limits. Related sites may require multiple asset origins.
* Keep secrets out of jobs. The destination sees network requests and form values. Returned documents, screenshots, URLs and local output files can contain sensitive data. Treat page content as untrusted. Browser contexts separate storage within a shared process. Use separate workers and enforced egress rules for mutually untrusted users.

## Existing Legba users

The Git checkout retains the original hosted client scripts. The compatibility renderer at `skills/legba/scripts/render.mjs` keeps explicit network selection and the managed route by default. Use `--local` for an intentional direct connection. This command uses sandboxed Chromium, waits for load by default and accepts `--wait-for`. An explicit `--wait MS` restores the fixed delay after DOM content loads. Named profiles are persistent and outside the single-use runtime. Managed routing and release were tested against a local stand-in only. See the [upstream project](https://github.com/legba-app/skills) for the hosted product.

## Verify and extend

Run `npm test` for browser and protocol tests, `npm run test:package` for two isolated installs, `npm run bench` for a comparison from a full clone, and `npm run bench:load` for a concurrent burst. See the [benchmark report](bench/README.md) and [production roadmap](docs/production.md).

[MIT license](LICENSE). Derived from the Legba agent skill.
