/**
 * Subagent run, follow-up turn, and cold-revive entry points across worker links.
 *
 * Worker side: serves main's routed `runSubprocess`, follow-up turns of sessions homed
 * here, and cold revives. Main side: routes follow-up turns to their home workers and
 * worker-originated new runs through the process-wide placement policy.
 */
import { runFollowUpTurnOnThisThread, runSubagentFollowUpTurn, runSubagentRunRequest } from "../../task/executor";
import { invalidateRemoteAuthAvailability } from "./auth-remote";
import { runSubprocessPlaced, setWorkerMainLink } from "../executor-routing";
import { subagentWorkerPool } from "../subagent-worker";
import type { ThreadService } from "../services";

/** Subagent run, follow-up turn, and cold-revive entry points across worker links; see the module doc. */
export const executorThreadService: ThreadService = {
	name: "executor",

	installMain(peer) {
		// A worker routes follow-ups of sessions homed elsewhere through main.
		peer.link.handle("runFollowUpTurn", options => runSubagentFollowUpTurn(options));
		// New runs from every worker re-enter the same process-wide placement policy.
		// The resulting child session is homed on its selected worker; follow-ups still
		// return to that worker through runFollowUpTurnOnHome.
		peer.link.handle("runSubprocessFromWorker", request => {
			const runHere = (options: typeof request.options) => runSubagentRunRequest({ ...request, options });
			const pool = request.options.settings ? subagentWorkerPool(request.options.settings) : undefined;
			// When worker mode has been disabled since the parent was placed, keep
			// this child on its calling worker instead of moving it to main.
			return pool
				? runSubprocessPlaced(pool, request.options, runHere, request.rootThresholds)
				: peer.link.call("runSubprocess", request);
		});
	},

	installWorker(link) {
		setWorkerMainLink(link);
		link.handle("runSubprocess", request => {
			// Main may have changed key overrides (e.g. `--api-key` on a session switch) since the last run here.
			const storage = request.options.modelRegistry?.authStorage ?? request.options.authStorage;
			if (storage) invalidateRemoteAuthAvailability(storage);
			return runSubagentRunRequest(request);
		});
		// Main resolved the home already; running here never bounces the turn back.
		link.handle("runFollowUpTurn", options => runFollowUpTurnOnThisThread(options));
		link.handle("revivePersisted", async (spec, expected) => {
			const { revivePersistedSubagent } = await import("../../task/persisted-revive");
			return revivePersistedSubagent(spec, expected);
		});
	},
};
