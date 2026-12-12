# Browser benchmark · December 11, 2026

For the follow-up tests see [the original CLI alongside Playwright, Kernel, Browserless and VM workers](VM-COMPARISON.md) and [Code Mode and worker reliability](PROVIDERS.md).

**Reusing Chromium cut median time for a local JavaScript page from 482.3 ms to 22.3 ms** compared with the upstream command tuned for this page. The 21.6× difference includes avoiding process launch and teardown. When a new browser launched for every job, the fork showed no speed advantage over tuned upstream.

The original target was 100× faster delivery of complete rendered HTML against the public command as shipped. The ready HTTP service achieved 420× on this fixture and a fresh CLI client connecting to that service achieved 109.5×. Most of that difference comes from removing the original command's nine-second delay. This experiment measured local workflows. It gives no performance estimate for Legba's hosted infrastructure or competing services.

## Seven interleaved rounds

All 224 measured documents passed validation. Times below are caller wall time in milliseconds, including transfer of complete HTML. The last two rows time 12 documents each round.

| Caller and configuration | Median | Min–max | Documents |
| --- | ---: | ---: | ---: |
| Upstream default | 9,381.1 | 9,367.0–9,544.3 | 7 |
| Upstream `--wait 0` | 482.3 | 462.8–879.4 | 7 |
| Fork compatibility command, cold | 533.2 | 513.7–704.3 | 7 |
| Fork local CLI, cold | 547.7 | 520.5–743.1 | 7 |
| Fork CLI `--connect`, ready service | 85.7 | 80.2–166.8 | 7 |
| Fork HTTP, ready service | 22.3 | 20.9–29.0 | 7 |
| Delayed data, upstream `--wait 200` | 578.5 | 560.7–881.0 | 7 |
| Delayed data, HTTP `waitFor` | 206.4 | 201.8–249.9 | 7 |
| 12 documents, four upstream workers `--wait 0` | 1,645.7 | 1,586.0–2,715.0 | 84 |
| 12 documents, cold streaming batch, concurrency four | 700.3 | 545.6–1,045.6 | 84 |

[Full run and stages](results/2026-12-11.json) · [Earlier run before adding CLI comparisons](results/2026-12-11-initial.json)

The final run used Linux, 32 logical CPUs, Node 22.23.3 and Chromium 160.0.8195.19. One-minute host load changed from 27.82 to 12.70. The earlier 210-document run also passed every check. It measured 30.5 ms for ready HTTP, 563.4 ms for tuned upstream and a 3.84× batch improvement. Host load and process startup varied. Use both sets of raw samples to judge variability. The speed ratios use each run's own medians.

### Where time went

A separate Playwright trace attributed about 9,001 ms to `waitForTimeout` on a page that navigated in about 14 ms. Upstream uses [9,000 ms when no wait is supplied](https://github.com/legba-app/skills/blob/6f36a8b15fe9f64a3aaedee84fa6efc61874603d/skills/legba/scripts/render.mjs). The tuned command still starts a new Node process and Chromium each time. The service uses a clean, pre-created page once and disposes of its context. Its median navigation took 9.9 ms, DOM capture 7.7 ms and context close 2.3 ms. Stage medians need not add up to the full median.

The delayed fixture sends its data 150 ms after the page requests it. Waiting for a visible result improved end-to-end latency 2.80× against an explicit upstream wait of 200 ms. The network delay sets a lower bound on this case. Batch processing improved 2.35× with process startup and exit included on both sides. For short local documents, `--connect` saved 6.39× against starting the fork CLI cold. An in-process HTTP client avoids the remaining CLI startup cost.

## Eight concurrent callers

A [separate 200-document burst](results/2026-12-11-load.json) ran eight closed-loop clients with four active job slots and two blank standby pages. One browser launched. All 200 measured documents passed in 2.20 seconds, or **90.7 per second**. Caller latency was 86.1 ms at p50, 105.2 ms at p95 and 128.5 ms at p99. Median queue time was 41.0 ms. Counters include one additional warm-up. The service ended with no running or queued jobs. This brief run exercises contention. It gives no long-term capacity or memory guarantee.

## Reproduce

From a full clone with Chromium installed, run `npm run bench` for the comparison and `npm run bench:load` for the burst. Use `npm run bench -- --profile` for separate process events and stage timings. Default comparison length is seven rounds. Set `ROUNDS` to any integer of at least five. Results go to `bench/latest.json` and `bench/latest-load.json` unless `BENCH_RESULT` is set.

1. Read unmodified upstream scripts at `6f36a8b` from Git. Use the same Playwright installation on both sides. The original requires a proxy, so a local non-forwarding fixture serves as both HTTP endpoint and proxy. The fork compatibility command gets the same proxy. Direct local calls use the same HTTP origin with the origin policy enabled. No external websites or credentials are required.
2. Generate a fresh request identifier for each capture. A script constructs the same 256-row table in the browser. Check one document request per job, the expected number of data requests, the unique ID, all rows in order and the checksum in the returned HTML. Failed captures invalidate timing claims for that case.
3. Reverse case order each round. Time cold invocations through process exit. HTTP clients and server run in the same Node process over loopback. Ready service cases exclude loading the runtime, starting Chromium and priming with one checked page. Starting the pool and listener after loading dependencies took 121.3 ms in the final run. The CLI client case includes a separate Node process.
4. Compare cold batch against four upstream workers that each launch a new upstream command per document. Check line correlations and every HTML payload. Use a fresh browser context per job, with no saved profile or result cache.
5. Reproduce under your own load. For a hosted comparison use matching network routes, locations, page readiness, storage semantics and success checks. Report latency distributions, correct outcomes per unit cost, and failed outcomes separately.
