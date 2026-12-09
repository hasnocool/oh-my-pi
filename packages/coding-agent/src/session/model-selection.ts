/**
 * filename: packages/coding-agent/src/session/model-selection.ts
 *
 * Conservative, deterministic ranking for configured retry candidates.
 * Explicit chain order remains the prior; historical observations only gain
 * influence after multiple candidates have accumulated enough evidence.
 */

import type { ModelHealthStats, ModelPerfStats, ModelValidationStats } from "./agent-storage";

export interface ModelSelectionCandidate {
	provider: string;
	id: string;
	/** Catalog pricing classification; absent/unknown is never treated as free. */
	pricingStatus?: "fixed" | "free" | "included" | "variable" | "unknown";
}

const DEFAULT_MINIMUM_REQUESTS = 5;
const MINIMUM_TOOL_SAMPLES = 3;

function clamp(value: number, minimum = 0, maximum = 1): number {
	return Math.max(minimum, Math.min(maximum, value));
}

function normalizedScores(
	values: Array<{ key: string; value: number | undefined }>,
	preferHigher: boolean,
): Map<string, number> {
	const known = values.filter((entry): entry is { key: string; value: number } =>
		entry.value !== undefined && Number.isFinite(entry.value),
	);
	if (known.length === 0) return new Map();
	const min = Math.min(...known.map(entry => entry.value));
	const max = Math.max(...known.map(entry => entry.value));
	if (max === min) return new Map(known.map(entry => [entry.key, 0.5]));
	return new Map(
		known.map(entry => [
			entry.key,
			preferHigher ? (entry.value - min) / (max - min) : (max - entry.value) / (max - min),
		]),
	);
}

/**
 * Reorders candidates using observed reliability, tool success, throughput and
 * TTFT. The input order is retained unless at least two candidates have the
 * minimum request sample count; low-confidence candidates remain anchored to
 * their configured position. This is ranking, not an availability guarantee.
 */
export function rankModelCandidates<T extends ModelSelectionCandidate>(
	candidates: readonly T[],
	performance: ReadonlyMap<string, ModelPerfStats>,
	health: ReadonlyMap<string, ModelHealthStats>,
	minimumRequests = DEFAULT_MINIMUM_REQUESTS,
	validationStats?: ReadonlyMap<string, ModelValidationStats>,
): T[] {
	if (candidates.length < 2) return [...candidates];

	const keys = candidates.map(candidate => `${candidate.provider}/${candidate.id}`);
	const wellSampled = keys.filter(key => (health.get(key)?.requests ?? 0) >= minimumRequests);
	if (wellSampled.length < 2) return [...candidates];

	const speedScores = normalizedScores(
		keys.map(key => {
			const tps = performance.get(key)?.tps;
			return { key, value: tps !== undefined && tps > 0 ? Math.log1p(tps) : undefined };
		}),
		true,
	);
	const latencyScores = normalizedScores(
		keys.map(key => {
			const ttft = performance.get(key)?.ttftMs;
			return { key, value: ttft !== null && ttft !== undefined && ttft > 0 ? ttft : undefined };
		}),
		false,
	);

	return candidates
		.map((candidate, index) => {
			const key = keys[index];
			const stats = health.get(key);
			const requests = stats?.requests ?? 0;
			const sampled = requests >= minimumRequests;
			const successRate = requests > 0 ? (stats?.successes ?? 0) / requests : 0.5;
			const toolCalls = stats?.toolCalls ?? 0;
			const toolSuccessRate =
				toolCalls >= MINIMUM_TOOL_SAMPLES ? (stats?.successfulToolCalls ?? 0) / toolCalls : 0.5;
			const rateLimitRate = requests > 0 ? (stats?.rateLimits ?? 0) / requests : 0;
			const overflowRate = requests > 0 ? (stats?.contextOverflows ?? 0) / requests : 0;
			const throughput = speedScores.get(key) ?? 0.5;
			const latency = latencyScores.get(key) ?? 0.5;

			const operationalScore = clamp(
				0.58 * successRate +
					0.18 * toolSuccessRate +
					0.14 * throughput +
					0.10 * latency -
					0.22 * rateLimitRate -
					0.12 * overflowRate,
			);
			// Deterministic tests/typechecks/lint/build runs are a separate signal
			// from HTTP success and tool-call success. Only blend them after three
			// observations; confidence rises gradually to avoid one test run
			// overwhelming the request history.
			const validation = validationStats?.get(key);
			const validationConfidence =
				(validation?.runs ?? 0) >= 3 ? clamp((validation?.runs ?? 0) / 10) : 0;
			const observedScore =
				operationalScore * (1 - 0.25 * validationConfidence) +
				(validation?.passRate ?? 0.5) * (0.25 * validationConfidence);
			const confidence = sampled ? clamp(requests / (minimumRequests * 4)) : 0;
			// Explicitly free models get first consideration. Paid, variable, or
			// unknown-price models carry a modest penalty until deterministic
			// validation history establishes that the free alternatives are weaker.
			const pricePenalty =
				candidate.pricingStatus === "free"
					? 0
					: candidate.pricingStatus === "included"
						? 0.025
						: 0.12 * (1 - validationConfidence);
			// A tiny stable prior preserves explicit chain order while evidence is sparse.
			const configuredOrderPrior = 0.5 + ((candidates.length - index) / candidates.length) * 0.005;
			return {
				candidate,
				index,
				score: confidence * observedScore + (1 - confidence) * configuredOrderPrior - pricePenalty * confidence,
			};
		})
		.sort((a, b) => b.score - a.score || a.index - b.index)
		.map(entry => entry.candidate);
}
