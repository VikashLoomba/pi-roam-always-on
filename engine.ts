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
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import { makeThing, OneThing, piEnvDaemons, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { machineGone, reconnectMachine } from "@earendil-works/pi-roam/v1/server/environments";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import type { AgentPresence } from "./agent-tunnel.ts";
import { AlwaysOnKind, AlwaysOnMachine, AlwaysOnMachineId, ClientRow, Computer, RemoteRow, Setup } from "./contract.ts";
import { Links, NOTHING_SHOWN, type Shown } from "./links.ts";
import { AgentBridge, type AgentBridgeValue, AlwaysOnChannels } from "./machine.ts";
import { entryName, hashOf, type Pairing, pairingCode, pairingOf } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { freePort } from "./remote.ts";

const StoredRemote = obj({
	id: str(),
	name: str(),
	on: bool(),
	/** The port its page opens at here: kept, since a browser's sign-in belongs to it. */
	port: int(),
	/** Its tailcat address's hash: the same computer paired again renews its row. */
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

/** What the thing, the relay, the setup and the machine kind share. Server only; it checks no caller. */
export const Engine = alwaysOnPlugin.local("engine", {
	version: 1,
	params: {},
	members: {
		computer: Computer,
		remotes: arr(RemoteRow),
		clients: arr(ClientRow),
		setup: Setup,
		/** The hashes of the tokens let in. */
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
		install: method(obj({ pi: opt(str()) }), nul()),
		cancelSetup: method(obj({}), nul()),
	},
});

export function serveEngine(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Engine, (_params, self) => {
		const stored = self.document(Stored);
		const prefs = self.document(MachinePrefs);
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

		const add = async (pairing: Pairing, ctx: Context): Promise<string> => {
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
			await stored.change((draft) => {
				const row = draft.remotes.find((each) => each.computer === computer);
				if (row !== undefined) {
					row.secret = secret;
					row.on = true;
					name = row.name;
					return;
				}
				const base = entryName(pairing.name);
				const taken = new Set(["default", ...folders, ...draft.remotes.map((each) => each.name)]);
				name = base;
				for (let count = 2; taken.has(name); count++) name = `${base}-${count}`;
				draft.remotes.push({ id: randomUUID(), name, on: true, port, computer, secret });
			}, ctx);
			if (before !== undefined) await secrets.remove({ thing, token: before.secret as typeof secret }, ctx);
			return name;
		};

		const letIn = async ({ key, name }: { key: string; name: string }, ctx: Context): Promise<string> => {
			const token = randomBytes(32).toString("base64url");
			await stored.change((draft) => {
				draft.clients = draft.clients.filter((each) => each.key !== key);
				draft.clients.push({ key, name: name.slice(0, 60), hash: hashOf(token), addedAt: epochNow() });
			}, ctx);
			return token;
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
					add: (pairing) => add(pairing, BACKGROUND_CONTEXT),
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
			self.derive([stored, prefs, one.thing], ([linksData, machinePrefs, thing]) => ({
				links: linksData,
				sharedRemotes: machinePrefs.sharedRemotes,
				thing,
			})),
			({ value }) => {
				// Without its thing there is no secret to read yet.
				if (value.thing === "") return;
				const shared = new Set(value.sharedRemotes);
				const remotes = value.links.remotes.filter(({ on }) => on);
				void links.value.apply({
					remotes: remotes.map(({ id, name, port, secret }) => ({
						id,
						name,
						port,
						secret,
						shareMachine: shared.has(id),
					})),
					clients: value.links.clients.map(({ key, hash }) => ({ key, hash })),
				});
			},
		);

		return {
			computer: self.derive([shown], ([{ computer }]) => computer),
			setup: self.derive([shown], ([{ setup }]) => setup),
			remotes: self.derive(
				[stored, prefs, shown],
				([{ remotes }, { sharedRemotes }, { links: states, machineLinks, versions }]) => {
					const shared = new Set(sharedRemotes);
					return remotes.map(({ id, name, on }) => {
						const shareMachine = shared.has(id);
						return {
							id,
							name,
							on,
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
			hashes: self.derive([stored], ([{ clients }]) => clients.map(({ hash }) => hash)),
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
			install: async ({ pi }) => {
				links.value.install(pi);
				return null;
			},
			cancelSetup: async () => {
				links.value.cancelSetup();
				return null;
			},
		};
	});
}
