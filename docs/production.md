# From one local worker to a browser service

The most useful first customer is a team that already runs repeatable browser tasks against its own application. Start with a concrete question such as “Did the new checkout render the correct total?” Give that team a local run, a clear readiness condition, a trace of time spent and evidence for every outcome. A task that returns the wrong total quickly is a failure.

## What runs today

One process owns a bounded FIFO queue and a Chromium process. Each job consumes a new context, runs its actions in order, captures a result, and closes the context. Standby pages have never visited a destination. A disconnected browser loses its reserve. The next job can start a replacement. The scheduler keeps a cancelled job's slot occupied during cleanup. The HTTP client, SDK, MCP and CLI share this execution model.

The [performance data](../bench/README.md) points to two different limits. Process startup dominates short, repeated local jobs. External work and queueing matter more once the browser is warm. The next experiments should measure completed tasks per dollar, p95 time to a correct result and the percentage of tasks requiring intervention.

## Next milestones in order

| Priority | Deliverable | Evidence needed to ship |
| --- | --- | --- |
| 1 | A pilot with a consenting application owner | Pin representative flows, regions and readiness checks. Count incomplete data, duplicates, retries and cost alongside speed. Compare a warm Playwright baseline under the same load. |
| 2 | Long-running worker supervision | Run mixed small and large pages over a full day. Record worker memory, CPU, open files, queue age, event loop lag, p50/p95/p99 and failures. Drain and recycle over-budget workers. Demonstrate bounded resource use and recovery from worker loss. |
| 3 | Isolation for separate customers | Give each trust domain its own sandboxed worker, network policy, resource limits and storage lifecycle. Enforce authorization, quotas and cancellation at admission. Prove isolation and deletion with controlled fixtures before hosting third parties. |
| 4 | Debugging without retaining customer pages by default | Connect request IDs to timing spans and terminal outcomes. Make screenshots and traces opt-in, time-limited and deletable. Show users the failing stage and whether a submitted action might have taken effect. |
| 5 | Managed execution and human intervention | Agree on the provider API and customer consent with the product owner. Give callers explicit choices for location, cost and handoff. Define one active controller, clear ownership changes and expiry. Test disconnect, cancellation and billing on every transition. |

## Operating boundaries

* The current origin configuration affects ordinary Chromium HTTP(S) navigation and subresources. Treat it as a way to scope trusted work. A public service needs network-level controls, separate identities and resource enforcement outside the worker.
* Pending and running limits protect the scheduler. Per-result size checks are applied after some browser allocations. A document can consume substantial memory before an output limit is reached. The process has no durable queue or replay store.
* A job timeout includes queueing. The caller can receive an error while the worker is still disposing of a context. A job that submitted a form may have succeeded remotely even if the response was lost. Never replay an uncertain side effect automatically.
* The compatibility renderer and a local test double exercise the route lifecycle. The fork has no access to the original hosted control plane. No claim about production speed, uptime, billing, saved state or live handoff follows from the local results.

## Decisions for a pilot

Choose three to five frequent authorized workflows with known ground truth. Include a static page, a delayed application, a multi-step interaction and a deliberately failing case. Alternate configurations on the same hardware. Keep screenshots, allowed assets and network path matched. Publish failed and cancelled jobs in the denominator. Track time to first correct result from a fresh install as well as warm latency.

A credible go/no-go decision needs an agreed cost ceiling and correctness target for those workflows. A local speedup alone cannot decide whether to move them to a managed service.
