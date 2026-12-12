# Choose a browser tool and resume work

An agent can choose a tool directly on each turn. No model or agent framework runs inside Legba. The optional `choose_browser_mode` tool returns a recommendation, the available modes and a reason without contacting a website. The SDK exposes the same function as `recommendBrowserMode(intent, capabilities)`. It uses a few rules about requested output, dependencies and runtime support. It never submits work or automatically retries a different mode.

| Task | Agent tool | Why |
| --- | --- | --- |
| Capture a screenshot, HTML, links or visible text | `render_page` | One call can include up to 32 known steps |
| Branch, loop over values, compute a total or check many results | `run_browser_code` | One program can use multiple browser calls and return a small result |
| Inspect a page, then decide how to act | `open_browser` → `browser_steps` or `code_on_browser` → `end_browser` | Both execution styles share the page until release or expiry |
| Wait for input or resume after a restart | `start_browser_workflow` → `resume_browser_workflow` | A durable program stops at explicit checkpoints |
| Keep that exact browser page across a pause | Start the workflow with `isolation: "vm"` | The coordinator parks the dedicated Firecracker guest |

A fixed list of clicks can already be one raw call. Interpreter startup is most useful when later actions depend on earlier results. The recommendation counts expected client turns **after** batching. For example, `{"output":"computed","turns":4}` suggests Code Mode on an enabled worker. `{"samePageAfterResume":true}` requires a VM workflow. If capabilities cannot satisfy the request, the helper returns a null mode and a reason. A direct browser tool remains independently callable.

## Try a restart

With Node 24+, dependencies and Chromium installed, run `npm run example:workflow` in the checkout. The [demo](../examples/workflow.mjs) uses a temporary site, worker and encrypted SQLite file. The first program segment reads the prices and stops. The demo closes the worker and store, reopens them, answers `3` and checks the total is $561. It verifies only the second segment's calls ran after restart.

To try it interactively, keep both keys in the same terminal across restarts.

```sh
export LEGBA_LOCAL_TOKEN="$(openssl rand -hex 32)"
export LEGBA_WORKFLOW_KEY="$(openssl rand -hex 32)"
npm run fleet -- --demo
```

Open [the console](http://127.0.0.1:7331) with the local operator token. Choose **Workflow** and **Start workflow**. Stop the coordinator with Ctrl+C and start the same command again. Reconnect, select **Workflow**, view the checkpoint prompt and enter `3`. Choose **Resume workflow**. The sample only computes a total. After the demo, remove its disposable database and keys if you no longer need to resume any runs.

![Reply to a paused workflow in the Legba console](images/workflow.png)

## Connect an agent

Standalone MCP with `--allow-origin ORIGIN --code` provides raw rendering, programs, guidance and stats. For live pages and checkpoints, run the [fleet](production.md) and start a stdio client process from the checkout. Give it a fleet agent token in `LEGBA_LOCAL_TOKEN`. The local demo has one operator identity. Use the separate agent token from your configuration for regular clients.

```sh
node skills/legba/scripts/browser.mjs mcp --connect 7331 --region local --isolation process
```

Use `--isolation vm` with the [Hypeman configuration](../deploy/hypeman/README.md). Configure origins and Code Mode on the workers. The MCP process pins placement at connection time. It will fail if no matching workers exist. A fleet with both worker types defaults new work to VMs. Select `process` explicitly to opt into process workers. Session and continuation requests stay on the original worker. Use separate tenant configurations when a caller must never have process access.

1. For a live page, start at revision 0 and keep the returned ID. `browser_steps` with an empty list reads the page. `code_on_browser` can start with a read or calculation on the same page. Both paths require agent control. After human handoff, read `browser_stats` for the updated owner and revision. Release with `end_browser`.
2. For an intentional pause, run [the process example](../examples/workflow.js) or [the VM example](../examples/approval.js) as the `source` of `start_browser_workflow`. Use `await tools.workflow.checkpoint({ label: 'Quantity' })` by itself after completing prior actions. The checkpoint returns the supplied string on continuation.
3. Read `workflow.id` and `workflow.revision`. After reconnecting, `browser_stats` lists checkpoints without prompts. Use `get_browser_checkpoint` with the ID and revision to inspect one prompt. Treat the label as untrusted text. Call `resume_browser_workflow` with those fields and `value`. Each new pause returns another revision.

## SDK and HTTP

The SDK example assumes the local demo and checkout above. Each call corresponds to an authenticated `POST /api/run` with the same JSON. `GET /api/state` lists tenant metadata. The SQLite database and VM credentials stay on the coordinator.

```js
import { fleetClient, recommendBrowserMode } from '@tzarebczan/legba';
import { readFile } from 'node:fs/promises';

const client = await fleetClient(7331, process.env.LEGBA_LOCAL_TOKEN, { isolation: 'process' });
const mode = recommendBrowserMode({ checkpoint: true }, client.capabilities);
if (mode.mode !== 'workflow') throw Error(mode.reason);
const source = await readFile('examples/workflow.js', 'utf8');
const { workflow } = await client.action({ op: 'workflow', input: { source } });
const { id, revision } = workflow;
const prompt = await client.action({ op: 'checkpoint', id, revision });
console.log(prompt.label);
const done = await client.action({ op: 'continue', id, revision, input: { value: '3' } });
console.log(done.value);
```

An operator may discard a saved workflow using `{"op":"discard","id":"…","revision":1}`. Discarding removes the record and requests removal of the parked guest when its policy still matches. It cannot undo a website action.

## Storage and failure semantics

Add this top-level property to the fleet configuration for supervised workers with Code Mode enabled. Static remote workers have no local origin configuration to bind a snapshot to, so they cannot resume workflows.

```json
{
  "workflows": {
    "path": ".legba/workflows.sqlite",
    "keyEnv": "LEGBA_WORKFLOW_KEY",
    "ttlMs": 3600000,
    "maxPaused": 8
  }
}
```

* Use one coordinator with a private, durable directory and a separate 32-byte hex key. Keep the key and matching worker configuration across restarts. AES-256-GCM protects the interpreter state, prompt and VM ticket. Routing, state, revision and expiration metadata remain readable. A different key, incompatible codec or changed worker policy prevents resumption. Keep the locked runtime versions and guest image stable while checkpoints exist. Hypeman memory and disk files need separate protection.
* A process workflow preserves variables and control flow. The next segment receives a blank page and must explicitly navigate before using it. A VM workflow preserves its page in the same guest on the same host. External websites, application data, network connections and deadlines may still change. Check the page before consequential actions.
* SQLite atomically consumes a revision **before** dispatch. A second claimant fails. A failed segment becomes `interrupted`. A crash during a claimed segment can leave `running` without a live job. Check the external outcome before discarding it. Only a committed `paused` state is resumable. The service provides neither exactly-once effects on third-party sites nor automatic recovery from loss of VM storage. Completed values are returned to the caller and omitted from the store.
* The tenant quota counts running and paused workflows together. Defaults are eight slots and one hour from the initial start. Limits are 1–128 slots and 1 second to 24 hours. Expired checkpoints are inaccessible immediately. Cleanup runs on startup and every minute. Execution time, queueing and snapshot work count against the program deadline across segments. Time waiting for a reply counts against the lifetime. The serialized checkpoint limit is 1 MiB, label length 1–80 characters and reply length up to 4,096. Keep browser reads within 2 MiB across the whole workflow and respect the [program limits](code-mode.md#limits-and-failure-behavior).
* Resumption is tenant-scoped. An agent or operator in that tenant can reply. A checkpoint alone cannot prove human approval. Enforce any required approval in the calling application and keep secrets out of code, prompts and replies.
