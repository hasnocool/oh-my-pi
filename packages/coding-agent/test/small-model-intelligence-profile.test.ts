// small-model-intelligence-profile.test.ts
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	cfgAdvisorEnabled,
	cfgAdvisorMaxNotesPerUpdate,
	cfgAdvisorReviewInterval,
	cfgAdvisorReviewMode,
} from "../src/advisor/settings";
import { cfgAutolearnAutoContinue, cfgAutolearnEnabled } from "../src/autolearn/settings";
import { cfgEditMode } from "../src/edit/settings";
import { cfgEvalJs, cfgEvalPy, cfgPythonKernelMode } from "../src/eval/settings";
import { cfgMemoryBackend } from "../src/memory-backend/settings";
import {
	cfgMnemopiAutoRecall,
	cfgMnemopiAutoRetain,
	cfgMnemopiEnhancedRecall,
	cfgMnemopiInjectionTokenLimit,
	cfgMnemopiPolyphonicRecall,
	cfgMnemopiProactiveLinking,
	cfgMnemopiRecallLimit,
	cfgMnemopiScoping,
} from "../src/mnemopi/settings";
import {
	cfgTaskBatch,
	cfgTaskCompletionProbe,
	cfgTaskEager,
	cfgTaskEnableEffort,
	cfgTaskEnableLsp,
	cfgTaskIsolationApply,
	cfgTaskIsolationEnabled,
	cfgTaskIsolationMerge,
	cfgTaskMaxConcurrency,
	cfgTaskPrewalk,
	cfgTaskStructured,
	cfgTaskWorkerThreads,
} from "../src/task/settings";
import { cfgAstGrepEnabled } from "../src/tools/settings";
import { cfgTtsrBuiltinRules, cfgTtsrEnabled } from "../src/export/ttsr-settings";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
const profilePath = path.join(repoRoot, ".omp", "profiles", "small-model-intelligence.yml");

describe("Small-Model Intelligence profile", () => {
	it("loads the checked-in profile through the real read-only Settings overlay loader", async () => {
		using temp = TempDir.createSync("omp-small-model-intelligence-profile-");
		const previousConfigFiles = process.env.PI_CONFIG_FILES;
		delete process.env.PI_CONFIG_FILES;

		try {
			const settings = await Settings.loadReadOnly({
				cwd: repoRoot,
				agentDir: temp.path(),
				configFiles: [profilePath],
			});

			expect(settings.getConfigFiles()).toEqual([profilePath]);
			expect(settings.getModelRoles()).toMatchObject({
				plan: "@slow",
				task: "@slow",
				advisor: "@slow",
			});

			// Bind the profile's @slow aliases to one deterministic model and verify the
			// application's role resolver selects that model for each configured role.
			const slowModel = buildModel({
				id: "profile-slow-model",
				name: "Profile slow model",
				api: "openai-completions",
				provider: "profile-fixture",
				baseUrl: "https://profile-fixture.invalid",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 16_384,
				maxTokens: 2_048,
			});
			const roleSettings = settings.overlay({
				modelRoles: { ...settings.getModelRoles(), slow: "profile-fixture/profile-slow-model" },
			});
			for (const role of ["plan", "task", "advisor"]) {
				expect(resolveRoleChain(role, roleSettings, [slowModel]).map(candidate => candidate.model)).toEqual([
					slowModel,
				]);
			}

			expect(cfgAdvisorEnabled.get(settings)).toBe(true);
			expect(cfgAdvisorReviewMode.get(settings)).toBe("turn");
			expect(cfgAdvisorReviewInterval.get(settings)).toBe(1);
			expect(cfgAdvisorMaxNotesPerUpdate.get(settings)).toBe(3);

			expect(cfgTaskEager.get(settings)).toBe("always");
			expect(cfgTaskBatch.get(settings)).toBe(true);
			expect(cfgTaskStructured.get(settings)).toBe(true);
			expect(cfgTaskEnableEffort.get(settings)).toBe(true);
			expect(cfgTaskEnableLsp.get(settings)).toBe(true);
			expect(cfgTaskPrewalk.get(settings)).toBe(true);
			expect(cfgTaskCompletionProbe.get(settings)).toBe(true);
			expect(cfgTaskMaxConcurrency.get(settings)).toBe(4);
			expect(cfgTaskWorkerThreads.get(settings)).toBe(4);
			expect(cfgTaskIsolationEnabled.get(settings)).toBe(true);
			expect(cfgTaskIsolationApply.get(settings)).toBe(false);
			expect(cfgTaskIsolationMerge.get(settings)).toBe("patch");

			expect(cfgEditMode.get(settings)).toBe("hashline");
			expect(cfgAstGrepEnabled.get(settings)).toBe(true);
			expect(cfgTtsrEnabled.get(settings)).toBe(true);
			expect(cfgTtsrBuiltinRules.get(settings)).toBe(true);
			expect(cfgEvalPy.get(settings)).toBe(true);
			expect(cfgEvalJs.get(settings)).toBe(true);
			expect(cfgPythonKernelMode.get(settings)).toBe("session");

			expect(cfgMemoryBackend.get(settings)).toBe("mnemopi");
			expect(cfgMnemopiScoping.get(settings)).toBe("per-project");
			expect(cfgMnemopiAutoRecall.get(settings)).toBe(true);
			expect(cfgMnemopiAutoRetain.get(settings)).toBe(true);
			expect(cfgMnemopiRecallLimit.get(settings)).toBe(6);
			expect(cfgMnemopiInjectionTokenLimit.get(settings)).toBe(2000);
			expect(cfgMnemopiPolyphonicRecall.get(settings)).toBe(true);
			expect(cfgMnemopiEnhancedRecall.get(settings)).toBe(true);
			expect(cfgMnemopiProactiveLinking.get(settings)).toBe(true);

			expect(cfgAutolearnEnabled.get(settings)).toBe(true);
			expect(cfgAutolearnAutoContinue.get(settings)).toBe(false);
		} finally {
			if (previousConfigFiles === undefined) delete process.env.PI_CONFIG_FILES;
			else process.env.PI_CONFIG_FILES = previousConfigFiles;
		}
	});
});
