# NVIDIA NIM free-endpoint profile for oh-my-pi

This profile tunes the existing `nvidia` provider in oh-my-pi for NVIDIA-hosted NIM Chat Completions endpoints. It does not add another provider or transport: the repository already registers NVIDIA at `https://integrate.api.nvidia.com/v1` through its shared OpenAI-compatible Chat Completions implementation.

## Model routing

| Role | Model | Intended use |
| --- | --- | --- |
| Default / vision | `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` | Main agent, code changes, tool use, planning with images; 262K context. |
| Slow / plan | `nvidia/z-ai/glm-5.3-flash` | Alternate reasoning/planning route with image input, tool calling and 1M context. |
| Task | `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b` | Faster delegated work; 1M context and function calling. |
| Smol / commit | `nvidia/nvidia/nemotron-3.5-bolt-e4b` | Short, bounded text tasks and commit summaries; the model supports reasoning but this profile disables its thinking path for speed. |
| Fallback | `nvidia/minimaxai/minimax-m3.1-flash` | Additional coding/agentic option with image input and function calling. |

All model IDs above are the publisher/model IDs accepted by NVIDIA's Chat Completions endpoint. OMP's selector prefixes the provider ID as well, which is why a model such as Nemotron appears as `nvidia/nvidia/nemotron-...` in `config.yml`.

The profile deliberately caps the normal context window below the largest advertised context for Super VL, GLM Flash and Lightning. Their larger context sizes are retained as opt-in `maxContextWindow` values, so long-context requests can be enabled when needed instead of making every ordinary turn carry a huge context budget.

NVIDIA's own Nemotron examples use model-specific `chat_template_kwargs.enable_thinking` fields. The Nemotron entries use `compat.extraBody` for the documented chat-template flags; the profile disables generic `reasoning_effort` for entries whose NVIDIA request examples do not use that field, rather than assuming every OpenAI-compatible NIM model implements the same reasoning dialect.

## Availability caveats

- At the time this profile was prepared, NVIDIA's catalog labelled Kimi K3.1 Pro as having a Free Endpoint, but its model page said programmatic API access was unavailable and the endpoint was preview/playground-only. It is intentionally not included.
- At preparation time, Mistral Large 4 carried a near-term deprecation notice in the catalog. Avoid building a stable default around it.
- Step 5 Preview is callable and supports function tools, but NVIDIA labels it a preview and marks structured output unsupported. Keep it as an experimental manual model rather than making it a default fallback.
- A "Free Endpoint" label is not a promise of unlimited throughput or permanent availability. Limits and availability can vary by model and account. This profile starts at one in-flight NVIDIA request; raise it only after measuring your own account's response headers, failures and latency.

NVIDIA describes Developer Program NIM API access as intended for prototyping, research, development and testing. NVIDIA states that production use—including serving real end users or conducting business transactions—requires an NVIDIA AI Enterprise license. Do not treat this free profile as the production inference entitlement for a monetized application.

## Install

1. Get an NVIDIA API key from the NVIDIA API Catalog and authenticate using `omp login nvidia`, or export `NVIDIA_API_KEY` in the environment where `omp` runs.
2. Merge `examples/nvidia-nim-free/models.yml` into `~/.omp/agent/models.yml`.
3. Merge `examples/nvidia-nim-free/config.yml` into `~/.omp/agent/config.yml`. Do not overwrite existing settings; retain your other model roles, retry rules, tools and preferences.
4. Run `omp models` and confirm the five `nvidia/...` model entries are available.
5. Run the smoke test before starting an agent session.

Example commands:

```bash
omp login nvidia
omp models
NVIDIA_MODEL=nvidia/nemotron-3.5-super-vl-120b-a12b bash examples/nvidia-nim-free/smoke-test.sh
NVIDIA_MODEL=z-ai/glm-5.3-flash bash examples/nvidia-nim-free/smoke-test.sh
```

The sample uses the provider's native `nvidia` ID, so do not add a second custom provider with the same endpoint. Keep the key in OMP's credential store or an environment variable, never in `models.yml` or a committed file.

## Multiple NVIDIA accounts and credential rotation

NVIDIA multi-account rotation uses OMP's existing encrypted credential store and API-key selection/rotation pipeline. It does not need a second credential database or a separate NVIDIA-specific key manager.

To add multiple NVIDIA accounts, run the login flow once for each distinct API key:

```bash
omp login nvidia
# Paste the first account's key.
omp login nvidia
# Paste the second account's key.
# Repeat for each additional account (up to the six accounts in this profile).
```

Each distinct login key is retained as its own credential row. Re-entering the same key is idempotent; it reuses that row instead of creating a duplicate. The stored credential pool is not limited to six rows, but this profile's intended operating target is six accounts.

**Do not set `NVIDIA_API_KEY` in the environment when expecting stored-account rotation.** Runtime, configuration, and environment API-key overrides take precedence over stored credentials and therefore bypass the multi-account pool. Remove any such override when using the login-managed pool. Never put the keys in `config.yml`, `models.yml`, shell history, or source control.

Each session remains sticky to its selected account during normal operation. When the existing auth-recovery layer classifies an error as an account/credential usage limit, it blocks that credential independently and selects an available sibling. Authentication failures and quota blocks are treated separately from transient provider overload and invalid model/request errors; only errors classified as credential/account scoped should rotate the key. If every account is blocked, normal retry/backoff and model fallback take over.

The credential selector already supports durable credential IDs, session affinity, round-robin/hash-based initial assignment, independent credential blocks, and API-key rotation. Regression tests cover six distinct NVIDIA logins and a single session rotating through all six stored keys.

Per-credential stream admission is separate from account selection and credential cooldowns. A session keeps its selected account, while the stream limiter allows different stored NVIDIA credentials to serve concurrently and queues overlapping requests for the same credential. Both the provider-wide and credential-wide slots are released on completion, error, or abort.

## Conservative concurrency, health telemetry and retry policy

The example sets `providers.maxInFlightRequests.nvidia: 6` and `providers.maxInFlightRequestsPerCredential.nvidia: 1`. This permits up to six NVIDIA streams in total while allowing only one active stream per stored credential row. The account-scoped slot uses the durable credential row ID, never the API key, and is shared across local OMP processes through the existing daemon slot broker. With fewer than six usable stored accounts, the provider-wide ceiling remains six but the per-credential cap still applies.

This profile concurrency assumes the six accounts were enrolled with `omp login nvidia` and that environment/config/runtime API-key overrides are absent. An override has no stored credential ID, so it is governed only by the provider-wide cap. NVIDIA model-specific free endpoint limits can still be lower than these client-side ceilings; reduce the global or per-credential values when provider response headers or 429s show a lower allowance. This is a configurable admission ceiling, not a claim about NVIDIA's published quotas.

The sample adds exact-model fallback chains for the NVIDIA models but deliberately leaves global retry count and backoff settings unchanged, because those settings also affect every other provider. A Super VL failure can walk to GLM Flash, Lightning, MiniMax and then Bolt under the harness's existing retry policy. These are model fallbacks, not a guarantee that a failed task is semantically equivalent on a smaller model; inspect the final result and test tool-call workflows.

### Subagent worker threads

The profile sets `task.workerThreads: 4` and `task.maxConcurrency: 32`. These are different limits: `workerThreads` is the maximum number of worker threads that host subagents; `maxConcurrency` caps concurrent subagent runs. For `N` configured worker threads and `K` concurrent top-level subagents, OMP opens up to `min(N, K)` workers. New work fills available worker slots first; once all configured workers are active, the next run is placed on the least-loaded worker. Production placement keeps subagent runs off the main/UI thread so the TUI can stay responsive.

A new subagent run created inside an existing worker is sent back through the main-thread scheduler and placed on the least-loaded host. This is task-level scheduling only: the child session is created and remains on its selected host, and every later follow-up turn is routed back to that session's home. Existing worker-local session state is never migrated. If worker mode is disabled while a parent remains on a worker, the child stays on its calling worker rather than being moved to main.

For `workpool()`, unstarted items are held in a queue shared by that pool's agents instead of being assigned to whichever agent was busy when they arrived. When a child session finishes a batch, it can claim a bounded share of the remaining queue; other home-pinned child sessions can claim the rest as they become idle. The queue is scoped to one WorkPool and its owner session (it is not shared across unrelated sessions or capability contexts). `freshAgents: true` retains its separate behavior and creates a new session for each item.

The scheduler does not start idle workers just to fill a configured quota. It creates workers on demand, prewarms them when the parent is about to dispatch several subagents, and reuses an idle worker for up to 60 seconds after its last active run or resident session. A worker with no active run is warm capacity for the next task, not an unassigned task; when the idle window expires it is terminated. Set `task.workerThreads: 0` to disable worker threads and run subagents on the main thread.

This is local execution concurrency, not NVIDIA API concurrency. The NVIDIA profile still sets `providers.maxInFlightRequests.nvidia: 1`, so only one NVIDIA request at a time can pass the provider limiter across the process. Four worker threads can run separate local subagent orchestration, file work, and other non-NVIDIA activity, but NVIDIA model calls queue behind that limit. Increase the provider limit separately only after measuring your account's real endpoint capacity, rate limits, and latency; raising worker count alone does not increase the NVIDIA request allowance.


The NVIDIA profile opts into `retry.performanceAwareFallback: true`. This extends the existing `AgentStorage` SQLite database rather than creating a second store. Request success/failure, recognized rate-limit and context-overflow categories, and completed tool-call outcomes are recorded without prompts, response bodies, or provider error text. The existing TPS/TTFT measurements remain the source for speed signals.

Configured fallback order remains the prior: ranking is activated only for an all-NVIDIA chain after at least two candidates have five recorded requests. Reliability and tool success carry more weight than throughput; low-confidence candidates stay close to their authored chain position. This is a ranking aid, not a quota oracle or guarantee of model quality.

Rate-limit cooldowns continue to use OMP's existing registry suppression and retry-after handling, with the expiry persisted in the existing shared `agent.db` so a process restart does not immediately retry an endpoint known to be unavailable. Worker telemetry is forwarded through OMP's existing main-thread storage RPC; workers do not open their own SQLite connections.

## Verification checklist

- [ ] `omp login nvidia` succeeds, or `NVIDIA_API_KEY` is available to the OMP process.
- [ ] `omp models` shows all five explicit model entries.
- [ ] The smoke test returns assistant text for Super VL and GLM Flash.
- [ ] Repeat the smoke test with Lightning, MiniMax M3.1 Flash and Bolt E4B.
- [ ] Run a real OMP tool-cycle test (one read-only tool and one file-edit task) on every model before assigning it to unattended workflows.
- [ ] Confirm retries do not duplicate visible text or tool execution when an endpoint is interrupted mid-stream.

The smoke test validates only authentication and a basic completion. It does not prove tool-call, reasoning, multimodal, rate-limit, or production behavior.

## Sources

- [NVIDIA model catalog](https://build.nvidia.com/models)
- [Nemotron 3.5 Super VL model page](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b)
- [Nemotron 3.5 Lightning model page](https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b)
- [Nemotron 3.5 Bolt API reference](https://build.nvidia.com/nvidia/nemotron-3.5-bolt-e4b/apireference)
- [GLM 5.3 Flash model page](https://build.nvidia.com/z-ai/glm-5-3-flash/build)
- [MiniMax M3.1 Flash model page](https://build.nvidia.com/minimaxai/minimax-m3.1-flash/build)
- [NVIDIA NIM General FAQ and licensing guidance](https://docs.api.nvidia.com/nim/docs/product)
- [oh-my-pi model/provider configuration](./models.md)
