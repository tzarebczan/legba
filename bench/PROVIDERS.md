# Local browser comparisons

For the head-to-head run with **the original Legba renderer**, the cold fork and these providers, see [original Legba and VM timings](VM-COMPARISON.md). That run includes tuned and default waits, plus separate cold, fork, restore and ready guest measurements.

**Use the lowest level that fits the work.** The ready HTTP renderer delivered a small document in 42.8 ms median in this comparison. With a 150 ms data dependency, all four medians were within 19 ms of each other. For the interactive form, a short Playwright script on the host was fastest in both runs. Code Mode lets an agent request the entire workflow in one call. These measurements include no model calls or hosted service latency.

## Document retrieval

Each cell is median / p95 in milliseconds. One clean standby context was provided for every browser in the first pair of columns. The other pair starts a new context on demand in a running browser. Each column contains 25 rounds per provider. All 400 measured documents passed validation in these two runs.

| Local setup | Immediate, standby | Delayed, standby | Immediate, on demand | Delayed, on demand |
| --- | ---: | ---: | ---: | ---: |
| Legba HTTP | 42.84 / 124.02 | 231.99 / 276.32 | 74.19 / 186.94 | 326.87 / 430.31 |
| Playwright | 49.47 / 136.02 | 230.69 / 279.68 | 77.91 / 235.32 | 296.09 / 387.66 |
| Browserless Chromium | 74.35 / 167.67 | 249.07 / 286.52 | 129.92 / 242.73 | 365.88 / 460.99 |
| Kernel headless | 129.95 / 222.66 | 241.00 / 307.66 | 129.80 / 292.60 | 396.40 / 491.60 |

[Standby samples](results/2026-12-11-providers.json) · [On-demand samples](results/2026-12-11-no-reserve.json) · [Initial incomplete run](results/2026-12-11-providers-initial.json)

In the initial run, the default Browserless connection expired around 30 seconds. The last two delayed jobs never hit the fixture. That run produced 198 valid documents in 200 attempts. We withheld the failed case's latency summary and set the container session timeout to 180 seconds for subsequent runs.

The [fixture](fixture.mjs) renders 256 rows immediately or after a delayed data request. Every result must contain the correct UUID, rows in order and checksum. The server verifies exactly one document request and the expected number of data requests. The timer covers acquisition, navigation, readiness, HTML capture and disposal. The external count check happens after timing. The Legba path uses the single-runtime HTTP endpoint on loopback. These runs measured the renderer before the fleet UI and Code Mode were added.

## Interactive order form

Each workflow opens the [order form](../platform/example-site.mjs), sums three prices and verifies the displayed result for quantities 1, 3 and 5. We check the exact unit price, order and output of all three checks. Legba takes one HTTP program request with [11 browser calls](../examples/orders.js). The other paths run equivalent client-side Playwright actions, with no intermediate model or tool-server calls. Each provider gets one clean standby browser context. Both sets of 100 workflows passed.

| Local setup | First run, median / p95 ms | After interpreter warm-up, median / p95 ms |
| --- | ---: | ---: |
| Legba Code Mode | 261.75 / 302.66 | 349.86 / 558.83 |
| Playwright | 157.84 / 175.63 | 287.98 / 466.90 |
| Browserless Chromium | 211.89 / 264.70 | 393.83 / 569.90 |
| Kernel headless | 229.34 / 298.16 | 431.65 / 571.10 |

[First run](results/2026-12-11-orders-initial.json) · [Warm-up run](results/2026-12-11-orders.json)

The initial version preloaded the interpreter library. The second also ran a short internal calculation with no browser access before declaring readiness. The shared host slowed during the second run. Absolute medians increased for every provider. These runs cannot establish a causal effect from the change. Measure with the actual agent and network to determine how many client round trips this replaces and how much time those round trips cost.

## Scope and reproduction

The driver rotates provider order each round and excludes connection setup and one verified warm-up per provider from the reported latencies. It uses the same browser context options and disposes each context after one workflow. The fixture is a synthetic application. No saved profile, authenticated account or remote customer site is involved.

* The host used Node 24.22.3 and reported 32 logical CPUs. Load varied substantially across and within runs. See the raw metadata for setup times, versions and load averages. Tail estimates from 25 samples are noisy.
* Legba and plain Playwright used host Chromium 160. The public Kernel image used Chromium 155 and Browserless used 159. The containers used a Linux Docker bridge, 3 GiB memory limit and 1 GiB shared memory. The host processes ran outside those limits. The fixture ran in a third isolated container.
* The driver connected to already running browsers over CDP and supplied the same standby logic in front of each one. This measures these specific configurations. Hosted startup, session management, concurrency quotas, cost and geographically distributed performance are unmeasured. Browserbase was not run.

For host-only comparison run `npm run bench:providers` or `WORKFLOW=orders npm run bench:providers`. For the container comparison, install Docker on a native Linux host with access to its private bridge. From the checkout, build the public image outside this repository. Review the [license notes](../docs/kernel.md) before redistributing images.

```sh
kernel_dir="$(mktemp -d)"
git clone https://github.com/kernel/kernel-images.git "$kernel_dir"
git -C "$kernel_dir" checkout --detach b34de233e78faecab3aea51176ccfc729b0f108f
docker build -t legba-bench-kernel:b34de23 -f "$kernel_dir/images/chromium-headless/image/Dockerfile" "$kernel_dir"
docker pull ghcr.io/browserless/chromium@sha256:c6b12b56731ace76f35de778ca93b12a1fb9c2ad0925f2b14e8423c056a9b62c
BENCH_RESULT=bench/latest-documents.json bash bench/containers.sh
STANDBY=0 BENCH_RESULT=bench/latest-demand.json bash bench/containers.sh
WORKFLOW=orders BENCH_RESULT=bench/latest-orders.json bash bench/containers.sh
```

[containers.sh](containers.sh) creates a temporary internal network and removes the test containers and network on exit. The local Docker images, build cache and source checkout remain. The image build includes network downloads and may change even when the source revision stays fixed.

For an existing authorized browser, pass `KERNEL_CDP`, `BROWSERLESS_CDP` or `BROWSERBASE_CDP` to `npm run bench:providers`. Supply a private `BENCH_FIXTURE` origin reachable by both caller and browser which serves the matching fixture, including `/counts` for documents. Use disposable sessions, keep endpoint secrets out of logs and confirm session costs and limits with the provider. The driver does not provision or pay for accounts. Set `ROUNDS` to at least five and `BENCH_RESULT` to a new report path. It exits nonzero if any validation fails.

## Worker reliability

[The local two-minute run](results/2026-12-11-soak.json) completed 1,181 cycles with two supervised workers on one host. It checked 708 clean storage results, 119 human handoffs with continuation, 118 delayed pages, 118 expected timeouts and 118 standalone programs. Chromium recycled 59 times, neither worker process restarted and the tenant history stayed within its 150-entry limit. The peak sampled RSS of a single Node worker was about 373 MiB. Browser processes and the coordinator are excluded from that figure.

Use `npm run bench:soak` on Node 24+ for 60 seconds, or set `SOAK_SECONDS=86400` for a full day. Each lane runs to its deadline and finishes the last cycle. Mixed latency includes the intentional timeouts and recovery waits. The report stores up to the most recent 10,000 cycle durations for the percentile calculation. The short run does not establish long-term memory stability, hostile tenant isolation, multi-host failover or a service-level guarantee.
