import { afterEach, describe, expect, it, vi } from "bun:test";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { harnessDir } from "./helpers/t-agent-session-7";

const MODEL_HEALTH_FLUSH_DELAY_MS = 60_000;

describe("AgentStorage model health telemetry", () => {
	const dbPath = () => harnessDir().join("model-health-agent.db");

	afterEach(() => {
		vi.useRealTimers();
		AgentStorage.close();
	});

	it("batches request and tool outcomes in the existing agent database", async () => {
		vi.useFakeTimers();
		const storage = await AgentStorage.open(dbPath());
		storage.recordModelOutcome("nvidia/nemotron-good", { success: true });
		storage.recordModelOutcome("nvidia/nemotron-good", { success: false, rateLimited: true });
		storage.recordModelOutcome("nvidia/nemotron-good", { success: false, contextOverflow: true });
		storage.recordModelToolOutcome("nvidia/nemotron-good", true);
		storage.recordModelToolOutcome("nvidia/nemotron-good", false);

		vi.advanceTimersByTime(MODEL_HEALTH_FLUSH_DELAY_MS);
		const health = (await storage.getModelHealth()).get("nvidia/nemotron-good");
		expect(health).toMatchObject({
			requests: 3,
			successes: 1,
			failures: 2,
			rateLimits: 1,
			contextOverflows: 1,
			toolCalls: 2,
			successfulToolCalls: 1,
			failedToolCalls: 1,
		});
		expect(health?.lastSuccessAtMs).toBeGreaterThan(0);
	});

	it("decays old reliability samples once a model exceeds the bounded history window", async () => {
		vi.useFakeTimers();
		const storage = await AgentStorage.open(dbPath());
		for (let index = 0; index < 300; index++) {
			storage.recordModelOutcome("nvidia/nemotron-decay", { success: true });
		}
		vi.advanceTimersByTime(MODEL_HEALTH_FLUSH_DELAY_MS);
		const health = (await storage.getModelHealth()).get("nvidia/nemotron-decay");
		expect(health?.requests).toBeLessThan(300);
		expect(health?.requests).toBeGreaterThan(0);
		expect(health?.successes).toBe(health?.requests);
	});

	it("persists cooldowns across storage reopen and expires them by timestamp", async () => {
		vi.useFakeTimers();
		const storage = await AgentStorage.open(dbPath());
		const expiresAt = Date.now() + 120_000;
		storage.setModelCooldown("nvidia/glm-flash", expiresAt);
		expect(await storage.getModelCooldown("nvidia/glm-flash")).toBe(expiresAt);

		// Reopening SQLite uses real timers for its retry/backoff helpers.
		vi.useRealTimers();
		AgentStorage.close();
		const reopened = await AgentStorage.open(dbPath());
		expect(await reopened.getModelCooldown("nvidia/glm-flash")).toBe(expiresAt);

		vi.useFakeTimers();
		vi.setSystemTime(expiresAt + 1);
		expect(await reopened.getModelCooldown("nvidia/glm-flash")).toBeUndefined();
		reopened.clearModelCooldown("nvidia/glm-flash");
		expect(await reopened.getModelCooldown("nvidia/glm-flash")).toBeUndefined();
	});
});
