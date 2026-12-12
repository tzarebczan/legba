# Original Legba, ready browsers and Firecracker

**Use the ready service for speed within one trust domain. Use a prestarted VM when you need a separate guest per job.** On the immediate document the ready service took 47 ms and the VM took 154 ms. Both returned every row. A cold CLI invocation of this fork took longer than the original CLI with its wait tuned.

## Complete HTML delivered to the caller

Local Linux results from December 11, 2026, in milliseconds. Each cell shows the median followed by the observed range. The second page waits 150 ms for data.

| Configuration | Immediate page | Delayed page |
| --- | ---: | ---: |
| Original Legba CLI, default wait | 9,656.88 (9,592–9,726) | 9,661.22 (9,557–9,907) |
| Original Legba CLI, tuned wait | 691.50 (634–887) | 912.82 (849–1,060) |
| Fork CLI, fresh browser | 771.99 (728–979) | 1,068.35 (846–1,237) |
| Fork HTTP, ready Chromium | 47.17 (39–63) | 229.87 (221–239) |
| Playwright, ready Chromium | 45.83 (32–53) | 221.33 (214–241) |
| Browserless public image, ready Chromium | 71.94 (55–92) | 275.15 (212–287) |
| Kernel headless public image, ready Chromium | 108.03 (101–157) | 206.04 (201–227) |
| Fork HTTP fleet, ready Firecracker VM, separate run | 154.19 (99–175) | 352.65 (281–370) |

The first seven rows come from [one interleaved run](results/2026-12-11-original-side-by-side.json). Seven rounds per case and provider produced **98 correct documents out of 98**. One verified warm-up per provider and service startup are excluded. Cold CLI rows include launching a process and browser and waiting for exit on every request. Results cover real Chromium on controlled local pages. They say nothing about the speed of Legba's managed network or any competitor's cloud.

* The [unmodified public renderer](https://github.com/legba-app/skills/blob/6f36a8b15fe9f64a3aaedee84fa6efc61874603d/skills/legba/scripts/render.mjs) normally waits 9,000 ms after DOM content loads. The tuned case uses `--wait 0` or `--wait 200`. Its required proxy points at the local non-forwarding fixture. The fork waits for load and, for delayed data, a visible `#ready`.
* Dividing the default renderer median by the ready HTTP median gives speedups of **205× for immediate content and 42× for delayed content**. Against tuned upstream the ratios were **14.7× and 4.0×**. Much of the default difference is the fixed delay. Playwright was faster by 1.34 ms and 8.54 ms respectively. The data does not support a general 100× speedup.
* The same [fixture](fixture.mjs) verifies the unique document ID, all 256 rows in order, checksum and request counts. Timing includes the full HTML response. Validation runs after timing. The baseline CLI has no interface for arbitrary form actions or interpreter checkpoints. The [11-action order comparison](PROVIDERS.md#interactive-order-form) covers providers with those capabilities.
* The interleaved test used Node 24.22.3 and host Chromium 160, Kernel Chromium 155 and Browserless 159. The local containers shared a private Docker network. The [fleet run](results/2026-12-11-vm-dispatch.json) used a different host process, Node 24.24.0 and Chromium 155 in KVM. The same table fixture ran on the private VM bridge. Each request got its own ready guest, with replenishment concurrent with execution. Different load, process boundaries, Chromium versions and network paths limit direct comparisons. These short samples are insufficient for a tail latency guarantee.

## Time until a VM can do useful work

[Seven rotating rounds per mode](results/2026-12-11-hypeman.json) on Hypeman 0.5.0 with Firecracker, cached guest image, 2 vCPUs and `2GB` guest size. Each row is cumulative elapsed milliseconds from its own start. The last column includes the first checked text response from the much smaller [order page](../platform/example-site.mjs) inside the guest. All 42 first and subsequent page checks passed.

| Start mode | API returned | Blank page answered | Claimed by worker | First checked result |
| --- | ---: | ---: | ---: | ---: |
| New VM | 51.70 | 1,876.43 | 1,880.39 | 1,960.45 |
| Fork of a clean standby VM | 35.21 | 88.31 | 104.19 | 266.95 |
| Restore an assigned standby VM | 14.50 | 69.88 | Already claimed | 245.86 |

The API can return before Chromium is usable. Readiness requires a real page title round trip. A new fork gets its own worker credential and instance ID before use. The restore measurement starts at restore and excludes saving the VM, which took **993 ms median**. It uses a blank assigned guest to isolate lifecycle overhead. A paused application may have additional work to reconnect.

The final fleet test started with a spare available before each request. On the small order page, median end-to-end time was **107.44 ms**. For the immediate table, the scheduler took 0.017 ms median and acquiring the precreated context inside the worker took 0.376 ms. Navigation, capture, coordinator communication and response delivery still take time. Across 45 requests the longest queue wait was 0.040 ms rounded up. Empty pools, bursts and cold starts have different costs.

A [seven-round repeat after rebuilding with the upstream notice file](results/2026-12-11-guest-rebuild.json) returned the table in 203 ms immediate and 357 ms delayed. The order page took 151 ms. Load and timing vary between runs.

The same test parked a filled form and its Psychoscript program, restarted the coordinator, verified an independent job saw the default quantity, then restored the first workflow. Its remaining calls were `click` and `text`. The displayed total was $561. A separate live lease changed from direct steps to Code Mode and back and returned $935.

### Earlier runs

The [first lifecycle run](results/2026-12-11-hypeman-initial.json) and [initial ready guest test](results/2026-12-11-ready-vms-initial.json) included preloading an extra page in a VM about to be retired. After removing that work, [one run](results/2026-12-11-ready-vms.json) returned the immediate table in 223 ms median. In [a repeat](results/2026-12-11-ready-vms-repeat.json), one request queued for 1,399.5 ms despite a ready guest. The scheduler now checks the spare directly and wakes queued work on refill. A regression test holds a stale probe open. The 15-round run above follows that correction. Host load also varied, so a single change cannot explain the whole difference.

## Reproduce

Use a full clone with the baseline commit, Node 24, dependencies and Chromium installed. See [provider setup](PROVIDERS.md#scope-and-reproduction) to prepare the two Docker images. Use [the VM setup guide](../deploy/hypeman/README.md) for the last two commands on a dedicated Linux host.

```sh
ORIGINAL=1 ROUNDS=7 BENCH_RESULT=bench/latest-comparison.json bash bench/containers.sh
ROUNDS=7 BENCH_RESULT=bench/latest-hypeman.json npm run bench:vms
ROUNDS=15 BENCH_RESULT=bench/latest-vm-dispatch.json npm run test:vms
```

For a local comparison without Docker providers use `ORIGINAL=1 ROUNDS=7 npm run bench:providers`. The fixture will run on loopback. In a shallow clone fetch the original commit before executing the benchmark. No hosted browser credentials are required.
