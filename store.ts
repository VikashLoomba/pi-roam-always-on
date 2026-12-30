// The paired computers' machines' store: one document per machine, keyed by its id, and its last problem.
// The last connection problem is in memory only (a restart forgets it until the next connection). Read by key, never
// listed. It checks no caller: the machine kind's hooks write and clear a machine, the channels report problems.

import {
	type FacetHost,
	keyed,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	Problem,
	union,
} from "@earendil-works/pi-roam/v1";
import { AlwaysOnMachineId, MachineFacts } from "./contract.ts";
import { alwaysOnPlugin } from "./plugin.ts";

/** Every machine's data, by its id; absent until made (`at` answers a blank machine). */
const Machines = alwaysOnPlugin.document("machines", {
	schema: MachineFacts,
	version: 1,
	keyed: true,
	persist: true,
	initial: () => ({ key: "" }),
	// Each write replaces the whole value: only the latest is kept, and a load replays nothing.
	checkpointWhen: () => true,
});

/** Each machine's last connection problem (`null`: its last connection worked), in memory. */
const Problems = alwaysOnPlugin.document("problems", {
	schema: obj({ problem: union([Problem, nul()]) }),
	version: 1,
	keyed: true,
	initial: () => ({ problem: null }),
});

/**
 * The machines' data and its writes. Version 2: the channels the object before it (0.7.1) opened are `AlwaysOnChannels`'
 * now. Its name is that of the object that kept them first: a document belongs to its
 * object's name, so another one would not find the machines made before.
 */
export const AlwaysOnStore = alwaysOnPlugin.local("channels", {
	version: 2,
	params: {},
	members: {
		/** Machine `key`'s data: `get` answers `undefined` until it is made, `at` a blank machine. */
		machines: keyed(MachineFacts),
		/** Machine `key`'s last connection problem. */
		problems: keyed(obj({ problem: union([Problem, nul()]) })),
		/** Writes machine `thing`'s data. */
		set: method(obj({ thing: AlwaysOnMachineId, machine: MachineFacts })),
		/** Records machine `thing`'s last connection problem (`null`: it worked). */
		report: method(obj({ thing: AlwaysOnMachineId, problem: union([Problem, nul()]) })),
		/** Removes machine `thing`'s data and problem. Safe to repeat. */
		clear: method(obj({ thing: AlwaysOnMachineId })),
	},
});

/** Serves `AlwaysOnStore` on `host`. */
export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(AlwaysOnStore, (_params, self) => {
		const machines = self.document(Machines);
		const problems = self.document(Problems);
		return {
			machines,
			problems,
			set: async ({ thing, machine }, ctx) => {
				await machines.change(
					thing,
					(draft) => {
						draft.key = machine.key;
					},
					ctx,
				);
				return null;
			},
			report: async ({ thing, problem }, ctx) => {
				await problems.change(
					thing,
					(draft) => {
						draft.problem = problem;
					},
					ctx,
				);
				return null;
			},
			clear: async ({ thing }, ctx) => {
				await machines.retire(thing, ctx);
				await problems.retire(thing, ctx);
				return null;
			},
		};
	});
}
