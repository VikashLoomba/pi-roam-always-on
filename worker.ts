// The Always-on plugin on a session's worker: registers `AlwaysOnMachine` and contributes `MachineEnvs` so coding
// tools, stdio MCP servers, HTTP fetches and uploads run on the paired client computer via the server's local relay.

import { type Context, contribute, defineFacet, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	Connection,
	type ConnectionFetch,
	chord,
	connectionFetch,
	openProcess,
	RemoteExecutionEnv,
	remoteUploadsDir,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { AlwaysOnMachine, type AlwaysOnMachineId } from "./contract.ts";
import { type AlwaysOnTarget, AlwaysOnTargets, filesOf } from "./own.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { relayed } from "./relayed.ts";

type Kept = { readonly target: AlwaysOnTarget; readonly connection: Connection; readonly http: ConnectionFetch };

export default defineFacet((host, self) => {
	thingHarness(self, AlwaysOnMachine);
	contribute(host, alwaysOnPlugin.id("envs"), (part) => {
		const kept = new Map<AlwaysOnMachineId, Kept>();
		let closed = false;
		part.open(
			async () => ({}),
			() => {
				closed = true;
				for (const each of kept.values()) {
					each.http.close();
					void each.connection.close();
				}
				kept.clear();
			},
		);

		const connect = async (machine: AlwaysOnMachineId, workspace: WorkspaceId, context: Context): Promise<Kept> => {
			const target = await chord(
				async (ctx) => (await ctx.get(AlwaysOnTargets, { workspace, machine })).target(ctx),
				context,
			);
			if (closed) throw new Error("always-on: worker closed");
			const prev = kept.get(machine);
			if (prev !== undefined && prev.target.socket === target.socket && prev.target.ticket === target.ticket)
				return prev;
			if (prev !== undefined) {
				prev.http.close();
				void prev.connection.close();
			}
			const connection = new Connection({ transport: (token, events) => relayed(target, token, events) });
			const next: Kept = { target, connection, http: connectionFetch(connection) };
			kept.set(machine, next);
			return next;
		};

		part.contribute(MachineEnvs, [
			{
				kind: AlwaysOnMachine.name,
				env: async (machine, workspace, location, context) => {
					const id = machine as AlwaysOnMachineId;
					const { connection } = await connect(id, workspace, context);
					return new RemoteExecutionEnv({ connection, id: filesOf(id), cwd: location.folder });
				},
				process: async (machine, workspace, location, options, context) => {
					const { connection } = await connect(machine as AlwaysOnMachineId, workspace, context);
					return openProcess(connection, { ...options, cwd: location.folder });
				},
				fetch: async (machine, workspace, input, init, context) => {
					const { http } = await connect(machine as AlwaysOnMachineId, workspace, context);
					return http.fetch(input, init);
				},
				uploads: async (machine, workspace, context) => {
					const { connection } = await connect(machine as AlwaysOnMachineId, workspace, context);
					return remoteUploadsDir(await connection.info(context.abortSignal));
				},
			},
		]);
	});
});
