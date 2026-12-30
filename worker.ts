// The Always-on plugin on a session's worker: the paired computer's machine kind with its `MachineEnvs` entry.
// Each environment, program and request asks the server for the machine's target (`AlwaysOnTargets`) and runs through
// the server's relay.

import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import {
	Connection,
	chord,
	connectionFetch,
	openProcess,
	RemoteExecutionEnv,
	remoteUploadsDir,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { AlwaysOnMachine, type AlwaysOnMachineId } from "./contract.ts";
import { MachineConnections } from "./machine-connections.ts";
import { AlwaysOnTargets } from "./own.ts";
import { alwaysOnPlugin } from "./plugin.ts";

export default defineFacet((host, self) => {
	thingHarness(self, AlwaysOnMachine);
	contribute(host, alwaysOnPlugin.id("envs"), (part) => {
		const connections = part.open(
			async () =>
				new MachineConnections({
					lookup: (machine, workspace, context) =>
						chord(async (ctx) => (await ctx.get(AlwaysOnTargets, { workspace, machine })).target(ctx), context),
					Connection,
					RemoteExecutionEnv,
					openProcess,
					connectionFetch,
				}),
			(opened) => opened.close(),
		);
		part.contribute(MachineEnvs, [
			{
				kind: AlwaysOnMachine.name,
				// The machine part asks a kind's entry only for machines of its kind.
				env: (machine, workspace, location, context) =>
					connections.value.env(machine as AlwaysOnMachineId, workspace, location, context),
				process: (machine, workspace, location, options, context) =>
					connections.value.process(machine as AlwaysOnMachineId, workspace, location, options, context),
				fetch: (machine, workspace, input, init, context) =>
					connections.value.fetch(machine as AlwaysOnMachineId, workspace, input, init, context),
				uploads: async (machine, workspace, context) =>
					remoteUploadsDir(await connections.value.info(machine as AlwaysOnMachineId, workspace, context)),
			},
		]);
	});
});
