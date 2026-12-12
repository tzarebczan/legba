# A ready Firecracker guest for each Legba job

This is a private-host preview for a single trusted operator. Provision a dedicated Linux x86-64 KVM host with Docker, Node.js 24+, a [Hypeman 0.5.0 server](https://github.com/kernel/hypeman/releases/tag/v0.5.0) configured for Firecracker and the [0.18.0 CLI](https://github.com/kernel/hypeman-cli/releases/tag/v0.18.0). Verify release checksums. The example expects a loopback Hypeman API at `http://127.0.0.1:4973` and a private `10.187.45.0/24` bridge with gateway `.1`. The coordinator needs direct access to the guest bridge. Keep the API, bridge and guest port 7340 private. The browser sandbox stays enabled inside each VM.

## Prepare the image

Use a reviewed [Kernel headless image](https://github.com/kernel/kernel-images/tree/b34de233e78faecab3aea51176ccfc729b0f108f). This Dockerfile takes the Chrome for Testing directory and the upstream third-party notices from that build. It runs a separate Node worker as an unprivileged user. It does not start Kernel's image entrypoint or publish CDP. Review [licenses and image dependencies](../../docs/kernel.md) before distribution.

Run these commands from the repository root. Use an authenticated Hypeman CLI pointed at the dedicated host. The `push` syntax below was verified with CLI **0.18.0**. Other versions may have different subcommands.

```sh
npm ci --ignore-scripts
npm run dashboard:build
kernel_dir="$(mktemp -d)"
git clone https://github.com/kernel/kernel-images.git "$kernel_dir"
git -C "$kernel_dir" checkout --detach b34de233e78faecab3aea51176ccfc729b0f108f
docker build -t legba-bench-kernel:b34de23 -f "$kernel_dir/images/chromium-headless/image/Dockerfile" "$kernel_dir"
docker build --provenance=false -f deploy/hypeman/Dockerfile -t legba-guest:test .
hypeman push legba-guest:test legba:demo
hypeman image list
```

Wait for the image to be ready. The build needs internet access and depends on external image and package repositories. Rebuild and qualify current browser patches before serving real sites. Use unique image tags or pinned references for each build and never reassign a tag while a parked workflow depends on it.

## Run a private demo

Give the coordinator its own Hypeman bearer token in `HYPEMAN_TOKEN`. It needs instance lifecycle access. The tested setup uses the release token tool on the configured server. Load the secret privately. Keep credentials for the API, agents, operators and workflow store separate. The Hypeman token and workflow key stay on the host.

```sh
export LEGBA_LOCAL_TOKEN="$(openssl rand -hex 32)"
export LEGBA_AGENT_TOKEN="$(openssl rand -hex 32)"
export LEGBA_WORKFLOW_KEY="$(openssl rand -hex 32)"
npm run fleet -- examples/hypeman.json
```

For a different bridge or local API port, copy [the configuration](../../examples/hypeman.json) to an ignored `*.local.json` file and change `hypeman.subnet` to the first three octets and `hypeman.api` to the loopback origin. Open [the console](http://127.0.0.1:7331), select **Workflow** and paste [the sample program](../../examples/approval.js). Start it and reply `yes` to compute the total. You can stop the coordinator at the pause and restart it with the same keys, database and configuration. For an agent use `LEGBA_LOCAL_TOKEN="$LEGBA_AGENT_TOKEN" node skills/legba/scripts/browser.mjs mcp --connect 7331 --region local --isolation vm` in a client shell with only its agent credential.

The sample site's `127.0.0.1:7332` is **inside the guest**. For a private application, set `demo` to false and configure exact trusted origins reachable by the guest. The [workflow guide](../../docs/workflows.md) covers the SDK, checkpoint and control APIs.

## Verify on the host

These opt-in tests launch and remove real VMs. Run on a dedicated test host with capacity for templates, live VMs, spares, snapshots and temporary overlap during shutdown. Set `HYPEMAN_API` for a nondefault loopback port. Keep `HYPEMAN_TOKEN` available and compile the dashboard first.

```sh
export LEGBA_VM_IMAGE=legba:demo LEGBA_VM_SUBNET=10.187.45
ROUNDS=7 BENCH_RESULT=bench/latest-hypeman.json npm run bench:vms
ROUNDS=15 BENCH_RESULT=bench/latest-vm-dispatch.json npm run test:vms
```

The [lifecycle benchmark](../../bench/hypeman.mjs) compares boot, fork and restore, probes a real blank page and checks two renders per instance. The [live test](../../test/hypeman-live.mjs) binds a fixture to the bridge gateway, restarts the coordinator, checks that a separate job sees a clean guest, restores the original filled form and verifies switching execution styles on a lease. It then times already prepared VMs. See [measurements and caveats](../../bench/VM-COMPARISON.md). The ordinary test suite needs no hypervisor.

## Lifecycle and operating limits

1. Each configured slot starts a blank 2-vCPU, `2GB` guest, verifies Playwright can read the page title, then parks the template. It has no customer page or saved credentials. The coordinator forks that **unused template only**, checks the new IP and browser, rotates the worker credential and assigns a new instance ID before admitting work.
2. A slot leases the ready guest to a single render, program, live page or workflow. It asynchronously prepares a replacement. New work can queue when no spare is available. Forking a guest does not eliminate network, navigation, scripting or capture time.
3. A workflow pause saves the interpreter and parks the guest. The host retains an encrypted reference to it. Continuation restores that exact instance, checks its identity and lease and resumes at the marker. After completion, error or lease release, the VM is destroyed. Graceful coordinator shutdown removes the clean template and spares while preserving paused workflows.
4. The [Hypeman API](https://github.com/kernel/hypeman/blob/v0.5.0/openapi.yaml) clears the TTL on fork. Legba immediately sets a two-hour TTL and renews standby capacity. It sets a paused guest's remaining workflow lifetime before standby. A crash or lost fork response before setting a TTL can leave an orphan. Inspect host inventory and expiration after infrastructure failures. Do not remove parked workflows during cleanup. A lost template requires restarting that slot's coordinator.
5. VM memory and disk snapshots contain live page state and credentials. Protect the Hypeman data directory, backups and private bridge independently of SQLite encryption. Guest RPC uses bearer authentication over the private bridge. Enforce host firewall and egress rules, restrict guest-to-guest traffic and keep untrusted operators off this network. A template duplicates process memory and may duplicate application randomness. This preview has no cross-host recovery, hostile-tenant assurance or automated reconciliation of unknown VM creations.
