import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { RpcClosedError } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { THREAD_SERVICES } from "../../src/thread/services/index";
import {
	allowedSubagentWorkers,
	SubagentWorker,
	type SubagentWorkerOptions,
	SubagentWorkerPool,
	type SubagentWorkerPoolOptions,
} from "../../src/thread/subagent-worker";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function startWorker(options: SubagentWorkerOptions = {}): SubagentWorker {
	const worker = new SubagentWorker(options);
	cleanups.push(() => worker.terminate());
	return worker;
}

/** Resolves after a prewarm's spawn (setImmediate callbacks run in FIFO order). */
function nextImmediate(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Fake timers for the rest of the test (idle countdowns started from here on are driven by `vi`). */
function useFakeTimers(): void {
	vi.useFakeTimers();
	cleanups.push(() => vi.useRealTimers());
}

/** A pool of up to `maxWorkers`; `options` overrides the rest (e.g. `hostsOnMain: false` to place every run on a worker). */
function startPool(
	maxWorkers: number,
	options: Omit<SubagentWorkerPoolOptions, "maxWorkers"> = {},
): SubagentWorkerPool {
	const pool = new SubagentWorkerPool({ maxWorkers: () => maxWorkers, ...options });
	cleanups.push(() => pool.dispose());
	return pool;
}

/** A pool that places every run on a worker (test seam), so worker lifecycle tests need no concurrency. */
function workerOnlyPool(
	maxWorkers: number,
	options: Omit<SubagentWorkerPoolOptions, "maxWorkers"> = {},
): SubagentWorkerPool {
	return startPool(maxWorkers, { hostsOnMain: false, ...options });
}

/** A run placed on a worker; throws when the pool kept it on the main thread. */
async function leaseFrom(pool: SubagentWorkerPool): Promise<{ worker: SubagentWorker; release: () => void }> {
	const placement = await pool.acquire();
	const worker = placement.worker;
	if (!worker) throw new Error("the pool kept the run on the main thread");
	return { worker, release: () => placement.release() };
}

describe("SubagentWorker", () => {
	it("boots and answers a ping that round-trips through a sync call to main", async () => {
		const worker = startWorker();
		await worker.ready;
		expect(await worker.link.call("ping", 42)).toBe(42);
	});

	it("closes the link, rejects pending calls, and reports the exit once when the worker crashes", async () => {
		const serviceExits: string[] = [];
		const probe: ThreadService = {
			name: "test-probe",
			onWorkerExit: (_peer, reason) => {
				serviceExits.push(reason);
			},
		};
		const exits: string[] = [];
		const worker = startWorker({
			services: [...THREAD_SERVICES, probe],
			entry: new URL("../fixtures/subagent-crash-worker.ts", import.meta.url),
			onExit: (_worker, reason) => exits.push(reason),
		});
		await worker.ready;
		await expect(worker.link.call("ping", -1)).rejects.toBeInstanceOf(RpcClosedError);
		expect(worker.link.closed).toBe(true);
		expect(worker.alive).toBe(false);
		// The real worker's trailing `close` event arrives from another thread with no
		// observable signal; give it time to land, then assert it reported nothing more.
		await Bun.sleep(50);
		expect(exits).toHaveLength(1);
		expect(exits[0]).toContain("crashed");
		expect(serviceExits).toEqual(exits);
		await expect(worker.link.call("ping", 1)).rejects.toBeInstanceOf(RpcClosedError);
	});

	it("delivers records logged while the worker module evaluates to main's sinks, in order and tagged", async () => {
		const dir = TempDir.createSync("pi-early-log-");
		logger.setTransports({ console: false, file: path.join(dir.path(), "logs") });
		const events: logger.LogEvent[] = [];
		const unregister = logger.registerLogSink(event => {
			if (event.message.startsWith("early-log:")) events.push(event);
		});
		cleanups.push(() => {
			unregister();
			logger.setTransports({ file: true });
			void dir.remove();
		});
		const after = Promise.withResolvers<void>();
		const worker = startWorker({ entry: new URL("../fixtures/early-log-worker.ts", import.meta.url) });
		const unregisterAfter = logger.registerLogSink(event => {
			if (event.message === "early-log: after init") after.resolve();
		});
		cleanups.push(unregisterAfter);
		await worker.ready;
		await after.promise;
		expect(events.map(event => [event.message, event.context])).toEqual([
			["early-log: during evaluation", { phase: "evaluation", thread: worker.threadId }],
			["early-log: after init", { phase: "init", thread: worker.threadId }],
		]);
	});

	it("routes the worker realm's global fetch through PI_PROXY", async () => {
		using proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => new Response(`via ${request.url}`) });
		const saved = ["PI_PROXY", "NO_PROXY", "no_proxy"].map(name => [name, Bun.env[name]] as const);
		cleanups.push(() => {
			for (const [name, value] of saved) {
				if (value === undefined) delete Bun.env[name];
				else Bun.env[name] = value;
			}
		});
		// The worker reads the process environment when its entry evaluates.
		Bun.env.PI_PROXY = `http://127.0.0.1:${proxy.port}`;
		delete Bun.env.NO_PROXY;
		delete Bun.env.no_proxy;
		const probed = Promise.withResolvers<logger.LogEvent>();
		cleanups.push(
			logger.registerLogSink(event => {
				if (event.message.startsWith("proxy-probe:")) probed.resolve(event);
			}),
		);
		const worker = startWorker({ entry: new URL("../fixtures/proxy-probe-worker.ts", import.meta.url) });
		await worker.ready;
		const event = await probed.promise;
		expect([event.message, event.context?.body]).toEqual(["proxy-probe: done", "via http://proxied.invalid/probe"]);
	});
});

describe("allowedSubagentWorkers", () => {
	it("opens one worker per concurrent run until the configured cap", () => {
		const inFlight = [0, 1, 2, 3, 4, 8, 9];
		expect(inFlight.map(n => allowedSubagentWorkers(n, 4))).toEqual([0, 1, 2, 3, 4, 4, 4]);
		expect(inFlight.map(n => allowedSubagentWorkers(n, 1))).toEqual([0, 1, 1, 1, 1, 1, 1]);
		expect(inFlight.map(n => allowedSubagentWorkers(n, 0))).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0].slice(0, inFlight.length));
	});

	it("supports a higher runs-per-worker threshold when explicitly configured", () => {
		expect([1, 2, 3, 4, 5, 6, 9].map(n => allowedSubagentWorkers(n, 4, 3))).toEqual([
			0, 0, 1, 1, 1, 2, 3,
		]);
	});
});

describe("SubagentWorkerPool", () => {
	it("keeps each configured worker busy before sharing new runs across the least-loaded workers", async () => {
		const pool = workerOnlyPool(4);
		const placements = Array.from({ length: 8 }, () => pool.place());
		const workers = pool.workers();
		expect(placements.every(placement => placement.worker !== undefined)).toBe(true);
		expect(workers).toHaveLength(4);
		await Promise.all(workers.map(worker => worker.ready));
		expect(workers.map(worker => worker.runs)).toEqual([2, 2, 2, 2]);
		expect(pool.mainRuns).toBe(0);

		const extra = Array.from({ length: 4 }, () => pool.place());
		expect(extra.map(placement => placement.worker)).toEqual(workers);
		expect(workers.map(worker => worker.runs)).toEqual([3, 3, 3, 3]);
		expect(pool.runsInFlight).toBe(12);

		for (const placement of [...placements, ...extra]) placement.release();
		expect(pool.runsInFlight).toBe(0);
		expect(pool.workers()).toHaveLength(4);
	});

	it("counts main-thread runs that bypass placement toward the balance", () => {
		const pool = startPool(4);
		const ends = Array.from({ length: 8 }, () => pool.beginMainRun());
		const placed = pool.place();
		expect(placed.worker).toBeDefined();
		for (const end of ends) end();
		ends[0]?.();
		expect(pool.mainRuns).toBe(0);
		placed.release();
	});

	it("prewarms exactly the worker threads needed by imminent spawns", async () => {
		const pool = workerOnlyPool(4);
		pool.prewarm(4);
		await nextImmediate();
		const prewarmed = pool.workers();
		expect(prewarmed).toHaveLength(4);
		await Promise.all(prewarmed.map(worker => worker.ready));
		const placements = Array.from({ length: 4 }, () => pool.place());
		expect(placements.map(placement => placement.worker)).toEqual(prewarmed);
		for (const placement of placements) placement.release();
	});

	it("terminates every worker left without runs or resident sessions for idleMs, the last one included", async () => {
		// Threshold 1: two concurrent runs open two worker slots.
		const pool = workerOnlyPool(2, { idleMs: 1_000, threshold: 1 });
		const exits: Array<{ worker: SubagentWorker; reason: string }> = [];
		pool.onWorkerExit((worker, reason) => exits.push({ worker, reason }));
		const [a, b] = await Promise.all([leaseFrom(pool), leaseFrom(pool)]);
		expect(a.worker).not.toBe(b.worker);
		useFakeTimers();
		a.release();
		b.release();
		vi.advanceTimersByTime(999);
		expect(exits).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(exits.map(exit => exit.reason)).toEqual(["idle", "idle"]);
		expect(exits.every(exit => exit.worker.link.closed)).toBe(true);
		expect(pool.workers()).toEqual([]);
	});

	it("reuses a resident worker and only expires it after releasing the resident session", async () => {
		const pool = workerOnlyPool(2, { idleMs: 1_000 });
		const lease = await leaseFrom(pool);
		useFakeTimers();
		const resident = lease.worker.retain();
		lease.release();
		vi.advanceTimersByTime(10_000);
		expect(lease.worker.alive).toBe(true);
		const reused = await leaseFrom(pool);
		expect(reused.worker).toBe(lease.worker);
		reused.release();
		resident();
		vi.advanceTimersByTime(1_000);
		expect(lease.worker.exitReason).toBe("idle");
		expect(pool.workers()).toEqual([]);
	});

	it("fails a run whose worker dies at startup with that worker's own error", async () => {
		const pool = workerOnlyPool(1, {
			worker: { entry: new URL("../fixtures/subagent-fatal-worker.ts", import.meta.url) },
		});

		await expect(pool.acquire()).rejects.toThrow(
			/exited before ready: worker crashed: .*Cannot find module '\.\/gone'/s,
		);
		expect(pool.runsInFlight).toBe(0);
		expect(pool.workers()).toEqual([]);
	});

	it("restarts an idle worker's countdown on prewarm instead of starting another", async () => {
		const pool = workerOnlyPool(2, { idleMs: 1_000 });
		const lease = await leaseFrom(pool);
		const worker = lease.worker;
		useFakeTimers();
		lease.release();
		vi.advanceTimersByTime(600);
		pool.prewarm();
		vi.advanceTimersByTime(600);
		expect(worker.alive).toBe(true);
		expect(pool.workers()).toEqual([worker]);
		vi.advanceTimersByTime(400);
		expect(worker.exitReason).toBe("idle");
	});
});
