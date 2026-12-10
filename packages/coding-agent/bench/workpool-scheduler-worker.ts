/**
 * workpool-scheduler-worker.ts
 *
 * Minimal benchmark worker entry. It uses the production RPC handshake and
 * SubagentWorkerPool placement, but replaces model inference with timed async
 * work so worker scheduling can be measured without provider/network noise.
 */
import { MessagePort, parentPort } from "node:worker_threads";
import type { ExecutorOptions, SubagentRunRequest } from "../src/task/executor";
import type { SingleResult } from "../src/task/task-details";
import { isThreadId, setCurrentThreadId } from "../src/thread/identity";
import type { SubagentMainApi, SubagentWorkerApi, SubagentWorkerInit } from "../src/thread/protocol";
import { RpcLink, type RpcFrame, type RpcMethod } from "../src/thread/rpc";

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

type BenchWorkerApi = SubagentWorkerApi & {
	resetBenchMetrics: RpcMethod<[], void>;
};

const port = parentPort;
if (!port) throw new Error("workpool-scheduler-worker: parentPort is unavailable");

let frameHandler: ((frame: RpcFrame) => void) | undefined;
let workerId = "uninitialized";
let activeRuns = 0;
let busySince = 0;
let busyMs = 0;
let totalRuns = 0;
let maxConcurrentRuns = 0;
let nestedCalls = 0;
let nestedWaitMs = 0;

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

function isInit(value: unknown): value is SubagentWorkerInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "subagent-worker-init" &&
		isThreadId(Reflect.get(value, "threadId")) &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function reportSnapshot(id: string, producerId: string, startedAt: number, children: BenchReport[]): BenchReport {
	return {
		id,
		producerId,
		workerId,
		durationMs: performance.now() - startedAt,
		busyMs: busyMs + (activeRuns > 0 ? performance.now() - busySince : 0),
		totalRuns,
		maxConcurrentRuns,
		nestedCalls,
		nestedWaitMs,
		children,
	};
}

function parseChildReport(result: SingleResult): BenchReport {
	const parsed: unknown = JSON.parse(result.output);
	if (typeof parsed !== "object" || parsed === null || !("workerId" in parsed)) {
		throw new Error("workpool-scheduler-worker: nested task returned malformed benchmark output");
	}
	return parsed as BenchReport;
}

function resultFor(report: BenchReport): SingleResult {
	return {
		index: 0,
		id: report.id,
		agent: "bench-worker",
		agentSource: "bundled",
		task: report.id,
		exitCode: 0,
		output: JSON.stringify(report),
		stderr: "",
		truncated: false,
		durationMs: Math.round(report.durationMs),
		tokens: 0,
		requests: 0,
	};
}

async function runTask(request: SubagentRunRequest): Promise<SingleResult> {
	const options = request.options as unknown as BenchTaskOptions;
	const workerLink = mainLink;
	if (!workerLink) throw new Error("workpool-scheduler-worker: RPC link is not initialized");
	const startedAt = performance.now();
	if (activeRuns === 0) busySince = startedAt;
	activeRuns++;
	totalRuns++;
	maxConcurrentRuns = Math.max(maxConcurrentRuns, activeRuns);
	const children: BenchReport[] = [];
	try {
		await Bun.sleep(options.delayMs);
		for (let index = 0; index < options.nestedFanout && options.nestedDepth > 0; index++) {
			const childId = `${options.id}/child-${index + 1}`;
			const childOptions: BenchTaskOptions = {
				...options,
				id: childId,
				producerId: options.producerId,
				nestedDepth: options.nestedDepth - 1,
			};
			const childRequest: SubagentRunRequest = {
				options: childOptions as unknown as ExecutorOptions,
				rootThresholds: request.rootThresholds,
			};
			nestedCalls++;
			const waitStartedAt = performance.now();
			const childResult = await workerLink.call("runSubprocessFromWorker", childRequest);
			nestedWaitMs += performance.now() - waitStartedAt;
			children.push(parseChildReport(childResult));
		}
	} finally {
		activeRuns--;
		if (activeRuns === 0) busyMs += performance.now() - busySince;
	}
	return resultFor(reportSnapshot(options.id, options.producerId, startedAt, children));
}

let mainLink: RpcLink<BenchWorkerApi, SubagentMainApi> | undefined;

function start(init: SubagentWorkerInit): void {
	workerId = init.threadId;
	setCurrentThreadId(init.threadId);
	const workerLink = new RpcLink<BenchWorkerApi, SubagentMainApi>(
		{
			send: frame => port!.postMessage(frame),
			listen: handler => {
				frameHandler = handler;
				return () => {
					if (frameHandler === handler) frameHandler = undefined;
				};
			},
		},
		{
			name: `${init.threadId}↔main`,
			sync: { port: init.replyPort, counter: new Int32Array(init.counter) },
		},
	);
	mainLink = workerLink;
	workerLink.handle("boot", async () => {});
	workerLink.handle("ping", nonce => workerLink.callSync("ping", nonce));
	workerLink.handle("runSubprocess", runTask);
	workerLink.handle("resetBenchMetrics", () => {
		if (activeRuns !== 0) throw new Error("cannot reset benchmark metrics while worker tasks are active");
		busySince = 0;
		busyMs = 0;
		totalRuns = 0;
		maxConcurrentRuns = 0;
		nestedCalls = 0;
		nestedWaitMs = 0;
	});
	port.postMessage({ type: "subagent-worker-ready" });
}

function dispatch(value: unknown): void {
	if (workerId === "uninitialized") {
		if (!isInit(value)) throw new Error("workpool-scheduler-worker: expected init as first message");
		start(value);
		return;
	}
	if (!isFrame(value)) return;
	frameHandler?.(value);
}

port.on("message", dispatch);
