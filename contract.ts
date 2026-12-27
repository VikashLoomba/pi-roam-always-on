// The one always-on thing of a Pi: the remote Pis it shows in the desktop app, the computers it lets in, and the setup
// of a new remote. People only, at Admin; what changes it is the owner's (`server.ts`): a pairing makes its holder an
// owner, and a setup runs ssh as this computer's user.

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
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { alwaysOnPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** How a remote's link stands: `off` when the owner disconnected it. */
export const LinkNow = union([
	obj({ kind: oneOf("off", "connecting", "paused") }),
	obj({ kind: lit("connected"), port: int() }),
	obj({ kind: oneOf("unreachable", "failed"), problem: str() }),
]);

export const MachineLinkState = oneOf("off", "connecting", "connected", "failed");
export type MachineLinkState = Static<typeof MachineLinkState>;

export const RemoteRow = obj({
	id: str(),
	name: str(),
	on: bool(),
	link: LinkNow,
	shareMachine: bool(),
	machineLink: MachineLinkState,
	/** The remote Pi's `vikash.always-on` version (`null` while unknown; `"<0.3.0"` on older servers). */
	serverVersion: union([str(), nul()]),
});
export type RemoteRow = Static<typeof RemoteRow>;

export const ClientRow = obj({ key: str(), name: str(), addedAt: EpochMs, online: bool() });
export type ClientRow = Static<typeof ClientRow>;

/** This computer's side of a pairing: its tailcat key, or why it has none. */
export const Computer = union([
	obj({ kind: lit("starting") }),
	obj({ kind: lit("ready"), key: str(), command: str() }),
	obj({ kind: lit("failed"), problem: str() }),
]);
export type Computer = Static<typeof Computer>;

export const RemotePi = obj({ name: str(), running: bool(), port: union([int(), nul()]) });
export type RemotePi = Static<typeof RemotePi>;

/** A setup over SSH: looking for Pis there, the owner's answers, then the setup script's run. */
export const Setup = union([
	obj({ kind: lit("idle") }),
	obj({ kind: lit("looking"), target: str() }),
	/** ssh doesn't know the computer yet: its keys' fingerprints for the owner to check. */
	obj({ kind: lit("unknownHost"), target: str(), fingerprints: arr(str()) }),
	obj({ kind: lit("choose"), target: str(), installed: bool(), pis: arr(RemotePi) }),
	obj({ kind: lit("running"), target: str(), lines: arr(str()) }),
	obj({ kind: lit("failed"), target: str(), problem: str(), lines: arr(str()) }),
	obj({ kind: lit("done"), target: str(), name: str() }),
]);
export type Setup = Static<typeof Setup>;

/** A paired client computer exposed in this Pi's Machines list (`pi.environments.machine`). */
export const AlwaysOnMachine = alwaysOnPlugin.thing("machine", {
	implements: Machine,
	version: 1,
	input: obj({ key: str({ min: 1, max: 120 }) }),
	state: { key: str({ max: 120 }), online: bool() },
	ticks: {
		edit: { label: messages.message("tickEdit"), for: "people", atLeast: editor, gives: ["key", "online"] },
	},
});
export type AlwaysOnMachineId = IdOf<typeof AlwaysOnMachine>;
export const AlwaysOnMachineId = str<AlwaysOnMachineId>({ min: 1, max: 200 });

export const AlwaysOnKind = alwaysOnPlugin.thing("remotes", {
	version: 1,
	seed: { name: "Always-on Pi", input: {} },
	input: obj({}),
	state: { computer: Computer, remotes: arr(RemoteRow), clients: arr(ClientRow), setup: Setup },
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
		/** Sets the looked-at computer up with its Pi `pi`; without one, the script's own choice. */
		install: method(obj({ pi: opt(str({ max: 41 })) }), nul()),
		/** Ends the setup under way, or clears what the last one left. */
		cancelSetup: method(obj({}), nul()),
	},
	ticks: {
		manage: {
			label: messages.message("tickManage"),
			for: "people",
			gives: [
				"computer",
				"remotes",
				"clients",
				"setup",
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
			],
		},
	},
});
