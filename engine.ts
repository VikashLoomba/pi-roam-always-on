// The plugin's store and what runs from it. The stored rows name a pairing by its token in the Pi's secrets, and a
// client's token by its hash.

import { randomBytes, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
	arr,
	BACKGROUND_CONTEXT,
	bool,
	type Context,
	type Ctx,
	EpochMs,
	epochNow,
	type FacetHost,
	int,
	method,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	reportError,
	str,
	union,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import { makeThing, OneThing, piEnvDaemons, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { machineGone, reconnectMachine } from "@earendil-works/pi-roam/v1/server/environments";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import type { AgentPresence } from "./agent-tunnel.ts";
import {
	AlwaysOnKind,
	AlwaysOnMachine,
	AlwaysOnMachineId,
	ClientRow,
	Computer,
	RelayKind,
	RelaySwitch,
	RemoteRow,
	Setup,
	SystemTailscale,
	TailscaleClientMode,
	TailscaleStatus,
} from "./contract.ts";
import { Links, NOTHING_SHOWN, type Shown } from "./links.ts";
import { AgentBridge, type AgentBridgeValue, AlwaysOnChannels } from "./machine.ts";
import { entryName, hashOf, type Pairing, pairingCode, pairingOf, relayOf } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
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
const StoredClient = obj({ key: str(), name: str(), hash: str(), addedAt: EpochMs });

const Stored = alwaysOnPlugin.document("links", {
	schema: obj({ remotes: arr(StoredRemote), clients: arr(StoredClient) }),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ remotes: [], clients: [] }),
});

/** Separate v1 document for machine-sharing prefs & client machine ids so existing `links` stores upgrade cleanly. */
const MachinePrefs = alwaysOnPlugin.document("machine-prefs", {
	schema: obj({
		sharedRemotes: arr(str()),
		machines: arr(obj({ key: str(), thing: AlwaysOnMachineId })),
	}),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ sharedRemotes: [], machines: [] }),
});

/** Separate v1 document for relay selection & per-remote relay metadata so existing `links` stores upgrade cleanly. */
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

/** Separate v1 document for per-remote Tailscale client mode (`system` vs `embedded`) so v0.4.0 `relay-prefs` keeps its schema. */
const TsClientModes = alwaysOnPlugin.document("ts-client-modes", {
	schema: obj({
		modes: arr(obj({ id: str(), mode: TailscaleClientMode })),
	}),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ modes: [] }),
});

/** Separate v1 document for opt-in direct tailnet HTTPS (`:443` over MagicDNS) when sharing via Tailscale; OFF by default. */
const TsHttpsPrefs = alwaysOnPlugin.document("ts-https-prefs", {
	schema: obj({ enabled: bool() }),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ enabled: false }),
});

/** What the thing, the relay, the setup and the machine kind share. Server only; it checks no caller. */
export const Engine = alwaysOnPlugin.local("engine", {
	version: 1,
	params: {},
	members: {
		computer: Computer,
		systemTailscale: SystemTailscale,
		tailscale: TailscaleStatus,
		shareRelay: RelayKind,
		tailscaleHttps: bool(),
		httpsHost: union([str(), nul()]),
		remotes: arr(RemoteRow),
		clients: arr(ClientRow),
		setup: Setup,
		relaySwitch: RelaySwitch,
		/** The hashes of the tokens let in (including any active relay-switch token). */
		hashes: arr(str()),
		online: arr(str()),
		pair: method(obj({ code: str() }), str()),
		setOn: method(obj({ id: str(), on: bool() }), nul()),
		setShareMachine: method(obj({ id: str(), share: bool() }), nul()),
		updateRemote: method(obj({ id: str() }), nul()),
		remove: method(obj({ id: str() }), nul()),
		revoke: method(obj({ key: str() }), nul()),
		look: method(obj({ target: str() }), nul()),
		trustHost: method(obj({}), nul()),
		install: method(obj({ pi: opt(str()), relay: opt(RelayKind) }), nul()),
		cancelSetup: method(obj({}), nul()),
		setShareRelay: method(obj({ relay: RelayKind }), nul()),
		setTailscaleHttps: method(obj({ enabled: bool() }), nul()),
		startTailscale: method(obj({ hostname: opt(str()) }), nul()),
		logoutTailscale: method(obj({}), nul()),
		refreshLocalTailscale: method(obj({}), nul()),
		switchRemoteRelay: method(obj({ id: str(), relay: RelayKind }), nul()),
		cancelSwitch: method(obj({}), nul()),
	},
});

export function serveEngine(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Engine, (_params, self) => {
		const stored = self.document(Stored);
		const prefs = self.document(MachinePrefs);
		const relayPrefs = self.document(RelayPrefs);
		const tsClientModes = self.document(TsClientModes);
		const tsHttpsPrefs = self.document(TsHttpsPrefs);
		const secrets = self.get(Secrets, {});
		const one = self.get(OneThing, { kind: AlwaysOnKind.name });
		const things = self.get(Things, {});
		const runtime = self.registry(ServerRuntime);
		const shown = self.writable<Shown>(NOTHING_SHOWN);
		const bridge = self.writable<AgentBridgeValue | undefined>(undefined);
		const live = Promise.withResolvers<Ctx<PiRoamPrincipal>>();
		let syncQueue = Promise.resolve();
		let ended = false;

		const handlePresence = (key: string, presence: AgentPresence) => {
			syncQueue = syncQueue
				.then(async () => {
					if (ended) return;
					const ctx = await live.promise;
					if (ended || ctx.abortSignal?.aborted) return;
					const client = stored.value.clients.find((each) => each.key === key);
					if (client === undefined) return;
					const mapped = prefs.value.machines.find((each) => each.key === key);
					if (presence.online) {
						if (mapped !== undefined && (await things.nameOf({ thing: mapped.thing }, ctx)) !== null) {
							await machineGone(mapped.thing, ctx);
							return;
						}
						const pi = await things.pi({}, ctx);
						const owner = await things.owner({}, ctx);
						const name = presence.name || client.name;
						const { thing } = await makeThing(
							things,
							AlwaysOnMachine,
							{ workspace: pi, name, input: { key }, by: { kind: "person", person: owner }, key },
							ctx,
						);
						await prefs.change((draft) => {
							draft.machines = draft.machines.filter((each) => each.key !== key);
							draft.machines.push({ key, thing });
						}, ctx);
					} else if (mapped !== undefined) {
						await (await ctx.get(AlwaysOnChannels, {})).closeMachine({ machine: mapped.thing }, ctx);
						await reconnectMachine(mapped.thing, ctx);
					}
				})
				.catch((error) => {
					if (!ended) reportError("always-on: machine sync failed", error, BACKGROUND_CONTEXT);
				});
		};

		const add = async (pairing: Pairing, ctx: Context, explicitTsMode?: TailscaleClientMode): Promise<string> => {
			const thing = one.thing.value;
			if (thing === "") throw new Error("the plugin is still starting; try again");
			const computer = hashOf(pairing.address);
			const value = new TextEncoder().encode(pairingCode(pairing));
			const secret = await secrets.put({ thing, value }, ctx);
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
			const relay = relayOf(pairing);
			const tsMode =
				relay === "tailscale"
					? (explicitTsMode ?? (links.value.systemTailscale !== null ? "system" : "embedded"))
					: undefined;
			const httpsUrl = relay === "tailscale" && pairing.dnsName ? `https://${pairing.dnsName}` : null;
			await relayPrefs.change((draft) => {
				draft.remoteRelays = draft.remoteRelays.filter((each) => each.id !== id);
				draft.remoteRelays.push({ id, relay, httpsUrl });
			}, ctx);
			await tsClientModes.change((draft) => {
				draft.modes = draft.modes.filter((each) => each.id !== id);
				if (tsMode !== undefined) draft.modes.push({ id, mode: tsMode });
			}, ctx);
			if (before !== undefined) await secrets.remove({ thing, token: before.secret as typeof secret }, ctx);
			return name;
		};

		const replaceRemote = async (
			id: string,
			pairing: Pairing,
			httpsUrl: string | null,
			tsMode: TailscaleClientMode | undefined,
			ctx: Context,
		): Promise<void> => {
			const thing = one.thing.value;
			if (thing === "") throw new Error("the plugin is still starting; try again");
			const before = stored.value.remotes.find((each) => each.id === id);
			if (before === undefined) throw new Error("remote not found");
			const computer = hashOf(pairing.address);
			const value = new TextEncoder().encode(pairingCode(pairing));
			const secret = await secrets.put({ thing, value }, ctx);
			await stored.change((draft) => {
				const row = draft.remotes.find((each) => each.id === id);
				if (row === undefined) return;
				row.computer = computer;
				row.secret = secret;
				row.on = true;
			}, ctx);
			const relay = relayOf(pairing);
			const resolvedHttps =
				relay === "tailscale" ? (httpsUrl ?? (pairing.dnsName ? `https://${pairing.dnsName}` : null)) : null;
			const resolvedTsMode = relay === "tailscale" ? (tsMode ?? "embedded") : undefined;
			await relayPrefs.change((draft) => {
				draft.remoteRelays = draft.remoteRelays.filter((each) => each.id !== id);
				draft.remoteRelays.push({ id, relay, httpsUrl: resolvedHttps });
			}, ctx);
			await tsClientModes.change((draft) => {
				draft.modes = draft.modes.filter((each) => each.id !== id);
				if (resolvedTsMode !== undefined) draft.modes.push({ id, mode: resolvedTsMode });
			}, ctx);
			await secrets.remove({ thing, token: before.secret as typeof secret }, ctx);
		};

		const letIn = async (
			{ key, name, hash }: { readonly key: string; readonly name: string; readonly hash?: string },
			ctx: Context,
		): Promise<string> => {
			const token = randomBytes(32).toString("base64url");
			const effectiveHash = hash ?? hashOf(token);
			await stored.change((draft) => {
				draft.clients = draft.clients.filter((each) => each.key !== key);
				draft.clients.push({ key, name: name.slice(0, 60), hash: effectiveHash, addedAt: epochNow() });
			}, ctx);
			return token;
		};

		const setShareRelay = async (relay: RelayKind, ctx: Context): Promise<void> => {
			if (relayPrefs.value.shareRelay === relay) return;
			await relayPrefs.change((draft) => {
				draft.shareRelay = relay;
			}, ctx);
		};

		const commitServerSwitch = async (
			args: {
				readonly relay: RelayKind;
				readonly key: string;
				readonly name: string;
				readonly hash: string;
				readonly oldKey?: string;
			},
			ctx: Context,
		): Promise<void> => {
			await relayPrefs.change((draft) => {
				draft.shareRelay = args.relay;
			}, ctx);
			await stored.change((draft) => {
				draft.clients = draft.clients.filter(
					(each) => each.key !== args.key && (args.oldKey === undefined || each.key !== args.oldKey),
				);
				draft.clients.push({ key: args.key, name: args.name.slice(0, 60), hash: args.hash, addedAt: epochNow() });
			}, ctx);
			if (args.oldKey !== undefined) {
				links.value.hub?.disconnectClient(args.oldKey);
				const mapped = prefs.value.machines.find((each) => each.key === args.oldKey);
				if (mapped !== undefined) {
					await prefs.change((draft) => {
						draft.machines = draft.machines.filter((each) => each.key !== args.oldKey);
					}, ctx);
					const liveCtx = await live.promise;
					await things.remove({ thing: mapped.thing }, liveCtx).catch(() => {});
				}
			}
		};

		const links = self.open(
			async () => {
				const opened = new Links({
					dataDir: runtime.value.dataDir,
					port: () => runtime.value.listening()?.port,
					daemon: () => piEnvDaemons().local,
					show: (next) => shown.set(next),
					onPresence: handlePresence,
					pairing: ({ secret }) =>
						withSecret(
							secrets,
							{ thing: one.thing.value as Exclude<typeof one.thing.value, "">, token: secret },
							(value) => pairingOf(new TextDecoder().decode(value)),
							BACKGROUND_CONTEXT,
						),
					letIn: (client) => letIn(client, BACKGROUND_CONTEXT),
					commitServerSwitch: (args) => commitServerSwitch(args, BACKGROUND_CONTEXT),
					setShareRelay: (relay) => setShareRelay(relay, BACKGROUND_CONTEXT),
					add: (pairing, tsMode) => add(pairing, BACKGROUND_CONTEXT, tsMode),
					replaceRemote: (id, pairing, httpsUrl, tsMode) =>
						replaceRemote(id, pairing, httpsUrl, tsMode, BACKGROUND_CONTEXT),
				});
				await opened.open();
				const hub = opened.hub;
				if (hub !== undefined) {
					bridge.set({
						openStream: (clientKey, piEnvToken, events, signal) =>
							hub.openStream(clientKey, piEnvToken, events, signal),
						isOnline: (clientKey) => hub.isOnline(clientKey),
					});
				}
				return opened;
			},
			async (opened) => {
				ended = true;
				await opened.close();
			},
		);
		self.contribute(AgentBridge, bridge);
		self.onLive(async (ctx) => {
			live.resolve(ctx);
			await untilAborted(ctx);
		});
		self.on(
			self.derive(
				[stored, prefs, relayPrefs, tsClientModes, tsHttpsPrefs, one.thing],
				([linksData, machinePrefs, rPrefs, modesDoc, httpsDoc, thing]) => ({
					links: linksData,
					sharedRemotes: machinePrefs.sharedRemotes,
					shareRelay: rPrefs.shareRelay,
					tailscaleHttps: httpsDoc.enabled,
					tailscaleHostname: rPrefs.tailscaleHostname,
					remoteRelays: rPrefs.remoteRelays,
					tsModes: modesDoc.modes,
					thing,
				}),
			),
			({ value }) => {
				// Without its thing there is no secret to read yet.
				if (value.thing === "") return;
				const shared = new Set(value.sharedRemotes);
				const relayMeta = new Map(value.remoteRelays.map((each) => [each.id, each]));
				const modeById = new Map(value.tsModes.map((each) => [each.id, each.mode]));
				const remotes = value.links.remotes.filter(({ on }) => on);
				void links.value.apply({
					shareRelay: value.shareRelay,
					tailscaleHttps: value.tailscaleHttps,
					tailscaleHostname: value.tailscaleHostname,
					remotes: remotes.map(({ id, name, port, secret }) => {
						const meta = relayMeta.get(id);
						const relay = meta?.relay ?? "tailcat";
						return {
							id,
							name,
							port,
							secret,
							shareMachine: shared.has(id),
							relay,
							tsMode: relay === "tailscale" ? (modeById.get(id) ?? "embedded") : undefined,
						};
					}),
					clients: value.links.clients.map(({ key, hash }) => ({ key, hash })),
				});
			},
		);

		return {
			computer: self.derive([shown], ([{ computer }]) => computer),
			systemTailscale: self.derive([shown], ([{ systemTailscale }]) => systemTailscale),
			tailscale: self.derive([shown], ([{ tailscale }]) => tailscale),
			shareRelay: self.derive([relayPrefs], ([{ shareRelay }]) => shareRelay),
			tailscaleHttps: self.derive([tsHttpsPrefs], ([{ enabled }]) => enabled),
			httpsHost: self.derive([shown], ([{ httpsHost }]) => httpsHost),
			setup: self.derive([shown], ([{ setup }]) => setup),
			relaySwitch: self.derive([shown], ([{ relaySwitch }]) => relaySwitch),
			remotes: self.derive(
				[stored, prefs, relayPrefs, tsClientModes, shown],
				([
					{ remotes },
					{ sharedRemotes },
					{ remoteRelays },
					{ modes },
					{ links: states, machineLinks, versions },
				]) => {
					const shared = new Set(sharedRemotes);
					const relayMeta = new Map(remoteRelays.map((each) => [each.id, each]));
					const modeById = new Map(modes.map((each) => [each.id, each.mode]));
					return remotes.map(({ id, name, on }) => {
						const shareMachine = shared.has(id);
						const meta = relayMeta.get(id);
						const relay = meta?.relay ?? "tailcat";
						return {
							id,
							name,
							on,
							relay,
							...(relay === "tailscale" ? { tsMode: modeById.get(id) ?? ("embedded" as const) } : {}),
							httpsUrl: meta?.httpsUrl ?? null,
							link: on ? (states[id] ?? { kind: "connecting" as const }) : { kind: "off" as const },
							shareMachine,
							machineLink: on && shareMachine ? (machineLinks[id] ?? "connecting") : "off",
							serverVersion: on ? (versions[id] ?? null) : null,
						};
					});
				},
			),
			clients: self.derive([stored, shown], ([{ clients }, { online }]) => {
				const set = new Set(online);
				return clients.map(({ key, name, addedAt }) => ({ key, name, addedAt, online: set.has(key) }));
			}),
			hashes: self.derive([stored, shown], ([{ clients }, { extraHashes }]) => [
				...clients.map(({ hash }) => hash),
				...extraHashes,
			]),
			online: self.derive([shown], ([{ online }]) => [...online]),
			pair: ({ code }, ctx) => add(pairingOf(code), ctx),
			setOn: async ({ id, on }, ctx) => {
				await stored.change((draft) => {
					const row = draft.remotes.find((each) => each.id === id);
					if (row !== undefined) row.on = on;
				}, ctx);
				return null;
			},
			setShareMachine: async ({ id, share }, ctx) => {
				if (!stored.value.remotes.some((each) => each.id === id)) throw new Error("remote not found");
				await prefs.change((draft) => {
					draft.sharedRemotes = draft.sharedRemotes.filter((each) => each !== id);
					if (share) draft.sharedRemotes.push(id);
				}, ctx);
				return null;
			},
			updateRemote: async ({ id }) => {
				await links.value.updateRemote(id);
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
				const thing = one.thing.value;
				if (row !== undefined && thing !== "") await secrets.remove({ thing, token: row.secret as never }, ctx);
				return null;
			},
			revoke: async ({ key }, ctx) => {
				await stored.change((draft) => {
					draft.clients = draft.clients.filter((each) => each.key !== key);
				}, ctx);
				links.value.hub?.disconnectClient(key);
				const mapped = prefs.value.machines.find((each) => each.key === key);
				if (mapped !== undefined) {
					await prefs.change((draft) => {
						draft.machines = draft.machines.filter((each) => each.key !== key);
					}, ctx);
					await things.remove({ thing: mapped.thing }, ctx);
				}
				return null;
			},
			look: async ({ target }) => {
				links.value.look(target);
				return null;
			},
			trustHost: async () => {
				await links.value.trustHost();
				return null;
			},
			install: async ({ pi, relay }) => {
				links.value.install(pi, relay ?? "tailcat");
				return null;
			},
			cancelSetup: async () => {
				links.value.cancelSetup();
				return null;
			},
			setShareRelay: async ({ relay }, ctx) => {
				await setShareRelay(relay, ctx);
				return null;
			},
			setTailscaleHttps: async ({ enabled }, ctx) => {
				await tsHttpsPrefs.change((draft) => {
					draft.enabled = enabled;
				}, ctx);
				return null;
			},
			startTailscale: async ({ hostname }, ctx) => {
				if (hostname !== undefined && hostname.trim() !== "") {
					const clean = hostname
						.trim()
						.toLowerCase()
						.replace(/[^a-z0-9-]+/g, "-")
						.replace(/^-+|-+$/g, "")
						.slice(0, 63);
					if (clean !== "") {
						await relayPrefs.change((draft) => {
							draft.tailscaleHostname = clean;
						}, ctx);
					}
				}
				await links.value.startTailscale(hostname);
				return null;
			},
			logoutTailscale: async () => {
				await links.value.logoutTailscale();
				return null;
			},
			refreshLocalTailscale: async () => {
				await links.value.refreshLocalTailscale();
				return null;
			},
			switchRemoteRelay: async ({ id, relay }) => {
				links.value.switchRemoteRelay(id, relay);
				return null;
			},
			cancelSwitch: async () => {
				links.value.cancelSwitch();
				return null;
			},
		};
	});
}
