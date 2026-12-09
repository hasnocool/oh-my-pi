# NVIDIA NIM free-endpoint profile for oh-my-pi

This profile tunes the existing `nvidia` provider in oh-my-pi for NVIDIA-hosted NIM Chat Completions endpoints. It does not add another provider or transport: the repository already registers NVIDIA at `https://integrate.api.nvidia.com/v1` through its shared OpenAI-compatible Chat Completions implementation.

## What this profile selects

| Role | Model | Why |
| --- | --- | --- |
| Default / slow / plan / vision | `nvidia/nemotron-3.5-super-vl-120b-a12b` | General agentic coding, planning, reasoning, tool calling and image input; 262K context. |
| Task | `nvidia/nemotron-3.5-lightning-30b-a3b` | Faster 30B-A3B model for delegated tasks; 1M context and function calling. |
| Smol / commit | `nvidia/nemotron-3.5-bolt-e4b` | Compact text-only model for short, bounded work; tool calling is supported. |

The profile deliberately caps the normal context window below the largest advertised context for Super VL and Lightning. Their larger context sizes are retained as opt-in `maxContextWindow` values, so long-context requests can be enabled when needed instead of making every ordinary turn carry a huge context budget.

NVIDIA's own examples use model-specific `chat_template_kwargs.enable_thinking` fields. The model entries use `compat.extraBody` and disable the generic `reasoning_effort` field for these models, rather than assuming every OpenAI-compatible NIM model implements the same reasoning dialect.

## Important endpoint availability caveats

- NVIDIA's current catalog labels Kimi K3.1 Pro as having a Free Endpoint, but its model page currently says programmatic API access is unavailable and the endpoint is preview/playground-only. It is intentionally not included in this profile.
- The catalog currently labels Mistral Large 4 as deprecated in 7 days. Avoid building a stable default around a model with an announced near-term deprecation.
- A "Free Endpoint" label is not a promise of unlimited throughput or permanent availability. Limits and availability can vary by model and account. This profile starts at one in-flight NVIDIA request; raise it only after measuring your own account's response headers, failures and latency.

NVIDIA describes Developer Program NIM API access as intended for prototyping, research, development and testing. NVIDIA states that production use—including serving real end users or conducting business transactions—requires an NVIDIA AI Enterprise license. Do not treat this free profile as the production inference entitlement for a monetized application.

## Install

1. Get an NVIDIA API key from the NVIDIA API Catalog and authenticate using `omp login nvidia`, or export `NVIDIA_API_KEY` in the environment where `omp` runs.
2. Merge `examples/nvidia-nim-free/models.yml` into `~/.omp/agent/models.yml`.
3. Merge `examples/nvidia-nim-free/config.yml` into `~/.omp/agent/config.yml`. Do not overwrite existing settings; retain your other model roles, retry rules, tools and preferences.
4. Run `omp models` and confirm the three `nvidia/...` model IDs are available.
5. Run the smoke test below before starting an agent session.

Example commands:

```bash
omp login nvidia
omp models
NVIDIA_MODEL=nvidia/nemotron-3.5-super-vl-120b-a12b bash examples/nvidia-nim-free/smoke-test.sh
```

The sample uses the provider's native `nvidia` ID, so do not add a second custom provider with the same endpoint. Keep the key in OMP's credential store or an environment variable, never in `models.yml` or a committed file.

## Why the concurrency and retry defaults are conservative

The profile sets `providers.maxInFlightRequests.nvidia: 1` so simultaneous main-agent and subagent calls do not immediately compete against the same shared endpoint allowance. The setting is shared across local OMP processes using the same config root. Increase it to `2` only after monitoring real usage and error rates.

Retry is capped at two retries with a 30-second maximum delay. A Super VL rate-limit or other request failure can walk to Lightning and then Bolt. These are model fallbacks, not a guarantee that a failed task is semantically equivalent on a smaller model; inspect the final result and test tool-call workflows.

## Verification checklist

- [ ] `omp login nvidia` succeeds, or `NVIDIA_API_KEY` is available to the OMP process.
- [ ] `omp models` shows the three explicit model entries.
- [ ] The smoke test returns assistant text for Super VL.
- [ ] Repeat the smoke test with `NVIDIA_MODEL=nvidia/nemotron-3.5-lightning-30b-a3b`.
- [ ] Repeat the smoke test with `NVIDIA_MODEL=nvidia/nemotron-3.5-bolt-e4b`.
- [ ] Run a real OMP tool-cycle test (one read-only tool and one file-edit task) on each model before assigning it to production workflows.
- [ ] Confirm retries do not duplicate visible text or tool execution when an endpoint is interrupted mid-stream.

The smoke test validates only authentication and a basic completion. It does not prove tool-call, reasoning, multimodal, rate-limit, or production behavior.

## Sources

- [NVIDIA model catalog](https://build.nvidia.com/models)
- [Nemotron 3.5 Super VL model page](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b)
- [Nemotron 3.5 Lightning model page](https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b)
- [Nemotron 3.5 Bolt API reference](https://build.nvidia.com/nvidia/nemotron-3.5-bolt-e4b/apireference)
- [NVIDIA NIM General FAQ and licensing guidance](https://docs.api.nvidia.com/nim/docs/product)
- [oh-my-pi model/provider configuration](./models.md)
