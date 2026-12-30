// The paired computer's machine kind on the server (`thingServer`): its object over the store and its hooks, as the
// Radius machine's (`machine.ts`). Only the sync makes one (the kind has no make): `made` runs after the commit (rerun
// after a crash), so the sync's entry stands once the thing does. A thing deleted by hand isn't made again until an
// owner adds it back; its computer stays let in.

import type { FacetHost, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { machineGone, machineStatus } from "@earendil-works/pi-roam/v1/server/environments";
import { AlwaysOnMachine } from "./contract.ts";
import { AlwaysOnChannels } from "./machine-channels.ts";
import { Sharing } from "./sharing.ts";
import { AlwaysOnStore } from "./store.ts";
import { AlwaysOnSync } from "./sync.ts";

/** Serves the paired computer's machine kind on `host`. */
export function serveMachine(host: FacetHost<PiRoamPrincipal>): void {
	thingServer(host, AlwaysOnMachine, {
		implement: ({ thing, self }) => {
			const store = self.get(AlwaysOnStore, {});
			// Pinned for this object: loaded before it goes live, kept while it lives.
			const machine = store.machines.at(thing);
			const problem = store.problems.at(thing);
			const { online } = self.get(Sharing, {});
			return {
				status: machineStatus(self, thing),
				key: () => self.derive([machine], ([{ key }]) => key),
				online: () => self.derive([machine, online], ([{ key }, now]) => now.some((each) => each.key === key)),
				problem: () => self.derive([problem], ([last]) => last.problem),
			};
		},
		making: async ({ thing, input }, ctx) => {
			await (await ctx.get(AlwaysOnStore, {})).set({ thing, machine: { key: input.key } }, ctx);
		},
		made: async ({ thing, input }, ctx) => {
			await (await ctx.get(AlwaysOnSync, {})).made({ thing, input }, ctx);
		},
		deleted: async (thing, ctx) => {
			await machineGone(thing, ctx);
			await (await ctx.get(AlwaysOnChannels, {})).forget({ machine: thing }, ctx);
			const store = await ctx.get(AlwaysOnStore, {});
			const facts = await store.machines.get(thing, ctx);
			if (facts !== undefined) await (await ctx.get(AlwaysOnSync, {})).gone({ thing, key: facts.key }, ctx);
			await store.clear({ thing }, ctx);
		},
	});
}
