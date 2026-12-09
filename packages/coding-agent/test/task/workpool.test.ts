import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import type { AgentSession } from "../../src/session/agent-session";
import { WaitTool } from "../../src/tools/wait";
import type { CustomMessage } from "../../src/session/messages";
import * as executor from "../../src/task/executor";
import type {
	EffectiveSubagentPolicy,
	StructuredSubagentRequest,
	StructuredSubagentResult,
} from "../../src/task/structured-subagent";
import * as structured from "../../src/task/structured-subagent";
import type { AgentDefinition } from "../../src/task/types";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { WorkPool, WorkPoolRegistry } from "../../src/task/workpool";
import type { ToolSession } from "../../src/tools";

const AGENT: AgentDefinition = {
	name: "scout",
	description: "Test scout",
	systemPrompt: "Do the work.",
	source: "bundled",
};

const POLICY = {
	discovery: { agents: [AGENT], projectAgentsDir: null },
	agentName: "scout",
	agent: AGENT,
	effectiveAgent: AGENT,
	structured: true,
	schema: { schema: undefined, source: "none", mode: "permissive", outputSchemaOverridesAgent: false },
	planMode: false,
	isIsolated: false,
	mergeMode: "patch",
	applyChanges: true,
	enableLsp: false,
	enableIrc: true,
} satisfies EffectiveSubagentPolicy;

const managers = new Set<AsyncJobManager>();

function makeSession(
	cards: CustomMessage[] = [],
	concurrency = 2,
	freshAgents = false,
	deliveries?: Array<{ id: string; text: string }>,
	maxRunningJobs?: number,
): ToolSession {
	const manager = new AsyncJobManager({
		retentionMs: 0,
		...(maxRunningJobs !== undefined ? { maxRunningJobs } : {}),
	});
	if (deliveries) {
		manager.registerDeliverySink("Main", (id, text) => {
			deliveries.push({ id, text });
		});
	}
	managers.add(manager);
	const session = {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({
			"task.maxConcurrency": concurrency,
			"task.maxRuntimeMs": 0,
			"eval.workpool.freshAgents": freshAgents,
			"launch.enabled": false,
		}),
		asyncJobManager: manager,
		getAgentId: () => "Main",
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
	} satisfies ToolSession;
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		status: "idle",
		session: { emitIrcRelayObservation: (card: CustomMessage) => cards.push(card) } as unknown as AgentSession,
	});
	return session;
}

function singleResult(id: string, output = `done ${id}`): SingleResult {
	return {
		index: 0,
		id,
		agent: "scout",
		agentSource: "bundled",
		task: "pool batch",
		exitCode: 0,
		output,
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 1,
		requests: 1,
	};
}

function execution(id: string, output?: string): StructuredSubagentResult {
	return {
		result: singleResult(id, output),
		policy: POLICY,
		mergeSummary: "",
		changesApplied: null,
		artifactsDir: "/tmp",
		temporaryArtifacts: true,
	};
}

function markIdle(id: string): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		status: "idle",
		session: null,
	});
}

async function until(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 1_000; attempt++) {
		if (predicate()) return;
		await new Promise<void>(resolve => setImmediate(resolve));
	}
	throw new Error("condition did not become true");
}

function cardMode(card: CustomMessage): string | undefined {
	const details = card.details;
	if (!details || typeof details !== "object" || !("mode" in details)) return undefined;
	return typeof details.mode === "string" ? details.mode : undefined;
}

function pool(session: ToolSession, name = "review", model?: string): WorkPool {
	return new WorkPool(session, { name, policy: POLICY, model });
}

async function finishPool(session: ToolSession, workpool: WorkPool): Promise<void> {
	const job = session.asyncJobManager?.getJob(workpool.name);
	if (!job) throw new Error(`Missing pool job ${workpool.name}`);
	await job.promise;
}

/** Stub first turns: run `before` (e.g. await a gate), mark the worker idle, and succeed. */
function stubFirstTurns(before?: (id: string, request: StructuredSubagentRequest) => unknown) {
	return vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
		const id = request.identity?.id ?? "missing";
		await before?.(id, request);
		markIdle(id);
		return execution(id);
	});
}

/** Stub first turns that each wait on a per-worker gate, returned keyed by worker id. */
function gatedFirstTurns() {
	const gates = new Map<string, PromiseWithResolvers<void>>();
	const spy = stubFirstTurns(id => {
		const gate = Promise.withResolvers<void>();
		gates.set(id, gate);
		return gate.promise;
	});
	return { gates, spy };
}

/** Stub follow-up turns: run `before`, mark the worker idle, and return `result`. */
function stubFollowUps(before?: () => unknown, result = (id: string) => singleResult(id)) {
	return vi.spyOn(executor, "runSubagentFollowUpTurn").mockImplementation(async options => {
		await before?.();
		markIdle(options.id);
		return result(options.id);
	});
}

afterEach(async () => {
	for (const manager of managers) await manager.dispose();
	managers.clear();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	// The global lifecycle binds its registry at construction; drop it with the
	// registry so release() in later tests manages the current instance.
	AgentLifecycleManager.resetGlobalForTests();
	WorkPoolRegistry.resetForTests();
});

describe("WorkPool dispatch", () => {
	it("keeps queued work pool-wide and hands it to whichever pinned worker becomes idle", async () => {
		const cards: CustomMessage[] = [];
		const session = makeSession(cards);
		const { gates } = gatedFirstTurns();
		const followGates = new Map<string, PromiseWithResolvers<void>>();
		const followSpy = vi.spyOn(executor, "runSubagentFollowUpTurn").mockImplementation(async options => {
			const gate = Promise.withResolvers<void>();
			followGates.set(options.id, gate);
			await gate.promise;
			markIdle(options.id);
			return singleResult(options.id, "follow-up done");
		});
		const workpool = pool(session);

		expect(workpool.push(["one", "two", "three", "four"])).toEqual(["review#1", "review#2", "review#3", "review#4"]);
		await until(
			() => workpool.agents.length === 2 && workpool.items.slice(2).every(item => item.status === "queued"),
		);
		const [firstWorker, secondWorker] = workpool.agents.map(agent => agent.id);
		if (!firstWorker || !secondWorker) throw new Error("two workpool workers were not created");
		expect(workpool.agents.map(agent => agent.state)).toEqual(["running", "running"]);
		expect(workpool.items.map(item => item.status)).toEqual(["running", "running", "queued", "queued"]);
		expect(cards.map(cardMode)).toEqual(["spawned", "spawned", "queued", "queued"]);

		// The first idle session claims only its share. The remaining item stays
		// visible in the one pool queue for the second session to claim.
		gates.get(firstWorker)?.resolve();
		await until(() => followGates.has(firstWorker));
		expect(workpool.items[2]?.agentId).toBe(firstWorker);
		expect(workpool.items[3]?.status).toBe("queued");

		gates.get(secondWorker)?.resolve();
		await until(() => followGates.has(secondWorker));
		expect(workpool.items[3]?.agentId).toBe(secondWorker);
		expect(followSpy).toHaveBeenCalledTimes(2);
		expect(workpool.batches.map(batch => batch.items.map(item => item.id))).toEqual([
			["review#1"],
			["review#2"],
			["review#3"],
			["review#4"],
		]);

		followGates.get(firstWorker)?.resolve();
		followGates.get(secondWorker)?.resolve();
		await finishPool(session, workpool);
		expect(cards.map(cardMode)).toContain("completed");
	});

	it("admits work fairly across pools and reuses the owner's pinned idle session", async () => {
		const session = makeSession([], 2, false, undefined, 1);
		const { gates } = gatedFirstTurns();
		const follow = stubFollowUps();
		const alpha = pool(session, "alpha");
		const beta = pool(session, "beta");

		alpha.push(["alpha one", "alpha two"]);
		beta.push(["beta one"]);
		await until(() => gates.size === 1);
		expect(gates.has("alpha-1")).toBe(true);

		// The second alpha request is already queued at the root, but the
		// round-robin pool cursor admits beta before alpha can take another slot.
		gates.get("alpha-1")?.resolve();
		await until(() => gates.has("beta-1"));
		expect(gates.has("alpha-2")).toBe(false);

		gates.get("beta-1")?.resolve();
		await until(() => follow.mock.calls.length === 1);
		expect(follow.mock.calls[0]?.[0].id).toBe("alpha-1");
		await finishPool(session, alpha);
		await finishPool(session, beta);
		expect(alpha.items.map(item => item.status)).toEqual(["completed", "completed"]);
		expect(beta.items[0]?.status).toBe("completed");
	});

	it("hands a queued batch to a follow-up turn after the first turn settles", async () => {
		const session = makeSession([], 1);
		const first = Promise.withResolvers<void>();
		const follow = Promise.withResolvers<void>();
		stubFirstTurns(() => first.promise);
		const followSpy = stubFollowUps(
			() => follow.promise,
			id => singleResult(id, "second batch"),
		);
		const workpool = pool(session, "handoff");
		workpool.push(["first", "second"]);
		await until(() => workpool.items[1]?.status === "queued");
		first.resolve();
		await until(() => followSpy.mock.calls.length === 1);

		expect(workpool.batches.map(batch => batch.items.map(item => item.id))).toEqual([["handoff#1"], ["handoff#2"]]);
		const followUp = followSpy.mock.calls[0]?.[0];
		expect(followUp?.workPoolYieldItems).toEqual([{ id: "handoff#2", index: 1 }]);
		expect(followUp?.message).toContain("After EACH item");
		expect(followUp?.message).not.toContain("todo");
		follow.resolve();
		await finishPool(session, workpool);
	});

	it("cancels queued pool items while global capacity is unavailable without leaving waiters behind", async () => {
		const session = makeSession([], 2, false, undefined, 1);
		const manager = session.asyncJobManager!;
		const blocker = Promise.withResolvers<void>();
		const blockerId = manager.register(
			"task",
			"cancel-capacity-blocker",
			async () => {
				await blocker.promise;
				return "released";
			},
			{ id: "cancel-capacity-blocker", ownerId: "Main" },
		);
		const workpool = pool(session, "cancel-capacity");
		workpool.push(["one", "two"]);
		await until(() => workpool.items.every(item => item.status === "queued"));
		expect(workpool.agents).toHaveLength(0);

		expect(manager.cancel(workpool.name, { ownerId: "Main" })).toBe(true);
		await manager.getJob(workpool.name)!.promise;
		expect(workpool.closed).toBe(true);
		expect(workpool.items.map(item => item.status)).toEqual(["cancelled", "cancelled"]);
		expect(workpool.peek().pending).toBe(0);
		expect(workpool.agents).toHaveLength(0);

		// Releasing the unrelated blocker after cancellation must not resurrect
		// queued work or invoke a stale scheduler listener.
		blocker.resolve();
		await manager.getJob(blockerId)!.promise;
		expect(workpool.items.map(item => item.status)).toEqual(["cancelled", "cancelled"]);
	});

	it("keeps the global slot occupied until a cancelled active turn actually settles", async () => {
		const session = makeSession([], 2, false, undefined, 1);
		const manager = session.asyncJobManager!;
		const { gates } = gatedFirstTurns();
		stubFollowUps();
		const active = pool(session, "cancel-active");
		const waiting = pool(session, "waiting");

		active.push(["long-running"]);
		await until(() => gates.has("cancel-active-1"));
		waiting.push(["next"]);
		await until(() => waiting.items[0]?.status === "queued");

		// Cancelling the aggregate job propagates to the batch, but the mock
		// worker deliberately ignores abort until its in-flight turn unwinds.
		expect(manager.cancel(active.name, { ownerId: "Main" })).toBe(true);
		expect(manager.getJob("cancel-active-cancel-active-1-b1")?.status).toBe("cancelled");
		expect(manager.availableSlots).toBe(0);
		expect(waiting.agents).toHaveLength(0);

		gates.get("cancel-active-1")?.resolve();
		await until(() => gates.has("waiting-1"));
		expect(manager.availableSlots).toBe(0);
		gates.get("waiting-1")?.resolve();

		await finishPool(session, active);
		await finishPool(session, waiting);
		expect(active.closed).toBe(true);
		expect(waiting.items[0]?.status).toBe("completed");
	});

	it("returns an unstarted batch to the queue when another pool wins the final run slot", async () => {
		const session = makeSession([], 2);
		const manager = session.asyncJobManager!;
		const originalRegister = manager.register.bind(manager);
		let rejectFirstBatchRegistration = true;
		const registerSpy = vi.spyOn(manager, "register").mockImplementation((type, label, run, options) => {
			if (label.endsWith("-b1") && rejectFirstBatchRegistration) {
				rejectFirstBatchRegistration = false;
				throw new Error("Background job limit reached (1). Another worker acquired the final slot.");
			}
			return originalRegister(type, label, run, options);
		});
		const { gates } = gatedFirstTurns();
		stubFollowUps();
		const workpool = pool(session, "capacity-race");
		workpool.push(["one"]);

		// Simulate the cross-thread race between checking availableSlots and
		// registering the batch. The item must be re-queued and retried, not left
		// marked running with no backing job.
		await until(() => gates.size === 1);
		expect(rejectFirstBatchRegistration).toBe(false);
		expect(registerSpy.mock.calls.filter(([, label]) => label.endsWith("-b1"))).toHaveLength(2);
		expect(workpool.items[0]?.status).toBe("running");
		expect(workpool.batches).toHaveLength(1);

		const agentId = workpool.agents[0]?.id;
		if (!agentId) throw new Error("workpool agent was not retained for capacity retry");
		gates.get(agentId)?.resolve();
		await finishPool(session, workpool);
		expect(workpool.items[0]?.status).toBe("completed");
	});

	it("waits for a root-manager run slot and resumes queued work when any job settles", async () => {
		const session = makeSession([], 2, false, undefined, 1);
		const manager = session.asyncJobManager!;
		const blocker = Promise.withResolvers<void>();
		const blockerId = manager.register(
			"task",
			"capacity-blocker",
			async () => {
				await blocker.promise;
				return "released";
			},
			{ id: "capacity-blocker", ownerId: "Main" },
		);
		const { gates } = gatedFirstTurns();
		const follow = stubFollowUps();
		const workpool = pool(session, "capacity");
		workpool.push(["one", "two"]);

		// The aggregate workpool job may wait without a run slot, but no child
		// starts while the root manager is at its global running-job cap.
		await until(() => workpool.items.every(item => item.status === "queued"));
		expect(workpool.agents).toHaveLength(0);
		expect(manager.availableSlots).toBe(0);

		blocker.resolve();
		await manager.getJob(blockerId)!.promise;
		await until(() => gates.size === 1);
		expect(workpool.items.map(item => item.status)).toEqual(["running", "queued"]);

		const firstAgent = workpool.agents[0]?.id;
		if (!firstAgent) throw new Error("workpool did not start after the manager slot was released");
		gates.get(firstAgent)?.resolve();
		await until(() => follow.mock.calls.length === 1);
		await finishPool(session, workpool);

		expect(workpool.items.map(item => item.status)).toEqual(["completed", "completed"]);
		expect(workpool.batches).toHaveLength(2);
	});

	it("marks only the submitted error item failed after a mixed-result batch", async () => {
		const session = makeSession([], 1);
		const first = Promise.withResolvers<void>();
		stubFirstTurns(() => first.promise);
		const failed = { error: "review unavailable" };
		stubFollowUps(undefined, id => ({
			...singleResult(id, JSON.stringify({ "mixed#2": failed, "mixed#3": { ok: true } })),
			extractedToolData: {
				yield: [
					{ status: "success", type: ["mixed#2"], error: failed.error, data: failed },
					{ status: "success", type: ["mixed#3"], data: { ok: true }, complete: true },
				],
			},
		}));
		const workpool = pool(session, "mixed");
		workpool.push(["warmup"]);
		await until(() => workpool.agents[0]?.state === "running");
		workpool.push(["failed review", "independent review"]);
		await until(() => workpool.items.slice(1).every(item => item.status === "queued"));
		first.resolve();
		await finishPool(session, workpool);

		expect(workpool.batches[1]?.status).toBe("completed");
		expect(workpool.items.map(item => item.status)).toEqual(["completed", "failed", "completed"]);
		expect(workpool.batches[1]?.output).toContain("review unavailable");
	});

	it("tombstones the worker session when clearing the yield contract fails", async () => {
		const session = makeSession([], 1);
		let workerId = "";
		let disposed = false;
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			workerId = request.identity?.id ?? "missing";
			// Retained worker whose prompt rebuild throws after the runtime contract already flipped:
			// pool-local drop alone would leave it messageable with a stale keyed declaration.
			AgentRegistry.global().register({
				id: workerId,
				displayName: workerId,
				kind: "sub",
				status: "idle",
				session: {
					setWorkPoolYieldItems: async () => {
						throw new Error("prompt rebuild boom");
					},
					dispose: async () => {
						disposed = true;
					},
				} as unknown as AgentSession,
			});
			return execution(workerId);
		});
		const workpool = pool(session, "poison");
		workpool.push(["one"]);
		await finishPool(session, workpool);

		// The turn result survives, but the poisoned worker is gone locally and terminal in the registry,
		// so a later persisted-agent scan must not resurrect it as parked.
		expect(workpool.batches[0]?.status).toBe("completed");
		expect(workpool.agents.length).toBe(0);
		expect(disposed).toBe(true);
		expect(AgentRegistry.global().get(workerId)).toMatchObject({ status: "aborted", session: null });
	});

	it("dispatches globally queued work after a worker dies without stealing its session", async () => {
		const session = makeSession([], 2);
		const gates = new Map<string, PromiseWithResolvers<void>>();
		let firstId = "";
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			const id = request.identity?.id ?? "missing";
			firstId ||= id;
			const gate = Promise.withResolvers<void>();
			gates.set(id, gate);
			await gate.promise;
			// The first worker deliberately has no live registry session after its
			// turn. The other worker and replacement worker remain reusable.
			if (id !== firstId) markIdle(id);
			return execution(id);
		});
		stubFollowUps();
		const workpool = pool(session, "requeue");
		workpool.push(["one", "two", "three"]);
		await until(() => workpool.agents.length === 2 && workpool.items[2]?.status === "queued");

		gates.get(firstId)?.resolve();
		await until(
			() => workpool.items[2]?.status === "running" && workpool.items[2]?.agentId !== firstId,
		);
		expect(workpool.agents.some(agent => agent.id === firstId)).toBe(false);
		expect(gates.size).toBe(3);
		for (const gate of gates.values()) gate.resolve();
		await finishPool(session, workpool);
		expect(workpool.items.every(item => item.status === "completed")).toBe(true);
	});

	it("uses the pool name as the aggregate job id and label", async () => {
		const session = makeSession([], 1);
		stubFirstTurns();
		const manager = session.asyncJobManager!;
		const consume = vi.spyOn(manager, "consumeJobResults");
		const workpool = pool(session, "waiter");
		workpool.push(["one"]);
		expect(manager.getJob("waiter")).toMatchObject({ id: "waiter", label: "waiter" });

		const jobs = (await new WaitTool(session).execute("wait-workpool", {})).details?.jobs;
		expect(jobs?.map(job => [job.id, job.status])).toEqual([["waiter", "completed"]]);
		expect(workpool.peek().pending).toBe(0);
		expect(workpool.peek().batches).toHaveLength(1);
		expect(consume).toHaveBeenCalledWith([workpool.batches[0]!.jobId]);
	});

	it("auto-delivers one aggregate completion under the pool id", async () => {
		const deliveries: Array<{ id: string; text: string }> = [];
		const cards: CustomMessage[] = [];
		const session = makeSession(cards, 1, false, deliveries);
		stubFirstTurns();
		const workpool = pool(session, "aggregate");
		workpool.push(["one"]);
		await finishPool(session, workpool);
		await session.asyncJobManager?.drainDeliveries({ filter: { ownerId: "Main" } });

		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]?.id).toBe("aggregate");
		expect(deliveries[0]?.text).toContain("Pool `aggregate`");
		expect(cards.map(cardMode)).toContain("completed");
	});

	it("sends new work to the least context-loaded idle agent", async () => {
		const session = makeSession([], 3);
		const gates = new Map<string, PromiseWithResolvers<void>>();
		const load: Record<string, number> = { "loaded-1": 80, "loaded-2": 20, "loaded-3": 50 };
		stubFirstTurns((id, request) => {
			const gate = Promise.withResolvers<void>();
			gates.set(id, gate);
			request.onProgress?.({
				index: 0,
				id,
				agent: "scout",
				agentSource: "bundled",
				status: "running",
				task: request.assignment,
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				requests: 1,
				tokens: 1,
				contextTokens: load[id],
				contextWindow: 100,
				cost: 0,
				durationMs: 1,
			});
			return gate.promise;
		});
		stubFollowUps();
		const workpool = pool(session, "loaded");
		workpool.push(["one", "two", "three"]);
		await until(() => workpool.agents.length === 3);
		gates.get("loaded-1")?.resolve();
		gates.get("loaded-2")?.resolve();
		await until(() => workpool.agents.filter(agent => agent.state === "idle").length === 2);
		workpool.push(["four"]);
		await until(() => workpool.items[3]?.status !== "queued");
		expect(workpool.items[3]?.agentId).toBe("loaded-2");
		gates.get("loaded-3")?.resolve();
		await finishPool(session, workpool);
	});

	it("spawns a fresh agent per item when eval.workpool.freshAgents is enabled", async () => {
		const session = makeSession([], 1, true);
		const { gates, spy } = gatedFirstTurns();
		const followSpy = vi.spyOn(executor, "runSubagentFollowUpTurn");
		const workpool = pool(session, "fresh");
		workpool.push(["one", "two"]);
		await until(() => gates.size === 1);
		gates.get("fresh-1")?.resolve();
		await until(() => gates.size === 2);
		gates.get("fresh-2")?.resolve();
		await finishPool(session, workpool);

		expect(spy).toHaveBeenCalledTimes(2);
		expect(followSpy).not.toHaveBeenCalled();
		expect(workpool.batches.map(batch => batch.agentId)).toEqual(["fresh-1", "fresh-2"]);
		expect(workpool.batches.every(batch => batch.items.length === 1)).toBe(true);
		expect(workpool.status().freshAgents).toBe(true);
	});

	it("per-pool freshAgents overrides the setting for that pool only", async () => {
		const session = makeSession([], 1, false);
		const { gates, spy } = gatedFirstTurns();
		const followSpy = vi.spyOn(executor, "runSubagentFollowUpTurn");
		const fresh = new WorkPool(session, { name: "audit", policy: POLICY, freshAgents: true });
		const reuse = pool(session, "impl");
		expect(reuse.status().freshAgents).toBe(false);
		expect(
			new WorkPool(makeSession([], 1, true), { name: "pinned", policy: POLICY, freshAgents: false }).status()
				.freshAgents,
		).toBe(false);

		fresh.push(["one", "two"]);
		await until(() => gates.size === 1);
		gates.get("audit-1")?.resolve();
		await until(() => gates.size === 2);
		gates.get("audit-2")?.resolve();
		await finishPool(session, fresh);

		expect(spy).toHaveBeenCalledTimes(2);
		expect(followSpy).not.toHaveBeenCalled();
		expect(fresh.batches.map(batch => batch.agentId)).toEqual(["audit-1", "audit-2"]);
		expect(fresh.status().freshAgents).toBe(true);
	});

	it("close drops queued items but lets the in-flight turn finish", async () => {
		const session = makeSession([], 1);
		const first = Promise.withResolvers<void>();
		stubFirstTurns(() => first.promise);
		const workpool = pool(session, "closing");
		workpool.push(["running", "queued"]);
		await until(() => workpool.items[0]?.status === "running" && workpool.items[1]?.status === "queued");
		expect(workpool.close()).toEqual({ dropped: ["closing#2"] });
		expect(workpool.items[1]?.status).toBe("cancelled");
		first.resolve();
		await finishPool(session, workpool);
		expect(workpool.peek().pending).toBe(0);
	});
});

describe("WorkPool model selection", () => {
	const selected = "p/reviewer:high";

	it("forwards the pool model to every fresh worker", async () => {
		const session = makeSession([], 1, true);
		const initial = stubFirstTurns();
		const follow = vi.spyOn(executor, "runSubagentFollowUpTurn");
		const workpool = pool(session, "fresh-models", selected);
		workpool.push(["one", "two", "three"]);
		await finishPool(session, workpool);

		expect(initial.mock.calls.map(([request]) => [request.identity?.id, request.perCallModel])).toEqual([
			["fresh-models-1", selected],
			["fresh-models-2", selected],
			["fresh-models-3", selected],
		]);
		expect(follow).not.toHaveBeenCalled();
	});

	it("selects each worker on the first turn and reuses its session on subsequent turns", async () => {
		const session = makeSession([], 1);
		const first = Promise.withResolvers<void>();
		const initial = stubFirstTurns(() => first.promise);
		const follow = stubFollowUps();
		const workpool = pool(session, "models", selected);
		workpool.push(["one", "two"]);
		await until(() => workpool.items[1]?.status === "queued");
		first.resolve();
		await finishPool(session, workpool);

		expect(initial.mock.calls).toHaveLength(1);
		expect(initial.mock.calls[0]?.[0].perCallModel).toEqual(selected);
		expect(follow.mock.calls).toHaveLength(1);
		const followUp = follow.mock.calls[0]?.[0];
		expect(followUp?.id).toBe(initial.mock.calls[0]?.[0].identity?.id ?? "missing first turn id");
		expect((followUp as { perCallModel?: string } | undefined)?.perCallModel).toBeUndefined();
	});
});
