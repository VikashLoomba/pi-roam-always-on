// The one always-on thing of a Pi: the remote Pis it shows in the desktop app, the computers it lets in, the embedded
// Tailscale node, and the setup / relay switching of remotes. People only, at Admin; what changes it is the owner's
// (`server.ts`): a pairing makes its holder an owner, and a setup runs ssh as this computer's user.

import {
	arr,
	bool,
	EpochMs,
	editor,
	type IdOf,
	int,
	lit,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Problem,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { alwaysOnPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export const RelayKind = oneOf("tailcat", "tailscale");
export type RelayKind = Static<typeof RelayKind>;

export const TailscaleClientMode = oneOf("system", "embedded");
export type TailscaleClientMode = Static<typeof TailscaleClientMode>;

/** Local system Tailscale client (e.g. Tailscale.app on macOS or tailscaled on Linux), when running. */
export const SystemTailscale = union([
	obj({ kind: lit("unavailable") }),
	obj({
		kind: lit("running"),
		hostname: str(),
		dnsName: union([str(), nul()]),
		ipv4: union([str(), nul()]),
		tailnet: union([str(), nul()]),
		nodeKey: str(),
		command: str(),
	}),
]);
export type SystemTailscale = Static<typeof SystemTailscale>;

/** How a remote's link stands: `off` when the owner disconnected it. */
export const LinkNow = union([
	obj({ kind: oneOf("off", "connecting", "paused") }),
	obj({ kind: lit("connected"), port: int() }),
	obj({ kind: oneOf("unreachable", "failed"), problem: str() }),
]);
export type LinkNow = Static<typeof LinkNow>;

export const MachineLinkState = oneOf("off", "connecting", "connected", "failed");
export type MachineLinkState = Static<typeof MachineLinkState>;

export const RemoteRow = obj({
	id: str(),
	name: str(),
	on: bool(),
	relay: RelayKind,
	/** How this computer dials a Tailscale remote: `"system"` (local Tailscale client) or `"embedded"` (`always-on-ts`). */
	tsMode: opt(TailscaleClientMode),
	/** Direct tailnet HTTPS address (`https://<node>.<tailnet>.ts.net`), when using Tailscale with HTTPS enabled. */
	httpsUrl: union([str(), nul()]),
	link: LinkNow,
	shareMachine: bool(),
	machineLink: MachineLinkState,
	/** The remote Pi's `vikash.always-on` version (`null` while unknown; `"<0.3.0"` on older servers). */
	serverVersion: union([str(), nul()]),
});
export type RemoteRow = Static<typeof RemoteRow>;

export const ClientRow = obj({ key: str(), name: str(), addedAt: EpochMs, online: bool() });
export type ClientRow = Static<typeof ClientRow>;

/** This computer's tailcat readiness: its client key, or why it has none. */
export const Computer = union([
	obj({ kind: lit("starting") }),
	obj({ kind: lit("ready"), key: str(), command: str() }),
	obj({ kind: lit("failed"), problem: str() }),
]);
export type Computer = Static<typeof Computer>;

/** This Pi's embedded Tailscale (`tsnet`) node status. */
export const TailscaleStatus = union([
	obj({ kind: lit("off") }),
	obj({ kind: lit("starting") }),
	obj({ kind: lit("needsLogin"), hostname: str(), authUrl: union([str(), nul()]) }),
	obj({
		kind: lit("running"),
		hostname: str(),
		dnsName: union([str(), nul()]),
		ipv4: union([str(), nul()]),
		httpsUrl: union([str(), nul()]),
		httpsNote: union([str(), nul()]),
		tailnet: union([str(), nul()]),
		nodeKey: union([str(), nul()]),
		command: str(),
	}),
	obj({ kind: lit("failed"), problem: str() }),
]);
export type TailscaleStatus = Static<typeof TailscaleStatus>;

export const RemotePi = obj({
	name: str(),
	running: bool(),
	port: union([int(), nul()]),
	/** Installed `vikash.always-on` version on that Pi, when already running. */
	pluginVersion: opt(str()),
	/** Active sharing relay reported by that Pi, when known. */
	pluginRelay: opt(RelayKind),
	/** Whether an embedded Tailscale node (`tsnet`) is already provisioned on that Pi. */
	tailscaleProvisioned: opt(bool()),
	/** Hostname of the provisioned Tailscale node on that Pi, when known. */
	tailscaleHost: opt(str()),
});
export type RemotePi = Static<typeof RemotePi>;

/** A setup over SSH: looking for Pis there, the owner's answers, then the setup script's run. */
export const Setup = union([
	obj({ kind: lit("idle") }),
	obj({ kind: lit("looking"), target: str() }),
	/** ssh doesn't know the computer yet: its keys' fingerprints for the owner to check. */
	obj({ kind: lit("unknownHost"), target: str(), fingerprints: arr(str()) }),
	obj({ kind: lit("choose"), target: str(), installed: bool(), pis: arr(RemotePi) }),
	obj({ kind: lit("running"), target: str(), lines: arr(str()), authUrl: opt(str()) }),
	obj({ kind: lit("failed"), target: str(), problem: str(), lines: arr(str()) }),
	obj({ kind: lit("done"), target: str(), name: str() }),
]);
export type Setup = Static<typeof Setup>;

/** Switching an existing connected remote between tailcat and Tailscale over its gate. */
export const RelaySwitch = union([
	obj({ kind: lit("idle") }),
	obj({
		kind: lit("working"),
		remoteId: str(),
		remoteName: str(),
		target: RelayKind,
		phase: oneOf(
			"preparing-local",
			"needs-local-login",
			"preparing-remote",
			"needs-remote-login",
			"verifying",
			"committing",
		),
		authUrl: union([str(), nul()]),
	}),
	obj({ kind: lit("failed"), remoteId: str(), target: RelayKind, problem: str() }),
]);
export type RelaySwitch = Static<typeof RelaySwitch>;

/** A paired computer's data as a machine: the key it is let in by. */
export const MachineFacts = obj({ key: str({ max: 120 }) });

/** The machine kind as released first (0.3.0): its key and whether its computer is connected. */
const AlwaysOnMachineV1 = alwaysOnPlugin.thing("machine", {
	implements: Machine,
	version: 1,
	state: { key: str({ max: 120 }), online: bool() },
	ticks: {
		edit: { label: messages.message("tickEdit"), for: "people", gives: ["key", "online"], atLeast: editor },
	},
	input: obj({ key: str({ min: 1, max: 120 }) }),
});

/** What the sync hands a make over: the computer's key, and the name it gave then (left out by a make before 0.8.0). */
export const MachineInput = obj({ key: str({ min: 1, max: 120 }), name: opt(str()) });

/**
 * A paired client computer exposed in this Pi's Machines list (`pi.environments.machine`). Version 2 (0.8.0) adds why
 * it couldn't be reached last (`problem`), as the Radius machine's, and its computer's name to its input.
 */
export const AlwaysOnMachine = AlwaysOnMachineV1.evolve(
	(e) => e.addState("problem", union([Problem, nul()])).changeTick("edit", { gives: ["key", "online", "problem"] }),
	{ input: MachineInput },
);
export type AlwaysOnMachineId = IdOf<typeof AlwaysOnMachine>;
export const AlwaysOnMachineId = str<AlwaysOnMachineId>({ min: 1, max: 200 });

/** The kind as released first. */
const AlwaysOnKindV1 = alwaysOnPlugin.thing("remotes", {
	version: 1,
	seed: { name: "Always-on Pi", input: {} },
	input: obj({}),
	state: {
		computer: Computer,
		systemTailscale: SystemTailscale,
		tailscale: TailscaleStatus,
		shareRelay: RelayKind,
		tailscaleHttps: bool(),
		remotes: arr(RemoteRow),
		clients: arr(ClientRow),
		setup: Setup,
		relaySwitch: RelaySwitch,
	},
	methods: {
		/** Adds the remote a pairing code names, or renews it when that computer's is there; answers its name. */
		pair: method(obj({ code: str({ min: 1, max: 4000 }) }), str()),
		/** Connects or disconnects a remote; it stays in the list. */
		setOn: method(obj({ id: str(), on: bool() }), nul()),
		/** Shares or stops sharing this computer as a machine to remote `id`. */
		setShareMachine: method(obj({ id: str(), share: bool() }), nul()),
		/** Updates `vikash.always-on` on remote `id` through its authenticated gate. */
		updateRemote: method(obj({ id: str() }), nul()),
		/** Disconnects and forgets a remote. */
		remove: method(obj({ id: str() }), nul()),
		/** Lets a computer in no longer, and ends its connection. */
		revoke: method(obj({ key: str() }), nul()),
		/** Looks for Pis on `target` over SSH; the answer is in `setup`. */
		look: method(obj({ target: str({ min: 1, max: 300 }) }), nul()),
		/** Records the shown keys of an unknown computer as known, and looks again. */
		trustHost: method(obj({}), nul()),
		/** Sets the looked-at computer up with its Pi `pi` and chosen `relay`; without one, defaults apply. */
		install: method(obj({ pi: opt(str({ max: 41 })), relay: opt(RelayKind) }), nul()),
		/** Ends the setup under way, or clears what the last one left. */
		cancelSetup: method(obj({}), nul()),
		/** Chooses which relay this Pi uses to share itself (`tailcat` or `tailscale`). */
		setShareRelay: method(obj({ relay: RelayKind }), nul()),
		/** Enables or disables opt-in direct tailnet HTTPS (`:443` over MagicDNS) when sharing via Tailscale. */
		setTailscaleHttps: method(obj({ enabled: bool() }), nul()),
		/** Starts this Pi's embedded Tailscale node (for interactive login or hosting). */
		startTailscale: method(obj({ hostname: opt(str({ max: 63 })) }), nul()),
		/** Signs out and stops this Pi's embedded Tailscale node. */
		logoutTailscale: method(obj({}), nul()),
		/** Re-checks whether a local system Tailscale client is running on this computer. */
		refreshLocalTailscale: method(obj({}), nul()),
		/** Switches an existing connected remote `id` between `tailcat` and `tailscale` over its gate. */
		switchRemoteRelay: method(obj({ id: str(), relay: RelayKind }), nul()),
		/** Cancels an in-progress relay switch or dismisses a switch failure. */
		cancelSwitch: method(obj({}), nul()),
	},
	ticks: {
		manage: {
			label: messages.message("tickManage"),
			for: "people",
			gives: [
				"computer",
				"systemTailscale",
				"tailscale",
				"shareRelay",
				"tailscaleHttps",
				"remotes",
				"clients",
				"setup",
				"relaySwitch",
				"pair",
				"setOn",
				"setShareMachine",
				"updateRemote",
				"remove",
				"revoke",
				"look",
				"trustHost",
				"install",
				"cancelSetup",
				"setShareRelay",
				"setTailscaleHttps",
				"startTailscale",
				"logoutTailscale",
				"refreshLocalTailscale",
				"switchRemoteRelay",
				"cancelSwitch",
			],
		},
	},
});

/**
 * The one always-on thing. Version 2 (0.8.0) adds the paired computers whose machine was deleted by hand
 * (`deletedMachines`, their keys) and adding one back (`addMachine`), as the Radius account's.
 */
export const AlwaysOnKind = AlwaysOnKindV1.evolve((e) =>
	e
		.addState("deletedMachines", arr(str()))
		.addMethod("addMachine", obj({ key: str() }), nul())
		.changeTick("manage", {
			gives: [
				"computer",
				"systemTailscale",
				"tailscale",
				"shareRelay",
				"tailscaleHttps",
				"remotes",
				"clients",
				"setup",
				"relaySwitch",
				"pair",
				"setOn",
				"setShareMachine",
				"updateRemote",
				"remove",
				"revoke",
				"look",
				"trustHost",
				"install",
				"cancelSetup",
				"setShareRelay",
				"setTailscaleHttps",
				"startTailscale",
				"logoutTailscale",
				"refreshLocalTailscale",
				"switchRemoteRelay",
				"cancelSwitch",
				"deletedMachines",
				"addMachine",
			],
		}),
);
