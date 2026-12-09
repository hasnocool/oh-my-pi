import { describe, expect, it } from "bun:test";
import type { ModelHealthStats, ModelPerfStats } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { rankModelCandidates } from "@oh-my-pi/pi-coding-agent/session/model-selection";

const candidates = [
	{ provider: "nvidia", id: "slow-unreliable" },
	{ provider: "nvidia", id: "fast-reliable" },
	{ provider: "nvidia", id: "not-yet-measured" },
];

const health = new Map<string, ModelHealthStats>([
	[
		"nvidia/slow-unreliable",
		{
			requests: 20,
			successes: 10,
			failures: 10,
			rateLimits: 6,
			contextOverflows: 2,
			toolCalls: 10,
			successfulToolCalls: 5,
			failedToolCalls: 5,
			lastSuccessAtMs: 1,
			cooldownUntilMs: null,
		},
	],
	[
		"nvidia/fast-reliable",
		{
			requests: 20,
			successes: 19,
			failures: 1,
			rateLimits: 0,
			contextOverflows: 0,
			toolCalls: 10,
			successfulToolCalls: 10,
			failedToolCalls: 0,
			lastSuccessAtMs: 2,
			cooldownUntilMs: null,
		},
	],
]);

const performance = new Map<string, ModelPerfStats>([
	["nvidia/slow-unreliable", { samples: 20, tps: 25, ttftMs: 1800 }],
	["nvidia/fast-reliable", { samples: 20, tps: 100, ttftMs: 300 }],
]);

describe("performance-aware model candidate ranking", () => {
	it("keeps the explicit fallback order when there is insufficient evidence", () => {
		expect(rankModelCandidates(candidates, new Map(), new Map())).toEqual(candidates);
		expect(
			rankModelCandidates(
				candidates,
				performance,
				new Map([["nvidia/fast-reliable", health.get("nvidia/fast-reliable")!]]),
			),
		).toEqual(candidates);
	});

	it("promotes a reliable model when at least two candidates have sufficient observations", () => {
		const ranked = rankModelCandidates(candidates, performance, health);
		expect(ranked.map(candidate => candidate.id)).toEqual([
			"fast-reliable",
			"not-yet-measured",
			"slow-unreliable",
		]);
	});

	it("does not mutate the configured candidate array", () => {
		const original = candidates.map(candidate => candidate.id);
		rankModelCandidates(candidates, performance, health);
		expect(candidates.map(candidate => candidate.id)).toEqual(original);
	});
});
