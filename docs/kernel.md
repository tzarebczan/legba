# What can we reuse from Kernel?

The [Kernel organization](https://github.com/kernel) publishes several independently licensed projects. The repositories below permit commercial reuse and modification without a license fee under their respective terms. Check the license at the exact revision before importing code. [Public visibility alone](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository) gives no general permission to redistribute someone's work.

| Component | License | Use in this fork |
| --- | --- | --- |
| [kernel-images](https://github.com/kernel/kernel-images/blob/b34de233e78faecab3aea51176ccfc729b0f108f/LICENSE) | Apache-2.0 | Source of Chrome for Testing and notices for the optional guest build |
| [cli](https://github.com/kernel/cli/blob/main/LICENSE) | Apache-2.0 | Compare local developer workflows |
| [hypeman](https://github.com/kernel/hypeman/blob/v0.5.0/LICENSE) | MIT | External server for guest creation, standby, cloning, restore, TTL and deletion |
| [kernel-mcp-server](https://github.com/kernel/kernel-mcp-server/blob/main/LICENSE) | MIT | Compare tool contracts |

For MIT, retain the copyright and permission notices in copies or substantial portions. For [Apache-2.0 redistribution](https://www.apache.org/licenses/LICENSE-2.0#redistribution), include the license, mark changed files, retain applicable notices and reproduce relevant NOTICE attributions when present. Review [third-party image components](https://github.com/kernel/kernel-images/blob/main/shared/legal/THIRD-PARTY-NOTICES.txt) separately, including source availability obligations for bundled binaries. These licenses do not grant general trademark rights or access to private code. Hosted infrastructure and usage have separate costs and terms.

## What runs today

The [Legba adapter](../platform/hypeman.mjs) calls the [Hypeman v0.5.0 API](https://github.com/kernel/hypeman/blob/v0.5.0/openapi.yaml). Hypeman handles the Firecracker guest, networking and VM lifecycle. The [guest build](../deploy/hypeman/Dockerfile) takes Chrome for Testing and the notice file from the [public headless image](https://github.com/kernel/kernel-images/tree/b34de233e78faecab3aea51176ccfc729b0f108f). Chrome for Testing and other binaries have their own terms. The source repository contains no Kernel binaries or vendored Kernel source.

Legba runs the worker, tenant scheduler, blank-template policy, readiness checks, live controls, Psychoscript interpreter, encrypted checkpoint store, MCP interface and console. It does not use Kernel cloud credentials, private Chromium builds, managed routing or a hosted control plane. The CLI and MCP server in the table are references only. [Hypeman's separate CLI](https://github.com/kernel/hypeman-cli/releases/tag/v0.18.0) is useful for importing the image locally.

In the [local lifecycle benchmark](../bench/VM-COMPARISON.md), a blank Firecracker fork answered a browser probe in 88 ms median and finished its first checked order page in 267 ms. Keeping a spare ready moved fork time outside the request. Review [host setup and limits](../deploy/hypeman/README.md) before enabling this path. The next deployment checks are peak memory and disk demand per idle, parked and active worker, sustained bursts, recovery after host failure and isolation between untrusted tenants.
