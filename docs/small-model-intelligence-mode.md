# Small-Model Intelligence Mode

This is an opt-in runtime configuration for using smaller, local, or free-tier chat models as coding agents without asking the model to perform every role itself.

The mode combines existing OMP capabilities rather than replacing the agent loop:

- `@slow` plans and performs task setup; `task.prewalk` hands implementation to `@smol` at the first edit/write.
- The advisor independently reviews primary-agent updates.
- Batch subagents, structured results, scoped worktrees, and a bounded worker pool support parallel work.
- Hashline, LSP, AST search/editing, debugging, and persistent Python/Bun execution provide stronger deterministic tools.
- TTSR stream rules can interrupt configured bad patterns.
- Project-scoped Mnemopi memory provides recall, retention, and durable lessons.

## Enable the mode

From the repository root:

```sh
omp --config .omp/profiles/small-model-intelligence.yml
```

Choose the actual models available to the account/machine:

```sh
omp --config .omp/profiles/small-model-intelligence.yml \
  --model <provider/small-chat-model> \
  --smol <provider/small-chat-model> \
  --slow <provider/strong-planning-and-review-model>
```

The configuration intentionally contains no provider IDs, API keys, or assumed model availability. Use exact model IDs shown by `omp models`. The `--model`, `--smol`, and `--slow` choices are per invocation; they do not rewrite the user's global model configuration.

The profile lives outside `.omp/config.yml`, so it is not activated for ordinary sessions. It is loaded as a config overlay only when `--config` is passed.

## Included agent

The profile adds `small-model-worker`, a non-recursive `@smol` specialist with a narrow, structured result contract. Spawn it for a bounded implementation slice; it automatically loads the `small-model-intelligence` skill.

## Safety and integration policy

- Subagent concurrency is capped at four.
- Isolated worktrees are enabled, but successful isolated changes are **not** automatically applied to the parent checkout. Review and integrate them deliberately.
- Existing tool approval policies are not relaxed by this profile.
- The mode does not grant per-call model permissions or add credentials.
- The advisor uses the `@slow` role and can increase inference usage. Configure that role to an eligible free NVIDIA/OpenRouter model where possible.
- Mnemopi uses local project-scoped storage and its default local embedding configuration. The 2,000-token injection cap limits memory context growth. It does not send project memory to a remote vector service.
- Auto-learn guidance is enabled, but automatic post-stop capture turns are disabled. Capture durable lessons deliberately.

## Existing behavior relied upon

Hashline editing, TTSR, Python evaluation, JavaScript evaluation, AST editing, and subagent completion probes are already enabled by OMP defaults in the inspected revision. This profile makes the relevant choices explicit and enables features that were off by default: advisor, isolation, AST grep, LSP edit checks in subagents, structured task output, and Mnemopi.

## Disable

Run OMP without this overlay:

```sh
omp
```

No global config is changed. Remove the profile/agent/skill files from the branch to remove the mode entirely.
