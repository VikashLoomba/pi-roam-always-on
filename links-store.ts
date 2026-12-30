// The plugin's stored settings (`LinksStore`): the remote Pis this one shows, the computers let in here, and how this Pi
// shares itself. A row names a pairing by its token in the Pi's secrets, and a computer's token by its hash. Server code
// of this plugin only; it checks no caller: the thing decides who changes it (`remotes-kind.ts`).

import { randomBytes, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
	arr,
	bool,
	type Context,
	EpochMs,
	epochNow,
	type FacetHost,
	int,
	method,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { OneThing, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { AlwaysOnKind, AlwaysOnMachineId, RelayKind, TailscaleClientMode } from "./contract.ts";
import { messages } from "./messages.ts";
import { entryName, hashOf, type Pairing, pairingCode, pairingOf, relayOf } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError } from "./problems.ts";
import { freePort } from "./remote.ts";

const StoredRemote = obj({
	id: str(),
	name: str(),
	on: bool(),
	/** The port its page opens at here: kept, since a browser's sign-in belongs to it. */
	port: int(),
	/** Its address's hash: the same computer paired again renews its row. */
	computer: str(),
	secret: str(),
});

/** A computer let in: its key, its name, its token's hash and since when. */
const StoredClient = obj({ key: str(), name: str(), hash: str(), addedAt: EpochMs });

const Stored = alwaysOnPlugin.document("links", {
	schema: obj({ remotes: arr(StoredRemote), clients: arr(StoredClient) }),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ remotes: [], clients: [] }),
});

/** The machine of a computer let in that shares itself. */
const ClientMachine = obj({ key: str(), thing: AlwaysOnMachineId });

/** The remotes this computer shares itself with, and the machines 0.7.1 made of the computers let in (`sync.ts`). */
const MachinePrefs = alwaysOnPlugin.document("machine-prefs", {
	schema: obj({ sharedRemotes: arr(str()), machines: arr(ClientMachine) }),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ sharedRemotes: [], machines: [] }),
});

/** Which relay this Pi shares itself over, and each remote's. */
const RelayPrefs = alwaysOnPlugin.document("relay-prefs", {
	schema: obj({
		shareRelay: RelayKind,
		tailscaleHostname: str(),
		remoteRelays: arr(obj({ id: str(), relay: RelayKind, httpsUrl: union([str(), nul()]) })),
	}),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ shareRelay: "tailcat" as const, tailscaleHostname: "", remoteRelays: [] }),
});

/** How this computer dials each Tailscale remote (`system` or `embedded`). */
const TsClientModes = alwaysOnPlugin.document("ts-client-modes", {
	schema: obj({ modes: arr(obj({ id: str(), mode: TailscaleClientMode })) }),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ modes: [] }),
});

/** Whether this Pi also serves direct tailnet HTTPS while it shares itself over Tailscale; off by default. */
const TsHttpsPrefs = alwaysOnPlugin.document("ts-https-prefs", {
	schema: obj({ enabled: bool() }),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ enabled: false }),
});

/** A remote as its link runs it: its row with its relay, how this computer dials it, and whether it is shared there. */
export const KeptRemote = obj({
	id: str(),
	name: str(),
	on: bool(),
	port: int(),
	secret: str(),
	shareMachine: bool(),
	relay: RelayKind,
	tsMode: union([TailscaleClientMode, nul()]),
	httpsUrl: union([str(), nul()]),
});

/** A remote as its link runs it (see `KeptRemote`). */
export type KeptRemote = Static<typeof KeptRemote>;

/**
 * The plugin's stored settings and their writes. Version 2: what the object before it (0.7.1) did beside storing them is
 * other objects' now. Its name is that of the object that kept them first: a document
 * belongs to its object's name, so another one would find no pairing made before.
 */
export const LinksStore = alwaysOnPlugin.local("engine", {
	version: 2,
	params: {},
	members: {
		remotes: arr(KeptRemote),
		clients: arr(StoredClient),
		/** The machines made before 0.8.0, until the sync takes them over. */
		machines: arr(ClientMachine),
		shareRelay: RelayKind,
		tailscaleHttps: bool(),
		tailscaleHostname: str(),
		/** Adds the remote pairing code `code` names, dialed as `tsMode` over Tailscale, or renews that computer's; its name. */
		add: method(obj({ code: str(), tsMode: opt(TailscaleClientMode) }), str()),
		/** Replaces remote `id`'s pairing in place: its name, port and sharing stay. */
		replace: method(
			obj({ id: str(), code: str(), httpsUrl: union([str(), nul()]), tsMode: opt(TailscaleClientMode) }),
			nul(),
		),
		/** The pairing code kept as `secret`. */
		pairing: method(obj({ secret: str() }), str()),
		setOn: method(obj({ id: str(), on: bool() }), nul()),
		setShareMachine: method(obj({ id: str(), share: bool() }), nul()),
		remove: method(obj({ id: str() }), nul()),
		/** Lets the computer of `key` in, with a new token, which it answers. */
		letIn: method(obj({ key: str(), name: str() }), str()),
		/** Lets the computer of `key` in no longer. */
		revoke: method(obj({ key: str() }), nul()),
		/** Shares over `relay` from now on, and lets the computer of `key` in with token hash `hash` in place of `oldKey`. */
		switchShare: method(
			obj({ relay: RelayKind, key: str(), name: str(), hash: str(), oldKey: union([str(), nul()]) }),
			nul(),
		),
		setShareRelay: method(obj({ relay: RelayKind }), nul()),
		setTailscaleHttps: method(obj({ enabled: bool() }), nul()),
		setTailscaleHostname: method(obj({ hostname: str() }), nul()),
		/** Forgets the machine of the computer of `key`: the sync took it over. */
		forgetMachine: method(obj({ key: str() }), nul()),
	},
});

/** Serves `LinksStore` on `host`. */
export function serveLinksStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(LinksStore, (_params, self) => {
		const stored = self.document(Stored);
		const prefs = self.document(MachinePrefs);
		const relayPrefs = self.document(RelayPrefs);
		const tsClientModes = self.document(TsClientModes);
		const tsHttpsPrefs = self.document(TsHttpsPrefs);
		const secrets = self.get(Secrets, {});
		const one = self.get(OneThing, { kind: AlwaysOnKind.name });
		const runtime = self.registry(ServerRuntime);

		/** The plugin's thing, whose secrets the pairings are. */
		const thingNow = () => {
			const thing = one.thing.value;
			if (thing === "") throw alwaysOnError(messages.message("stillStarting"), "");
			return thing;
		};
		const keep = (pairing: Pairing, ctx: Context) =>
			secrets.put({ thing: thingNow(), value: new TextEncoder().encode(pairingCode(pairing)) }, ctx);
		const forget = async (secret: string, ctx: Context) => {
			await secrets.remove({ thing: thingNow(), token: secret as never }, ctx);
		};
		/** Keeps how remote `id` of `pairing` is reached. */
		const reachedBy = async (
			id: string,
			pairing: Pairing,
			tsMode: TailscaleClientMode | undefined,
			httpsUrl: string | null,
			ctx: Context,
		) => {
			const relay = relayOf(pairing);
			const named = pairing.dnsName ? `https://${pairing.dnsName}` : null;
			await relayPrefs.change((draft) => {
				draft.remoteRelays = draft.remoteRelays.filter((each) => each.id !== id);
				draft.remoteRelays.push({ id, relay, httpsUrl: relay === "tailscale" ? (httpsUrl ?? named) : null });
			}, ctx);
			await tsClientModes.change((draft) => {
				draft.modes = draft.modes.filter((each) => each.id !== id);
				if (relay === "tailscale") draft.modes.push({ id, mode: tsMode ?? "embedded" });
			}, ctx);
		};

		return {
			remotes: self.derive(
				[stored, prefs, relayPrefs, tsClientModes],
				([{ remotes }, { sharedRemotes }, { remoteRelays }, { modes }]) =>
					remotes.map(({ id, name, on, port, secret }): KeptRemote => {
						const reached = remoteRelays.find((each) => each.id === id);
						const relay = reached?.relay ?? "tailcat";
						const mode = modes.find((each) => each.id === id)?.mode ?? "embedded";
						return {
							id,
							name,
							on,
							port,
							secret,
							shareMachine: sharedRemotes.includes(id),
							relay,
							tsMode: relay === "tailscale" ? mode : null,
							httpsUrl: reached?.httpsUrl ?? null,
						};
					}),
			),
			clients: self.derive([stored], ([{ clients }]) => clients),
			machines: self.derive([prefs], ([{ machines }]) => machines),
			shareRelay: self.derive([relayPrefs], ([{ shareRelay }]) => shareRelay),
			tailscaleHttps: self.derive([tsHttpsPrefs], ([{ enabled }]) => enabled),
			tailscaleHostname: self.derive([relayPrefs], ([{ tailscaleHostname }]) => tailscaleHostname),
			add: async ({ code, tsMode }, ctx) => {
				const pairing = pairingOf(code);
				const computer = hashOf(pairing.address);
				const secret = await keep(pairing, ctx);
				const before = stored.value.remotes.find((each) => each.computer === computer);
				// Its own port when it is free here, else any.
				const port = before?.port ?? (await freePort(pairing.port).catch(() => freePort(0)));
				// The app names a Pi by its folder: another Pi's here is never taken.
				const folders = await readdir(dirname(runtime.value.dataDir));
				let name = "";
				let id = before?.id ?? "";
				await stored.change((draft) => {
					const row = draft.remotes.find((each) => each.computer === computer);
					if (row !== undefined) {
						row.secret = secret;
						row.on = true;
						name = row.name;
						id = row.id;
						return;
					}
					const base = entryName(pairing.name);
					const taken = new Set(["default", ...folders, ...draft.remotes.map((each) => each.name)]);
					name = base;
					for (let count = 2; taken.has(name); count++) name = `${base}-${count}`;
					id = randomUUID();
					draft.remotes.push({ id, name, on: true, port, computer, secret });
				}, ctx);
				await reachedBy(id, pairing, tsMode, null, ctx);
				if (before !== undefined) await forget(before.secret, ctx);
				return name;
			},
			replace: async ({ id, code, httpsUrl, tsMode }, ctx) => {
				const before = stored.value.remotes.find((each) => each.id === id);
				if (before === undefined) throw alwaysOnError(messages.message("remoteGone"), "");
				const pairing = pairingOf(code);
				const secret = await keep(pairing, ctx);
				// First, so the link that starts with the new pairing already knows its way.
				await reachedBy(id, pairing, tsMode, httpsUrl, ctx);
				await stored.change((draft) => {
					const row = draft.remotes.find((each) => each.id === id);
					if (row === undefined) return;
					row.computer = hashOf(pairing.address);
					row.secret = secret;
					row.on = true;
				}, ctx);
				await forget(before.secret, ctx);
				return null;
			},
			pairing: ({ secret }, ctx) =>
				withSecret(
					secrets,
					{ thing: thingNow(), token: secret as never },
					async (value) => new TextDecoder().decode(value),
					ctx,
				),
			setOn: async ({ id, on }, ctx) => {
				await stored.change((draft) => {
					const row = draft.remotes.find((each) => each.id === id);
					if (row !== undefined) row.on = on;
				}, ctx);
				return null;
			},
			setShareMachine: async ({ id, share }, ctx) => {
				if (!stored.value.remotes.some((each) => each.id === id))
					throw alwaysOnError(messages.message("remoteGone"), "");
				await prefs.change((draft) => {
					draft.sharedRemotes = draft.sharedRemotes.filter((each) => each !== id);
					if (share) draft.sharedRemotes.push(id);
				}, ctx);
				return null;
			},
			remove: async ({ id }, ctx) => {
				const row = stored.value.remotes.find((each) => each.id === id);
				await stored.change((draft) => {
					draft.remotes = draft.remotes.filter((each) => each.id !== id);
				}, ctx);
				await prefs.change((draft) => {
					draft.sharedRemotes = draft.sharedRemotes.filter((each) => each !== id);
				}, ctx);
				await relayPrefs.change((draft) => {
					draft.remoteRelays = draft.remoteRelays.filter((each) => each.id !== id);
				}, ctx);
				await tsClientModes.change((draft) => {
					draft.modes = draft.modes.filter((each) => each.id !== id);
				}, ctx);
				if (row !== undefined) await forget(row.secret, ctx);
				return null;
			},
			letIn: async ({ key, name }, ctx) => {
				const token = randomBytes(32).toString("base64url");
				await stored.change((draft) => {
					draft.clients = draft.clients.filter((each) => each.key !== key);
					draft.clients.push({ key, name: name.slice(0, 60), hash: hashOf(token), addedAt: epochNow() });
				}, ctx);
				return token;
			},
			revoke: async ({ key }, ctx) => {
				await stored.change((draft) => {
					draft.clients = draft.clients.filter((each) => each.key !== key);
				}, ctx);
				return null;
			},
			switchShare: async ({ relay, key, name, hash, oldKey }, ctx) => {
				await relayPrefs.change((draft) => {
					draft.shareRelay = relay;
				}, ctx);
				await stored.change((draft) => {
					draft.clients = draft.clients.filter((each) => each.key !== key && each.key !== oldKey);
					draft.clients.push({ key, name: name.slice(0, 60), hash, addedAt: epochNow() });
				}, ctx);
				return null;
			},
			setShareRelay: async ({ relay }, ctx) => {
				if (relayPrefs.value.shareRelay === relay) return null;
				await relayPrefs.change((draft) => {
					draft.shareRelay = relay;
				}, ctx);
				return null;
			},
			setTailscaleHttps: async ({ enabled }, ctx) => {
				await tsHttpsPrefs.change((draft) => {
					draft.enabled = enabled;
				}, ctx);
				return null;
			},
			setTailscaleHostname: async ({ hostname }, ctx) => {
				await relayPrefs.change((draft) => {
					draft.tailscaleHostname = hostname;
				}, ctx);
				return null;
			},
			forgetMachine: async ({ key }, ctx) => {
				await prefs.change((draft) => {
					draft.machines = draft.machines.filter((each) => each.key !== key);
				}, ctx);
				return null;
			},
		};
	});
}
