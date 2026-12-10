/**
 * workpool-scheduler.bench.ts
 *
 * Measures production SubagentWorkerPool placement using real Bun worker
 * threads. The paired worker fixture replaces model inference with timed async
 * work and submits awaited children through runSubprocessFromWorker, exercising
 * the same nested-placement route as production without provider/network noise.
 *
 * Metrics:
 * - throughput: completed root + nested tasks per wall-clock second
 * - busy/idle: union of active-task intervals on each worker (not CPU utilization)
 * - fairness: Jain's index for completed tasks per worker and per producer
 * - nested: child RPC count, completion count, and mean parent wait
 *
 * Run:
 *   bun packages/coding-agent/bench/workpool-scheduler.bench.ts
 *   bun packages/coding-agent/bench/workpool-scheduler.bench.ts --workers=1,2,4,8
 */

import * as os from "node:os";
import type { ExecutorOptions, SubagentRunRequest } from "../src/task/executor";
import type { SingleResult } from "../src/task/task-details";
import {
	SubagentWorkerPool,
	type SubagentWorkerPoolOptions,
} from "../src/thread/subagent-worker";
import { runSubprocessPlaced } from "../src/thread/executor-routing";
import type { SubagentMainApi, SubagentWorkerApi } from "../src/thread/protocol";
import type { RpcLink, RpcMethod } from "../src/thread/rpc";
import type { ThreadService } from "../src/thread/services";

interface BenchTaskOptions {
	id: string;
	producerId: string;
	delayMs: number;
	nestedDepth: number;
	nestedFanout: number;
}

interface BenchReport {
	id: string;
	producerId: string;
	workerId: string;
	durationMs: number;
	busyMs: number;
	totalRuns: number;
	maxConcurrentRuns: number;
	nestedCalls: number;
	nestedWaitMs: number;
	children: BenchReport[];
}

interface WorkerStats {
	workerId: string;
	busyMs: number;
	totalRuns: number;
	maxConcurrentRuns: number;
	nestedCalls: number;
	nestedWaitMs: number;
}

type BenchWorkerApi = SubagentWorkerApi & {
	resetBenchMetrics: RpcMethod<[], void>;
};
type BenchMainLink = RpcLink<SubagentMainApi, BenchWorkerApi>;

function numericArg(name: string, fallback: number): number {
	const value = process.argv.find(argument => argument.startsWith(`--${name}=`))?.split("=")[1];
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`--${name} must be a non-negative number`);
	return Math.floor(parsed);
}

function listArg(name: string, fallback: number[]): number[] {
	const value = process.argv.find(argument => argument.startsWith(`--${name}=`))?.split("=")[1];
	if (value === undefined) return fallback;
	const parsed = value.split(",").map(Number);
	if (parsed.length === 0 || parsed.some(item => !Number.isInteger(item) || item < 1)) {
		throw new Error(`--${name} must be a comma-separated list of positive integers`);
	}
	return [...new Set(parsed)];
}

function percentile(values: number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0;
}

function jainIndex(values: number[]): number {
	if (values.length === 0) return 1;
	const sum = values.reduce((total, value) => total + value, 0);
	const squares = values.reduce((total, value) => total + value * value, 0);
	return squares === 0 ? 1 : (sum * sum) / (values.length * squares);
}

function flattenReports(report: BenchReport, into: BenchReport[] = []): BenchReport[] {
	into.push(report);
	for (const child of report.children) flattenReports(child, into);
	return into;
}

function parseReport(result: SingleResult): BenchReport {
	const parsed: unknown = JSON.parse(result.output);
	if (typeof parsed !== "object" || parsed === null || !("workerId" in parsed) || !("children" in parsed)) {
		throw new Error(`Malformed benchmark result from ${result.id}`);
	}
	return parsed as BenchReport;
}

async function makeFallbackResult(options: ExecutorOptions): Promise<SingleResult> {
	const task = options as unknown as BenchTaskOptions;
	const report: BenchReport = {
		id: task.id,
		producerId: task.producerId,
		workerId: "main-fallback",
		durationMs: 0,
		busyMs: 0,
		totalRuns: 0,
		maxConcurrentRuns: 0,
		nestedCalls: 0,
		nestedWaitMs: 0,
		children: [],
	};
	return {
		index: 0,
		id: task.id,
		agent: "bench-worker",
		agentSource: "bundled",
		task: task.id,
		exitCode: 0,
		output: JSON.stringify(report),
		stderr: "",
		truncated: false,
		durationMs: 0,
		tokens: 0,
		requests: 0,
	};
}

async function waitForWorkers(pool: SubagentWorkerPool, expected: number): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (pool.workers().length < expected) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${expected} workers`);
		await Bun.sleep(2);
	}
	await Promise.all(pool.workers().map(worker => worker.ready));
}

async function resetWorkerMetrics(pool: SubagentWorkerPool): Promise<void> {
	await Promise.all(
		pool.workers().map(worker =>
			(worker.link as unknown as BenchMainLink).call("resetBenchMetrics"),
		),
	);
}

function expectedNestedTasks(rootTasks: BenchTaskOptions[]): number {
	let total = 0;
	for (const task of rootTasks) {
		let depth = task.nestedDepth;
		let level = task.nestedFanout;
		while (depth > 0) {
			total += level;
			level *= task.nestedFanout;
			depth--;
		}
	}
	return total;
}

async function runWorkerCount(config: {
	workerCount: number;
	rounds: number;
	producerCount: number;
	tasksPerProducer: number;
	delayMs: number;
	nestedEvery: number;
	nestedDepth: number;
	nestedFanout: number;
}): Promise<void> {
	const { workerCount, rounds, producerCount, tasksPerProducer, delayMs, nestedEvery, nestedDepth, nestedFanout } =
		config;
	let pool: SubagentWorkerPool;
	let nestedRpcCalls = 0;

	const benchExecutorService: ThreadService = {
		name: "workpool-scheduler-bench",
		installMain(peer) {
			peer.link.handle("runSubprocessFromWorker", (request: SubagentRunRequest) => {
				nestedRpcCalls++;
				return runSubprocessPlaced(pool, request.options, makeFallbackResult, request.rootThresholds);
			});
		},
	};

	const workerOptions: SubagentWorkerPoolOptions["worker"] = {
		entry: new URL("./workpool-scheduler-worker.ts", import.meta.url),
		services: [benchExecutorService],
	};
	pool = new SubagentWorkerPool({
		maxWorkers: () => workerCount,
		threshold: 1,
		hostsOnMain: false,
		idleMs: 300_000,
		worker: workerOptions,
	});

	try {
		const bootStartedAt = performance.now();
		pool.prewarm(workerCount);
		await waitForWorkers(pool, workerCount);
		const workerBootMs = performance.now() - bootStartedAt;
		const roundMetrics: Record<string, unknown>[] = [];

		for (let round = 1; round <= rounds; round++) {
			await resetWorkerMetrics(pool);
			nestedRpcCalls = 0;
			const rootTasks: BenchTaskOptions[] = [];
			for (let producer = 0; producer < producerCount; producer++) {
				for (let index = 0; index < tasksPerProducer; index++) {
					const taskNumber = index + 1;
					rootTasks.push({
						id: `r${round}-p${producer + 1}-t${taskNumber}`,
						producerId: `producer-${producer + 1}`,
						delayMs,
						nestedDepth: nestedEvery > 0 && taskNumber % nestedEvery === 0 ? nestedDepth : 0,
						nestedFanout,
					});
				}
			}

			const startedAt = performance.now();
			const rootResults = await Promise.all(
				rootTasks.map(task =>
					runSubprocessPlaced(
						pool,
						{ ...task } as unknown as ExecutorOptions,
						makeFallbackResult,
					),
				),
			);
			const wallMs = performance.now() - startedAt;
			const rootReports = rootResults.map(parseReport);
			const reports = rootReports.flatMap(report => flattenReports(report));
			const nestedCount = reports.length - rootReports.length;
			const expectedNested = expectedNestedTasks(rootTasks);
			if (nestedCount !== expectedNested || nestedRpcCalls !== expectedNested) {
				throw new Error(
					`Nested task mismatch at ${workerCount} workers: reports=${nestedCount}, rpc=${nestedRpcCalls}, ` +
						`expected=${expectedNested}`,
				);
			}

			const taskCountsByWorker = new Map(pool.workers().map(worker => [String(worker.threadId), 0] as const));
			const taskCountsByProducer = new Map(
				Array.from({ length: producerCount }, (_, index) => [`producer-${index + 1}`, 0] as const),
			);
			const statsByWorker = new Map<string, WorkerStats>();
			for (const report of reports) {
				taskCountsByWorker.set(report.workerId, (taskCountsByWorker.get(report.workerId) ?? 0) + 1);
				taskCountsByProducer.set(
					report.producerId,
					(taskCountsByProducer.get(report.producerId) ?? 0) + 1,
				);
				const current = statsByWorker.get(report.workerId);
				if (!current) {
					statsByWorker.set(report.workerId, {
						workerId: report.workerId,
						busyMs: report.busyMs,
						totalRuns: report.totalRuns,
						maxConcurrentRuns: report.maxConcurrentRuns,
						nestedCalls: report.nestedCalls,
						nestedWaitMs: report.nestedWaitMs,
					});
				} else {
					// Each result is a snapshot taken when that task completed. Merge
					// each cumulative counter independently so late snapshots with
					// different completion order cannot overwrite a larger value.
					current.busyMs = Math.max(current.busyMs, report.busyMs);
					current.totalRuns = Math.max(current.totalRuns, report.totalRuns);
					current.maxConcurrentRuns = Math.max(current.maxConcurrentRuns, report.maxConcurrentRuns);
					current.nestedCalls = Math.max(current.nestedCalls, report.nestedCalls);
					current.nestedWaitMs = Math.max(current.nestedWaitMs, report.nestedWaitMs);
				}
			}

			const workerStats = [...statsByWorker.values()];
			const totalBusyMs = workerStats.reduce((total, stat) => total + stat.busyMs, 0);
			const capacityMs = workerCount * wallMs;
			const idleMs = Math.max(0, capacityMs - totalBusyMs);
			const totalTasks = reports.length;
			const workerTaskCounts = [...taskCountsByWorker.values()];
			const producerTaskCounts = [...taskCountsByProducer.values()];
			const totalNestedWaitMs = workerStats.reduce((total, stat) => total + stat.nestedWaitMs, 0);
			const totalNestedCalls = workerStats.reduce((total, stat) => total + stat.nestedCalls, 0);
			const taskDurations = reports.map(report => report.durationMs);
			const metric = {
				workerCount,
				round,
				workerThreadsStarted: pool.workers().length,
				rootTasks: rootReports.length,
				nestedTasks: nestedCount,
				totalTasks,
				wallMs: Number(wallMs.toFixed(2)),
				throughputTasksPerSecond: Number((totalTasks / (wallMs / 1000)).toFixed(2)),
				workerBusyMs: Number(totalBusyMs.toFixed(2)),
				workerIdleMs: Number(idleMs.toFixed(2)),
				workerUtilizationPct: Number(((totalBusyMs / capacityMs) * 100).toFixed(2)),
				averageTaskLatencyMs: Number(
					(taskDurations.reduce((sum, value) => sum + value, 0) / taskDurations.length).toFixed(2),
				),
				p95TaskLatencyMs: Number(percentile(taskDurations, 0.95).toFixed(2)),
				workerFairnessJain: Number(jainIndex(workerTaskCounts).toFixed(4)),
				producerFairnessJain: Number(jainIndex(producerTaskCounts).toFixed(4)),
				workerTaskCounts: Object.fromEntries(taskCountsByWorker),
				producerTaskCounts: Object.fromEntries(taskCountsByProducer),
				maxConcurrentRunsOnOneWorker: Math.max(0, ...workerStats.map(stat => stat.maxConcurrentRuns)),
				averageNestedWaitMs: totalNestedCalls > 0 ? Number((totalNestedWaitMs / totalNestedCalls).toFixed(2)) : 0,
				nestedRpcCalls,
				workerBootMs: Number(workerBootMs.toFixed(2)),
			};
			roundMetrics.push(metric);
			console.log(`METRIC workpool-scheduler ${JSON.stringify(metric)}`);
		}

		const throughput = roundMetrics.map(metric => Number(metric.throughputTasksPerSecond));
		const utilization = roundMetrics.map(metric => Number(metric.workerUtilizationPct));
		console.log(
			`SUMMARY workers=${workerCount} ` +
				`throughput_median=${percentile(throughput, 0.5).toFixed(2)} tasks/s ` +
				`utilization_median=${percentile(utilization, 0.5).toFixed(2)}% rounds=${rounds}`,
		);
	} finally {
		pool.dispose();
	}
}

const workerCounts = listArg("workers", [1, 2, 4, 8]);
const rounds = numericArg("rounds", 3);
const producerCount = numericArg("producers", 4);
const tasksPerProducer = numericArg("tasks-per-producer", 8);
const delayMs = numericArg("delay-ms", 8);
const nestedEvery = numericArg("nested-every", 4);
const nestedDepth = numericArg("nested-depth", 2);
const nestedFanout = numericArg("nested-fanout", 1);

if (rounds < 1 || producerCount < 1 || tasksPerProducer < 1 || delayMs < 1) {
	throw new Error("rounds, producers, tasks-per-producer, and delay-ms must all be positive");
}

console.log(
	`ENV ${JSON.stringify({
		bun: Bun.version,
		platform: process.platform,
		architecture: process.arch,
		logicalCpus: os.cpus().length,
		workerCounts,
		rounds,
		producerCount,
		tasksPerProducer,
		delayMs,
		nestedEvery,
		nestedDepth,
		nestedFanout,
	})}`,
);

for (const workerCount of workerCounts) {
	await runWorkerCount({
		workerCount,
		rounds,
		producerCount,
		tasksPerProducer,
		delayMs,
		nestedEvery,
		nestedDepth,
		nestedFanout,
	});
}
