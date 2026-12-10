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
	freeFirst = false,
): T[] {
	if (candidates.length < 2) return [...candidates];

	const keys = candidates.map(candidate => `${candidate.provider}/${candidate.id}`);
	const wellSampled = keys.filter(key => (health.get(key)?.requests ?? 0) >= minimumRequests);
	const validationMeasured = keys.some(key => (validationStats?.get(key)?.runs ?? 0) >= 3);
	// Performance-only NVIDIA ranking retains its conservative sample threshold.
	// Free-first mode can still rank catalog price tiers immediately, and any
	// mode can use deterministic task-quality evidence once it has samples.
	if (wellSampled.length < 2 && !validationMeasured && !freeFirst) return [...candidates];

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
			const validation = validationStats?.get(key);
			const validationReady = (validation?.runs ?? 0) >= 3;
			const validationPassRate = validation?.passRate ?? 0.5;
			const confidence = sampled ? clamp(requests / (minimumRequests * 4)) : 0;
			const configuredOrderPrior = 0.5 + ((candidates.length - index) / candidates.length) * 0.005;
			const score = confidence * operationalScore + (1 - confidence) * configuredOrderPrior;
			const priceTier =
				candidate.pricingStatus === "free" ? 0 : candidate.pricingStatus === "included" ? 1 : 2;
			const validationPricePenalty = priceTier === 0 ? 0 : priceTier === 1 ? 0.015 : 0.05;
			return {
				candidate,
				index,
				score,
				priceTier,
				validationReady,
				qualityScore: validationPassRate - validationPricePenalty,
			};
		})
		.sort((a, b) => {
			// Response speed/reliability never proves intelligence. A candidate
			// with no validation history starts at a neutral 50% quality prior.
			// Once any candidate has >=3 validator observations, a materially
			// stronger measured alternative may win even when its tier costs more:
			// this is how repeated free-model test failures can justify paid
			// escalation without rewarding an unmeasured paid model by default.
			if (a.validationReady || b.validationReady) {
				const qualityDelta = b.qualityScore - a.qualityScore;
				if (Math.abs(qualityDelta) >= 0.025) return qualityDelta;
			}
			// Free-first is an explicit routing policy, separate from the older
			// performance-only NVIDIA ranker. Preserve the configured order for
			// same-tier candidates until their operational samples are sufficient.
			if (freeFirst && a.priceTier !== b.priceTier) return a.priceTier - b.priceTier;
			return b.score - a.score || a.index - b.index;
		})
		.map(entry => entry.candidate);
}
