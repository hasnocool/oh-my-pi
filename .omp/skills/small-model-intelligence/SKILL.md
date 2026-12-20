---
name: small-model-intelligence
description: Improve coding reliability with small, local, free-tier, or low-capability chat models. Use for small-model coding, agentic workflows, tool selection, planning, prompt optimization, task decomposition, context reduction, verification, and recovery.
---

# Small-Model Intelligence

## Operating contract

The harness supplies planning structure, memory, tools, and verification. Keep each model turn focused on one decision or action.

1. **Bound the task.** Identify the requested outcome, target files, non-goals, and observable acceptance checks. Break broad work into independent slices with explicit file ownership.
2. **Inspect before editing.** Read repository instructions, current git status, relevant symbols, and callers/consumers. Use `find` for code behavior, `grep` for literals, `read` for bounded context, and `ast_grep` for structural patterns.
3. **Choose the narrowest capable tool.** Prefer LSP rename/diagnostics and AST edits for semantic changes; use hashline for localized source edits. Use shell only for operations those tools cannot perform.
4. **Make one coherent change at a time.** Preserve existing behavior and interfaces. Do not comment out code, weaken tests, silently skip failures, or rewrite unrelated files to make a task appear complete.
5. **Verify immediately.** Inspect the diff after each edit. Run the smallest relevant test/check, then the required integration/build checks at the join. Report the exact command and result; never infer success from a missing error.
6. **Return evidence.** State changed paths, behavior changed, checks run, failures, and unresolved risks. Keep the output in the caller's requested schema.

## Delegation

- Use `small-model-worker` for bounded implementation tasks that benefit from a fast `@smol` worker.
- Delegate only independent slices. Give each worker explicit target files, non-goals, shared interfaces, and acceptance checks.
- Use isolated worktrees for concurrent edits or changes with meaningful rollback risk. Keep one integration owner; do not assign the same file to multiple workers.
- Let the stronger `@slow` role plan and review; let `@smol` handle bounded implementation. Do not ask a small model to independently design a large cross-cutting change when a stronger planning role is available.
- Use structured subagent output. Treat missing fields, invalid schema, unverified claims, and failed checks as incomplete work.

## Context and prompting

- Put the goal and output shape first. Use short, positive, executable instructions.
- Keep only constraints that code cannot enforce. Prefer validation, schemas, stop limits, and tool guards over repeated prompt rules.
- Use examples only when the output grammar is genuinely ambiguous. Do not use examples with distinctive project data that could be copied into a real change.
- Read `.omp/skills/system-prompts/small-models.md` before changing prompts consumed by models at or below 2B parameters.
- Read `.omp/skills/tool-prompt-optimization/SKILL.md` before pruning tool descriptions. Probe schema overlap, check history, and preserve defaults, failure conditions, routing rules, and incident-derived guardrails.

## Memory

- Recall project-scoped decisions and previously solved failures before repeating investigation.
- Save durable, verified project facts and reusable lessons; distinguish observed facts from assumptions.
- Do not store secrets, credentials, temporary state, speculative conclusions, or details that only apply to one unfinished task.
- Current source, tests, and user instructions override stale memory. Correct or invalidate memory that conflicts with current evidence.

## Completion gate

A task is complete only when the requested behavior exists, the relevant checks have actually run, the diff is scoped, and the result is reported honestly. If a check cannot run, name the exact missing prerequisite and leave the task explicitly unverified.
