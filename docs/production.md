# Run a private browser fleet

The coordinator assigns work to supervised Chromium processes and serves the console on loopback. Use this preview with trusted clients on private infrastructure. The checkout includes the console, worker, tests and sample configuration. The packaged CLI and SDK run independently.

For [resumable programs](workflows.md), configure a workflow store or set `LEGBA_WORKFLOW_KEY` before starting the demo. For [Firecracker VM isolation](../deploy/hypeman/README.md), use a Hypeman worker. When both types are configured for the tenant, new jobs default to VMs. Pin `X-Legba-Isolation: vm` or `process` for the two v1 endpoints, or set `isolation` on an API job. Clients cannot silently fall back to process execution if no VM is ready.

## Local demo

Use Node.js 24+, a non-root user and a host that supports the Chromium sandbox. Run `npm ci --ignore-scripts` and `npm run browser:install` once. Set a random local operator key in your terminal. Keep it private.

```sh
export LEGBA_LOCAL_TOKEN="$(openssl rand -hex 32)"
npm run fleet -- --demo
```

Visit [the local console](http://127.0.0.1:7331) and paste the value of `LEGBA_LOCAL_TOKEN`. The console keeps it in memory. Refresh to disconnect. The demo starts two local workers with access only to a sample form on port 7332. Both ports must be free. Use a separate port for the single-runtime `serve` command.

1. In **Run**, choose **Run code**. The sample calculates and verifies three order totals. Expand **View timings** for individual browser calls.
2. In **Browsers**, open the sample page. **Take control**, click the quantity field in the preview and edit it using the controls. Click **Calculate** and **Return to agent**. Run `return await tools.browser.text({selector:'output'});` on the same page. End the browser when done.
3. Use **Workers** to drain or resume a process. Inspect request durations, queue time and status in **History**. Use Ctrl+C in the terminal to stop the demo, then `unset LEGBA_LOCAL_TOKEN`.

![A local operator has control of a sample form](images/handoff.png)

## Configure workers

[examples/fleet.json](../examples/fleet.json) starts one local worker and connects to a second worker described in [examples/worker.json](../examples/worker.json). The sample names east and west are placement labels. Both processes run on one host in this example. Use your own exact HTTP(S) origins, including nondefault ports, and include every required asset origin.

```sh
export LEGBA_LOCAL_TOKEN="$(openssl rand -hex 32)"
export LEGBA_AGENT_TOKEN="$(openssl rand -hex 32)"
export LEGBA_EAST_TOKEN="$(openssl rand -hex 32)"
node platform/start.mjs --worker examples/worker.json &
worker_pid=$!
# Wait for the worker's listening message.
npm run fleet -- examples/fleet.json
# After shutting down the coordinator
kill "$worker_pid"
unset LEGBA_LOCAL_TOKEN LEGBA_AGENT_TOKEN LEGBA_EAST_TOKEN
```

Give each identity and each external worker a different secret. The JSON files refer to environment variables. Inline workers without a `tokenEnv` receive generated keys. Worker processes listen on 127.0.0.1. To place a worker in another region, run it there with its own service identity and a private TLS gateway that forwards to loopback. Configure the coordinator with that HTTPS origin, no path, and the matching worker token, region and tenant. Use a single coordinator per worker. Keep clocks synchronized.

* A worker belongs to one tenant and runs one active job or holds one live page. The scheduler picks the least recently assigned eligible worker, skips draining or unavailable nodes and respects an optional region constraint. `X-Legba-Region` pins `/v1/render` and `/v1/code`. An unknown region returns `NO_ROUTE`. There is no automatic region failover for pinned work.
* The coordinator admits up to `perTenant` concurrent slots per tenant (default 4), including idle leases. It queues up to `maxQueue` additional jobs per tenant (default 32, 1024 globally). `QUEUE_FULL` returns 429. Queue time counts against request deadlines. An active lease stays on its original worker while draining.
* Scale by provisioning workers and updating the configuration. The coordinator probes health roughly every 1.5 seconds. A local supervisor replaces an exited child with backoff and reuses the port. A disconnected job fails without automatic replay. Check outcomes before retrying. Workers recycle Chromium after `maxJobs` non-preview operations (default 500) once no lease is held.
* The coordinator keeps up to 150 completed operations per tenant in memory. Records include identifiers, placement, operation, status, timings and counts. They exclude URLs, source, page results and preview images. An authorized console displays results in the current tab. API responses and client-side logs may contain sensitive data.

## Share a live page

All API calls require `Authorization: Bearer TOKEN`. Use `Content-Type: application/json` for POST. The console and API share the same loopback address. `GET /api/state` returns this tenant's workers, sessions, active operations and recent history. `POST /v1/render` and `POST /v1/code` accept the [runtime job](../README.md#job-reference) and [program](code-mode.md) formats. Send the following operations to `POST /api/run`.

| Operation | Example request | Access |
| --- | --- | --- |
| Reserve a page | `{"op":"open","region":"west","input":{"url":"https://example.com/","ttlMs":600000}}` | Either role |
| Interact as agent | `{"op":"step","id":"…","revision":0,"input":[{"action":"wait","selector":"h1"}]}` | Agent control |
| Run code on the live page | `{"op":"session-code","id":"…","revision":0,"input":{"source":"return await tools.browser.text({})"}}` | Agent control and enabled worker |
| Inspect the viewport | `{"op":"frame","id":"…"}` | Operator |
| Change control | `{"op":"take","id":"…","revision":0}` then `{"op":"return","id":"…","revision":1}` | Operator |
| Interact as human | `{"op":"manual","id":"…","revision":1,"input":{"action":"scroll","delta":650}}` | Operator with human control |
| Release the page | `{"op":"close","id":"…","revision":2}` | Operator |
| Release from an agent | `{"op":"end","id":"…","revision":2}` | Agent control |
| Cancel a request | `{"op":"cancel","id":"REQUEST_ID"}` | Operator |
| Stop or resume placement | `{"op":"drain","id":"west-1"}` or `{"op":"resume","id":"west-1"}` | Operator |

Use the environment `id` from `open` and the current `revision` from state. Ownership is by controller role within the tenant. Either role can run authorized agent actions while the agent owns the page. Every change of control increments the revision. Stale commands fail. Only one action runs at a time. During inspection, the console polls JPEG frames about every 1.5 seconds. Commands wait for any in-flight preview. Manual input supports clicks, text into a focused field, scrolling and selected keys.

Page state persists in memory across actions for a fixed lifetime of 1 second to 30 minutes, default 10 minutes. Expiry, a failed worker or closing the environment loses that state. After a coordinator restart, an orphaned lease can keep its slot reserved until worker-side expiry. Live leases have no durable recovery. Start a [VM workflow](workflows.md) when the page must survive an explicit checkpoint.

## Deployment boundaries

* Keep this service private. Use separate OS identities, independent egress enforcement and isolated machines or VMs across trust domains. Chromium sandboxing, browser origin checks, role checks and interpreter limits alone do not provide hostile-tenant isolation. The local demo shares a host and OS user.
* [The systemd template](../deploy/legba-worker@.service) is an example for a standalone Linux worker. It expects a `legba-INSTANCE` user and group, Node 24 at `/usr/bin/node`, a read-only checkout with dependencies under `/opt/legba`, sandbox-compatible Chromium in `/opt/legba/browsers` and protected `/etc/legba/INSTANCE.json` and `.env` files. It requests a 2 GiB memory limit, two CPUs and 384 tasks for the worker control group. Verify browser launch and effective cgroup limits on the target host. These limits do not apply to `npm run fleet`.
* Validate resource usage with [the local workload](../bench/PROVIDERS.md#worker-reliability). A full production rollout still needs sustained multi-host testing, enforced network policy, per-user auditing, coordinated recovery and capacity provisioning. No hosted infrastructure is created by these commands.
