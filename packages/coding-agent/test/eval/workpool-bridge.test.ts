import { afterEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { runEvalWorkpool } from "../../src/eval/workpool-bridge";
import { AgentRegistry } from "../../src/registry/agent-registry";
import * as discovery from "../../src/task/discovery";
import * as structured from "../../src/task/structured-subagent";
import * as executor from "../../src/task/executor";
import type { AgentDefinition } from "../../src/task/types";
import { WorkPoolRegistry } from "../../src/task/workpool";
import type { ToolSession } from "../../src/tools";

const SCOUT: AgentDefinition = {
	name: "scout",
	description: "Test scout",
	systemPrompt: "Inspect things.",
	source: "bundled",
};

const managers = new Set<AsyncJobManager>();

async function waitForCondition(predicate: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
		await new Promise(resolve => setTimeout(resolve, 2));
	}
}

function makeSession(settings: Record<string, unknown> = {}): ToolSession {
	const manager = new AsyncJobManager({ retentionMs: 0 });
	managers.add(manager);
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({
			"task.maxConcurrency": 2,
			"task.maxRecursionDepth": 2,
			"task.isolation.enabled": false,
			"task.enableLsp": false,
			...settings,
		}),
		asyncJobManager: manager,
		getAgentId: () => "Main",
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
	};
}

afterEach(async () => {
	for (const manager of managers) await manager.dispose();
	managers.clear();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	WorkPoolRegistry.resetForTests();
});

describe("runEvalWorkpool", () => {
	it.each([
		[null, "arguments must be an object"],
		[{}, "requires an op"],
		[{ op: "create", agent: 4 }, "agent must be a non-empty string"],
		[{ op: "status", name: "" }, "requires a non-empty name"],
		[{ op: "status", name: "missing" }, 'unknown workpool "missing"'],
	])("rejects %j", async (args, error) => {
		await expect(runEvalWorkpool(args, { session: makeSession() })).rejects.toThrow(error);
	});

	it("creates unique default names and validates push and peek arguments", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const session = makeSession();
		const events: Array<Record<string, unknown>> = [];
		const first = await runEvalWorkpool(
			{ op: "create", agent: "scout" },
			{ session, emitStatus: event => events.push(event) },
		);
		const second = await runEvalWorkpool({ op: "create", agent: "scout" }, { session });
		expect(first).toEqual({ name: "scout-pool", agent: "scout", limit: 2 });
		expect(second).toEqual({ name: "scout-pool-2", agent: "scout", limit: 2 });
		expect(events).toEqual([{ op: "workpool", action: "create", pool: "scout-pool", count: 2 }]);
		await expect(runEvalWorkpool({ op: "push", name: "scout-pool", items: ["ok", 1] }, { session })).rejects.toThrow(
			"items string array",
		);
		expect(await runEvalWorkpool({ op: "peek", name: "scout-pool" }, { session })).toEqual({
			batches: [],
			pending: 0,
		});
		await expect(runEvalWorkpool({ op: "wait", name: "scout-pool" }, { session })).rejects.toThrow(
			'unknown workpool operation "wait"',
		);
	});
});

describe("workpool shared queue", () => {
	it("lets each idle agent claim pending work from the shared queue", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const session = makeSession({ "task.maxConcurrency": 2 });
		await runEvalWorkpool(
			{ op: "create", name: "shared-queue", agent: "scout", freshAgents: false },
			{ session },
		);
		const pool = WorkPoolRegistry.global().get("Main", "shared-queue");
		if (!pool) throw new Error("workpool was not registered");

		let nextAgent = 0;
		vi.spyOn(structured, "reserveStructuredSubagentId").mockImplementation(async () => `PoolWorker${++nextAgent}`);
		const makeResult = (id: string) => ({
			index: 0,
			id,
			agent: "scout",
			agentSource: "bundled",
			task: "shared queue test",
			exitCode: 0,
			output: "ok",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 0,
		}) as never;

		const firstRuns: Array<{ id: string; finish: () => void }> = [];
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			const id = request.identity?.id;
			if (!id) throw new Error("workpool did not reserve an agent id");
			const pending = Promise.withResolvers<unknown>();
			firstRuns.push({ id, finish: () => pending.resolve({ result: makeResult(id) }) });
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				parentId: "Main",
				parentSessionKey: "workpool-test",
				status: "idle",
				session: { setWorkPoolYieldItems: async () => {} },
			} as never);
			return (await pending.promise) as never;
		});

		const followUps: Array<{ id: string; finish: () => void }> = [];
		vi.spyOn(executor, "runSubagentFollowUpTurn").mockImplementation(async options => {
			const pending = Promise.withResolvers<unknown>();
			followUps.push({ id: options.id, finish: () => pending.resolve(makeResult(options.id)) });
			return (await pending.promise) as never;
		});

		await runEvalWorkpool(
			{ op: "push", name: "shared-queue", items: ["one", "two", "three", "four", "five"] },
			{ session },
		);
		await waitForCondition(() => firstRuns.length === 2, "two initial worker turns");
		const first = firstRuns[0]!;
		const second = firstRuns[1]!;

		// The first finisher can claim only its share; the remaining item stays available
		// for the second pinned session even though both agents were started together.
		first.finish();
		await waitForCondition(() => followUps.length === 1, "first agent to steal a shared batch");
		expect(followUps[0]?.id).toBe(first.id);
		expect(pool.batches[2]?.items).toHaveLength(2);

		second.finish();
		await waitForCondition(() => followUps.length === 2, "second idle agent to claim remaining work");
		expect(followUps[1]?.id).toBe(second.id);
		expect(pool.batches[3]?.items).toHaveLength(1);

		followUps[0]!.finish();
		followUps[1]!.finish();
		await waitForCondition(() => pool.status().items.queued === 0 && pool.status().items.running === 0, "pool drain");
		expect(pool.status().items.completed).toBe(5);
	});

	it("cancels only unstarted shared-queue items when the pool closes", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const session = makeSession({ "task.maxConcurrency": 1 });
		await runEvalWorkpool(
			{ op: "create", name: "cancel-queue", agent: "scout", freshAgents: false },
			{ session },
		);
		const pool = WorkPoolRegistry.global().get("Main", "cancel-queue");
		if (!pool) throw new Error("workpool was not registered");

		vi.spyOn(structured, "reserveStructuredSubagentId").mockResolvedValue("PoolWorkerCancel");
		const started = Promise.withResolvers<void>();
		const running = Promise.withResolvers<unknown>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			const id = request.identity?.id;
			if (!id) throw new Error("workpool did not reserve an agent id");
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				parentId: "Main",
				parentSessionKey: "workpool-test",
				status: "idle",
				session: { setWorkPoolYieldItems: async () => {} },
			} as never);
			started.resolve();
			return (await running.promise) as never;
		});

		await runEvalWorkpool(
			{ op: "push", name: "cancel-queue", items: ["active", "queued-a", "queued-b"] },
			{ session },
		);
		await started.promise;
		expect(pool.status().items.running).toBe(1);
		expect(pool.status().items.queued).toBe(2);
		expect(pool.close().dropped).toHaveLength(2);
		expect(pool.status().items.cancelled).toBe(2);

		running.resolve({
			result: {
				index: 0,
				id: "PoolWorkerCancel",
				agent: "scout",
				agentSource: "bundled",
				task: "active",
				exitCode: 0,
				output: "ok",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 0,
			},
		});
		await waitForCondition(() => pool.status().items.running === 0, "active batch to finish after close");
		expect(pool.status().items.completed).toBe(1);
		expect(pool.status().items.cancelled).toBe(2);
	});
});

describe("workpool model validation", () => {
	it("eval mode admits an approved pinned worker and rejects an unapproved model before creating a pool", async () => {
		const approved = createMockModel();
		const unapproved = createMockModel({ id: "unapproved" });
		// A project agent's frontmatter never grants its own model.
		const agent: AgentDefinition = { ...SCOUT, source: "project", model: ["mock/unapproved"] };
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		const session = Object.assign(
			makeSession({ "task.perCallModel": "eval", modelRoles: { review: "mock/mock-model" } }),
			{ modelRegistry: { getAll: () => [approved, unapproved], getAvailable: () => [approved, unapproved] } },
		);
		await expect(
			runEvalWorkpool({ op: "create", name: "denied", agent: "scout", model: "mock/unapproved" }, { session }),
		).rejects.toThrow(/not approved/);
		expect(WorkPoolRegistry.global().get("Main", "denied")).toBeUndefined();
		await expect(
			runEvalWorkpool({ op: "create", name: "approved", agent: "scout", model: "mock/mock-model" }, { session }),
		).resolves.toEqual({ name: "approved", agent: "scout", limit: 2 });
	});

	it.each([
		// The gate wins over the selector check, so an invalid selector still reports the disabled gate.
		{ mode: "off", reason: /task\.perCallModel: off/ },
		{ mode: "on", reason: /invalid `model` value/ },
	])("rejects @smol under $mode before registering a pool", async ({ mode, reason }) => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const session = makeSession({ "task.perCallModel": mode });
		await expect(
			runEvalWorkpool({ op: "create", name: "invalid", agent: "scout", model: "@smol" }, { session }),
		).rejects.toThrow(reason);
		expect(WorkPoolRegistry.global().get("Main", "invalid")).toBeUndefined();
	});

	// Losing the selector between bridge and pool would silently run workers on the agent's own model.
	it.each([
		// The gate stays off: no per-call route may reach the pool or its workers.
		{ name: "drops a blank model", settings: { "task.perCallModel": "off" }, model: "", expected: undefined },
		{ name: "drops a whitespace model", settings: { "task.perCallModel": "off" }, model: "   ", expected: undefined },
		{
			name: "hands the pool selector to workers",
			settings: { "task.perCallModel": "eval", modelRoles: { smol: "p/small" } },
			model: "p/small",
			expected: "p/small",
		},
	])("$name", async ({ settings, model, expected }) => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const requested = Promise.withResolvers<unknown>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			requested.resolve(request.perCallModel);
			throw new Error("stop after dispatch");
		});
		const session = makeSession(settings);
		await runEvalWorkpool({ op: "create", name: "picked", agent: "scout", model }, { session });
		await runEvalWorkpool({ op: "push", name: "picked", items: ["one"] }, { session });
		expect(await requested.promise).toEqual(expected);
	});
});
