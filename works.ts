// The machine rule for a paired computer's agents: whether a caller's answers in a workspace give them Work on it. What
// `AlwaysOnTargets` admits by, and what the server's channels follow for each agent's ticket.

import type { Caller } from "@earendil-works/pi-roam/v1";
import type { givesTo } from "@earendil-works/pi-roam/v1/server";
import { machineAvailable } from "@earendil-works/pi-roam/v1/server/environments";
import { AlwaysOnMachine } from "./contract.ts";

/** Whether `answers` (a caller's, by thing) make `machine` a paired computer `caller` may work on. */
export function works(answers: ReturnType<typeof givesTo>["value"], machine: string, caller: Caller): boolean {
	// `machine` may be a caller's text: an inherited property of the answers object is no answer.
	const answer = Object.hasOwn(answers, machine) ? answers[machine] : undefined;
	return answer?.kind === AlwaysOnMachine.name && machineAvailable(caller, answer);
}
