# Run a browser workflow in one call

Use [Code Mode](https://github.com/anomalyco/opencode/blob/dev/packages/codemode/README.md) for loops, decisions and calculations on one page. Legba embeds `@opencode/codemode@2.5.1`, which uses [Psychoscript](https://github.com/anomalyco/psychoscript) 0.16.0. Your own client or agent supplies the source. There is no model call, OpenCode application, agent loop or API key requirement.

## Try it

Use Node.js 24 or newer, install the optional dependencies with `npm ci --ignore-scripts` and install Chromium with `npm run browser:install`. Run `npm run example`. It starts a temporary local order form and runs [this program](../examples/orders.js) in one SDK call.

```js
const browser = tools.browser;
await browser.open({ url: 'http://127.0.0.1:7332/' });
const prices = (await browser.all({ selector: '.price' })).map(Number);
const unit = prices.reduce((sum, price) => sum + price, 0);
const checks = [];
for (const qty of [1, 3, 5]) {
  await browser.fill({ selector: '#qty', value: String(qty) });
  await browser.click({ selector: 'button' });
  const output = await browser.text({ selector: 'output' });
  checks.push({ qty, output, correct: output === 'Total $' + unit * qty });
}
return { unit, checks };
```

The interpreter makes eleven local browser calls. It computes a unit total of $187 and checks the page shows $187, $561 and $935. The caller gets the checks, logs, tool names, durations, call count and bytes read. It can inspect a mismatch without sending intermediate page contents through an agent. Eliminating client round trips helps most when each step would otherwise need a model turn. For a fixed list of actions, `render` with `steps` avoids interpreter startup.

## Choose a client

See [agent tool choice and durable workflows](workflows.md) for optional guidance, switching paths on an open page and suspending the interpreter with `await tools.workflow.checkpoint({label})`. The checkpoint tool is available only inside a fleet workflow.

With the [fleet demo](production.md) running on ports 7331 and 7332, use the same operator token in your client shell. The first command starts a separate local browser. The second uses a fleet worker.

```sh
node skills/legba/scripts/browser.mjs code examples/orders.js --allow-origin http://127.0.0.1:7332
node skills/legba/scripts/browser.mjs code examples/orders.js --connect 7331
```

In your own application, set the origin list explicitly and reuse the runtime. This example reads the sample file from the checkout and expects the demo site to be running.

```js
import { createRuntime } from '@tzarebczan/legba';
import { readFile } from 'node:fs/promises';

const runtime = createRuntime({ code: true, origins: ['http://127.0.0.1:7332'] });
try {
  await runtime.start();
  const source = await readFile('examples/orders.js', 'utf8');
  const result = await runtime.code({ source, timeoutMs: 15000 });
  console.log(result.value, result.trace);
} finally {
  await runtime.close();
}
```

* For the single local HTTP service, start `serve --code --allow-origin ORIGIN` with `LEGBA_LOCAL_TOKEN` set. Send `POST /v1/code` with bearer authentication, JSON content type and `{"source":"return [1,2,3].map(n => n * n)","timeoutMs":5000}`. The fleet accepts the same request on enabled workers.
* For stdio MCP, add `--code` to the [MCP configuration](../README.md#give-an-agent-browser-tools). The client discovers `run_browser_code` and sends the same JSON. With code disabled, the tool is absent.
* To operate on an existing page, use `session-code` in the [fleet](production.md#share-a-live-page). A fresh program can continue with `tools.browser.text({})` without reloading.

## Program interface

Write the body of a function with top-level `await` and `return`. Psychoscript implements a JavaScript subset. It has no Node imports, shell, direct filesystem or ambient network client. Legba passes data through typed tools and keeps the Playwright objects in the host. Await each browser operation. A single page serializes tool calls even inside `Promise.all`.

| Call on `tools.browser` | Result |
| --- | --- |
| `open({url})` | Navigate to an allowed origin, wait for load and return the successful HTTP status |
| `wait({selector})` | Wait for a unique visible element |
| `text({selector})` or `text({})` | Read one element or the body as visible text |
| `all({selector})` | Read matching texts in DOM order. Wait for the data first if needed |
| `fill({selector,value})` | Replace the value with a string |
| `click({selector})` | Click a unique element |
| `press({selector,key})` | Press Enter, Tab, Escape or Space |

## Limits and failure behavior

Code execution is opt-in and requires at least one exact trusted origin. Each program segment gets its own interpreter worker thread. The runtime preloads a clean interpreter. A new browser context is the default. An explicit fleet lease or a parked workflow VM can keep a page across requests.

Each program allows 32,768 source characters, 64 calls, 2 MiB of cumulative JSON-encoded browser results, a 256 KiB interpreter output limit and a result depth of 16. HTTP bodies including JSON escaping have a separate 64 KiB limit. The default deadline is 30 seconds including queue time, configurable up to 120 seconds. The host can terminate the interpreter on cancellation. An interpreter heap limit does not bound Chromium or total process memory.

A denied origin, failed tool, invalid program, expired deadline or limit breach fails the request. For example, `CALL_LIMIT` means the program used its browser call budget. Check the site before retrying any action that could have changed data. Treat pages as untrusted input and never turn page text into source. Use trusted clients and separate infrastructure for different trust domains. See [deployment limits](production.md#deployment-boundaries).
