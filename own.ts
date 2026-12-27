// Names shared only between this plugin's server and worker facets (never exported as public API).

import { method, obj, Server, type Static, str, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { AlwaysOnMachineId } from "./contract.ts";
import { alwaysOnPlugin } from "./plugin.ts";

/** The file namespace of machine `machine`'s environments (`FileSystem.id`): the same on server and workers. */
export function filesOf(machine: AlwaysOnMachineId): string {
	return `vikash.always-on:${machine}`;
}

/** Where a worker reaches an Always-on machine: the server's local relay socket and the holder's ticket on it. */
export const AlwaysOnTarget = obj({ socket: str(), ticket: str() });
export type AlwaysOnTarget = Static<typeof AlwaysOnTarget>;

/**
 * A session's worker's way to its Always-on machines: for the session's agent with Work on `machine` in `workspace`
 * (the machine rule), `target` answers the server's relay, which opens each of the worker's `pi-env` connections over
 * the paired client's tunnel.
 */
export const AlwaysOnTargets = alwaysOnPlugin.remote("targets", {
	version: 1,
	params: { workspace: WorkspaceId, machine: AlwaysOnMachineId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { target: method(undefined, AlwaysOnTarget) },
});
