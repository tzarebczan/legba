# What can we reuse from Kernel?

The [Kernel organization](https://github.com/kernel) publishes several independently licensed projects. The repositories below permit commercial reuse and modification without a license fee under their respective terms. Check the license at the exact revision before importing code. [Public visibility alone](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository) gives no general permission to redistribute someone's work.

| Component | License | Potential use |
| --- | --- | --- |
| [kernel-images](https://github.com/kernel/kernel-images/blob/main/LICENSE) | Apache-2.0 | Evaluate the image as an optional browser backend |
| [cli](https://github.com/kernel/cli/blob/main/LICENSE) | Apache-2.0 | Compare local developer workflows |
| [hypeman](https://github.com/kernel/hypeman/blob/main/LICENSE) | MIT | Evaluate VM provisioning and lifecycle management |
| [kernel-mcp-server](https://github.com/kernel/kernel-mcp-server/blob/main/LICENSE) | MIT | Compare tool contracts |

For MIT, retain the copyright and permission notices in copies or substantial portions. For [Apache-2.0 redistribution](https://www.apache.org/licenses/LICENSE-2.0#redistribution), include the license, mark changed files, retain applicable notices and reproduce relevant NOTICE attributions when present. Review [third-party image components](https://github.com/kernel/kernel-images/blob/main/shared/legal/THIRD-PARTY-NOTICES.txt) separately, including source availability obligations for bundled binaries. These licenses do not grant general trademark rights or access to private code. Hosted infrastructure and usage have separate costs and terms.

We built the [public headless image](https://github.com/kernel/kernel-images/tree/b34de233e78faecab3aea51176ccfc729b0f108f) outside the source tree for a [local comparison](../bench/PROVIDERS.md). This fork contains independent orchestration and UI code. No Kernel implementation or image is bundled. If workloads require stronger tenant separation, the next evaluation should measure isolated VM startup, time to first successful action, memory per idle and active browser, and cleanup after a forced worker exit.
