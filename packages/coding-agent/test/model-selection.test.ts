import { describe, expect, it } from "bun:test";
import type { ModelHealthStats, ModelPerfStats, ModelValidationStats } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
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

	it("uses deterministic validation pass rate as a separate quality signal", () => {
		const validation = new Map<string, ModelValidationStats>([
			["nvidia/slow-unreliable", { runs: 10, passes: 2, failures: 8, passRate: 0.2, byKind: {
				test: { runs: 10, passes: 2, failures: 8, lastRunAtMs: 10 },
				typecheck: { runs: 0, passes: 0, failures: 0, lastRunAtMs: null },
				lint: { runs: 0, passes: 0, failures: 0, lastRunAtMs: null },
				build: { runs: 0, passes: 0, failures: 0, lastRunAtMs: null },
			} }],
			["nvidia/fast-reliable", { runs: 10, passes: 10, failures: 0, passRate: 1, byKind: {
				test: { runs: 10, passes: 10, failures: 0, lastRunAtMs: 10 },
				typecheck: { runs: 0, passes: 0, failures: 0, lastRunAtMs: null },
				lint: { runs: 0, passes: 0, failures: 0, lastRunAtMs: null },
				build: { runs: 0, passes: 0, failures: 0, lastRunAtMs: null },
			} }],
		]);
		const qualityCandidates = [
			{ ...candidates[0]!, pricingStatus: "free" as const },
			{ ...candidates[1]!, pricingStatus: "fixed" as const },
		];
		const ranked = rankModelCandidates(qualityCandidates, performance, health, 5, validation);
		expect(ranked.map(candidate => candidate.id)).toEqual(["fast-reliable", "slow-unreliable"]);
	});

	it("prefers an explicitly free model until a paid model has demonstrated better task quality", () => {
		const qualityCandidates = [
			{ ...candidates[0]!, pricingStatus: "free" as const },
			{ ...candidates[1]!, pricingStatus: "fixed" as const },
		];
		const ranked = rankModelCandidates(qualityCandidates, performance, health, 5, undefined, true);
		expect(ranked.map(candidate => candidate.id)).toEqual(["slow-unreliable", "fast-reliable"]);
	});

	it("prefers explicitly free candidates before either has request samples", () => {
		const qualityCandidates = [
			{ ...candidates[1]!, pricingStatus: "fixed" as const },
			{ ...candidates[0]!, pricingStatus: "free" as const },
		];
		const ranked = rankModelCandidates(qualityCandidates, new Map(), new Map(), 5, undefined, true);
		expect(ranked.map(candidate => candidate.id)).toEqual(["slow-unreliable", "fast-reliable"]);
	});
	it("allows a paid model to outrank a free model after repeated free validation failures", () => {
		const qualityCandidates = [
			{ ...candidates[0]!, pricingStatus: "free" as const },
			{ ...candidates[1]!, pricingStatus: "fixed" as const },
		];
		const failedFreeValidation = new Map<string, ModelValidationStats>([
			["nvidia/slow-unreliable", {
				runs: 5, passes: 0, failures: 5, passRate: 0,
				byKind: {
					test: { runs: 5, passes: 0, failures: 5, lastRunAtMs: 10 },
					typecheck: { runs: 0, passes: 0, failures: 0, lastRunAtMs: null },
					lint: { runs: 0, passes: 0, failures: 0, lastRunAtMs: null },
					build: { runs: 0, passes: 0, failures: 0, lastRunAtMs: null },
				},
			}],
		]);
		const ranked = rankModelCandidates(qualityCandidates, new Map(), new Map(), 5, failedFreeValidation, true);
		expect(ranked.map(candidate => candidate.id)).toEqual(["fast-reliable", "slow-unreliable"]);
	});

	it("does not mutate the configured candidate array", () => {
		const original = candidates.map(candidate => candidate.id);
		rankModelCandidates(candidates, performance, health);
		expect(candidates.map(candidate => candidate.id)).toEqual(original);
	});
});
