// The plugin's server commands (`ServerCommands`), for `setup.sh` and the setup over SSH, as the Radius plugin's are for
// `pi-roam` (`commands.ts`). They are the owner's, over the data directory's socket: `always-on-pair` lets a computer in,
// `always-on-status` says how this Pi is shared and how the pairing a command started, named by its id, stands.

import {
	type Context,
	checkValue,
	contribute,
	type FacetHost,
	invalid,
	type JsonValue,
	obj,
	opt,
	type PiRoamPrincipal,
	type Reference,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { ServerCommands } from "@earendil-works/pi-roam/v1/server";
import { type CommandAttempt, CommandPairing, CommandStart } from "./command-pairing.ts";
import type { RelayKind } from "./contract.ts";
import { LinksStore } from "./links-store.ts";
import { alwaysOnPlugin, PLUGIN_VERSION } from "./plugin.ts";
import { TailscaleNode } from "./tailscale-node.ts";

/** What a command answers from. */
type StatusParts = {
	readonly store: Reference<typeof LinksStore>;
	readonly tailscale: Reference<typeof TailscaleNode>;
	readonly pairing: Reference<typeof CommandPairing>;
};

/**
 * What both commands answer: the plugin's version, the relay this Pi is shared over, its Tailscale node's state, name
 * and address (`null`: it has none), and the pairing the command named (`null`: another one took its place, or none).
 */
type StatusAnswer = {
	readonly version: string;
	readonly relay: RelayKind;
	readonly tailscaleState: string | null;
	readonly tailscaleHost: string | null;
	readonly tailscaleIp: string | null;
	readonly attempt: CommandAttempt;
};

/** `always-on-status`' arguments: the pairing it asks about, if any. */
const StatusArgs = obj({ attempt: opt(str({ min: 1, max: 64 })) });

/** A command: its name, and what it does with its arguments before the status is answered; the pairing it names. */
type Command = {
	readonly name: string;
	act(parts: StatusParts, context: Context, args: JsonValue | undefined): Promise<string | undefined>;
};

/** The commands. */
const COMMANDS: readonly Command[] = [
	{
		name: "always-on-pair",
		act: async ({ pairing }, context, args) => {
			const start = checked<CommandStart>("always-on-pair", CommandStart, args);
			await pairing.start(start, context);
			return start.attempt;
		},
	},
	{
		name: "always-on-status",
		act: async (_parts, _context, args) =>
			checked<Static<typeof StatusArgs>>("always-on-status", StatusArgs, args ?? {}).attempt,
	},
];

/** Contributes the commands on `host`: one object per command, as a registry takes one contribution per object. */
export function serveCommands(host: FacetHost<PiRoamPrincipal>): void {
	for (const command of COMMANDS) {
		contribute(host, alwaysOnPlugin.id(command.name), (self) => {
			const parts = {
				store: self.get(LinksStore, {}),
				tailscale: self.get(TailscaleNode, {}),
				pairing: self.get(CommandPairing, {}),
			};
			self.contribute(ServerCommands, {
				name: command.name,
				run: async (context, args): Promise<StatusAnswer> =>
					statusOf(parts, await command.act(parts, context, args)),
			});
		});
	}
}

/** How this Pi is shared now, and pairing `attempt` while it is the last. */
function statusOf({ store, tailscale, pairing }: StatusParts, attempt: string | undefined): StatusAnswer {
	const status = tailscale.status.value;
	const last = pairing.attempt.value;
	return {
		version: PLUGIN_VERSION,
		relay: store.shareRelay.value,
		tailscaleState: tailscale.node.value?.state ?? null,
		tailscaleHost: status.kind === "running" || status.kind === "needsLogin" ? status.hostname : null,
		tailscaleIp: tailscale.node.value?.ipv4 ?? null,
		attempt: last !== null && last.id === attempt ? last : null,
	};
}

/** `args` as `schema` says, refused otherwise (a trust boundary: the socket's arguments). */
function checked<T>(command: string, schema: Parameters<typeof checkValue>[0], args: JsonValue | undefined): T {
	const wrong = checkValue(schema, args);
	if (wrong !== undefined) throw invalid("args", `${command}: ${wrong}`);
	// Checked against `schema` just now.
	return args as T;
}
