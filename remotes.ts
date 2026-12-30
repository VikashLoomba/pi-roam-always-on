// The remote Pis this one shows (`Remotes`): each one's link kept while the owner has it on (`remote.ts`), and how each
// stands. One link's failure leaves the others running. Server code of this plugin only.

import { readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	BACKGROUND_CONTEXT,
	type Context,
	type FacetHost,
	int,
	map,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	reportError,
	type Static,
	str,
	union,
	unknown,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import { OneThing, piEnvDaemons, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { AlwaysOnKind, LinkNow, MachineLinkState, RelayKind, TailscaleClientMode } from "./contract.ts";
import { type KeptRemote, LinksStore } from "./links-store.ts";
import { LocalTailscale } from "./local-tailscale.ts";
import { messages } from "./messages.ts";
import { log, ownName } from "./own-name.ts";
import { pairingOf, relayOf } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError, problemOf } from "./problems.ts";
import { Queue } from "./queue.ts";
import { Remote, type RemoteTransport } from "./remote.ts";
import { TailcatClient } from "./tailcat-client.ts";
import { TailscaleNode } from "./tailscale-node.ts";

/** A remote whose link runs: its name, its relay and how this computer dials it, and the key it is known there by. */
const RunningRemote = obj({
	name: str(),
	relay: RelayKind,
	tsMode: union([TailscaleClientMode, nul()]),
	key: str(),
});

/** The remote Pis this one shows. */
export const Remotes = alwaysOnPlugin.local("remotes-links", {
	version: 2,
	params: {},
	members: {
		/** How each remote's link stands, by id. */
		links: map(LinkNow),
		/** How this computer's own machine stands on each remote it is shared with. */
		machineLinks: map(MachineLinkState),
		/** Each connected remote's version of this plugin. */
		versions: map(str()),
		/** Adds the remote a pairing code names, dialed by the Tailscale client that runs here, if any; its name. */
		pair: method(obj({ code: str() }), str()),
		/** Remote `id` while its link runs. */
		running: method(obj({ id: str() }), union([RunningRemote, nul()])),
		/** Asks remote `id`'s gate `ask`, waiting at most `ms`. */
		ask: method(obj({ id: str(), ask: str(), args: unknown(), ms: int() }), unknown()),
		/** Updates this plugin on remote `id`. */
		update: method(obj({ id: str() }), nul()),
		/** Ends the links through this computer's own Tailscale node, which is about to sign out. */
		leaveNode: method(obj({}), nul()),
	},
});

/** A running link, what it was made of, and what `running` says of it. */
type Running = { readonly made: string; readonly remote: Remote; readonly says: Static<typeof RunningRemote> };

/** What a link that can't start, for no reason of the plugin's own, says. */
const LINK_FAILED = messages.message("linkFailed");

/** Serves `Remotes` on `host`. */
export function serveRemotes(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Remotes, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		const one = self.get(OneThing, { kind: AlwaysOnKind.name });
		const store = self.get(LinksStore, {});
		const local = self.get(LocalTailscale, {});
		const tailcat = self.get(TailcatClient, {});
		const node = self.get(TailscaleNode, {});
		const links = self.writable<Readonly<Record<string, LinkNow>>>({});
		const machineLinks = self.writable<Readonly<Record<string, MachineLinkState>>>({});
		const versions = self.writable<Readonly<Record<string, string>>>({});
		const running = new Map<string, Running>();
		const live = Promise.withResolvers<Context>();
		// The object's own context while it is live; nothing of it is written once that ended.
		let own: Context | undefined;
		const over = () => own?.abortSignal?.aborted === true;

		/** Sets, or takes out, entry `id` of `entries`; nothing once the object ended. */
		const set = <T>(entries: { value: Readonly<Record<string, T>>; set(now: Record<string, T>): void }) => {
			return (id: string, value: T | undefined) => {
				if (over()) return;
				const { [id]: _, ...others } = entries.value;
				entries.set(value === undefined ? others : { ...others, [id]: value });
			};
		};
		const setLink = set(links);
		const setMachineLink = set(machineLinks);
		const setVersion = set(versions);

		/** The folders of this computer's agents, one for each remote by its id. */
		const agentStates = () => join(runtime.value.dataDir, "always-on", "agents");
		/** Removes the folders of the remotes that are no more: their agents ended, their forwards with them. */
		const prune = async () => {
			for (const id of await readdir(agentStates()).catch(() => []))
				if (!store.remotes.value.some((each) => each.id === id))
					await rm(join(agentStates(), id), { recursive: true, force: true });
		};

		const end = async (id: string) => {
			const found = running.get(id);
			running.delete(id);
			await found?.remote.close();
		};

		/** How remote `id` at `address` is dialed over its relay, and the key it knows this computer by. */
		const dial = async (
			{ id, relay, tsMode }: KeptRemote,
			address: string,
			context: Context,
		): Promise<{ readonly transport: RemoteTransport; readonly key: string }> => {
			if (relay === "tailcat") {
				const { tailcat: program, key, keyFile } = await tailcat.ready({}, context);
				return { transport: { kind: "tailcat", tailcat: program, key: keyFile }, key };
			}
			if (tsMode === "system") {
				const here = local.node.value ?? (await local.refresh({}, context));
				if (here === null) throw alwaysOnError(messages.message("localTailscaleOff"), "");
				return { transport: { kind: "tailscale-direct" }, key: here.nodeKey };
			}
			await node.use({ by: "remotes", on: true }, context);
			const state = node.node.value;
			if (state?.state === "NeedsLogin" || state?.state === "NeedsMachineAuth")
				throw alwaysOnError(messages.message("signInNode"), "");
			if (state?.state !== "Running" || state.nodeKey === null)
				throw alwaysOnError(messages.message("nodeStarting"), "");
			const forwards = {
				pid: () => node.pid.value ?? undefined,
				forward: async (ports: readonly { readonly local: number; readonly remote: number }[]) => {
					await node.forward({ id, address, ports: [...ports] }, BACKGROUND_CONTEXT);
				},
				unforward: async () => {
					await node.unforward({ id }, BACKGROUND_CONTEXT);
				},
			};
			return { transport: { kind: "tailscale", node: forwards }, key: state.nodeKey };
		};

		const connect = async (kept: KeptRemote, context: Context) => {
			const { id, name, port, secret, shareMachine, tsMode } = kept;
			setLink(id, { kind: "connecting" });
			try {
				const pairing = pairingOf(await store.pairing({ secret }, context));
				const relay = relayOf(pairing);
				const { transport, key } = await dial({ ...kept, relay }, pairing.address, context);
				const remote = await Remote.open({
					name,
					pisDir: dirname(runtime.value.dataDir),
					pairing,
					port,
					transport,
					computerName: ownName(),
					shareMachine,
					daemon: piEnvDaemons().local,
					agentState: join(agentStates(), id),
					log: (line) => log(name, line),
					changed: (state) => setLink(id, state),
					machineChanged: (state) => setMachineLink(id, state),
					versionChanged: (version) => setVersion(id, version ?? undefined),
				});
				running.set(id, { made: madeOf(kept), remote, says: { name, relay, tsMode, key } });
			} catch (error) {
				// A start the object's end cut short is no failure.
				if (over()) return;
				setLink(id, { kind: "failed", problem: problemOf(error, LINK_FAILED) });
				reportError(`always-on: the link to ${name} did not start`, error, context);
			}
		};

		// One change of what runs at a time.
		const queue = new Queue();
		/** Runs the links the owner has on and no other; what runs as it should goes on, and one that failed is tried. */
		const reconcile = () =>
			queue.run(async () => {
				const context = await live.promise;
				// Without the plugin's thing there is no pairing to read yet.
				if (over() || one.thing.value === "") return;
				const wanted = store.remotes.value.filter(({ on }) => on);
				for (const [id, { made, remote }] of [...running]) {
					const kept = wanted.find((each) => each.id === id);
					if (kept !== undefined && madeOf(kept) === made) {
						await remote.setShareMachine(kept.shareMachine);
						continue;
					}
					await end(id);
				}
				for (const id of Object.keys(links.value)) {
					if (wanted.some((each) => each.id === id)) continue;
					setLink(id, undefined);
					setMachineLink(id, undefined);
					setVersion(id, undefined);
				}
				await prune();
				for (const kept of wanted) if (!running.has(kept.id)) await connect(kept, context);
				if (!wanted.some(({ relay, tsMode }) => relay === "tailscale" && tsMode === "embedded"))
					await node.use({ by: "remotes", on: false }, context);
			});
		self.open(
			async () => undefined,
			async () => {
				await queue.run(() => Promise.all([...running.keys()].map(end)));
			},
		);
		self.onLive(async (ctx) => {
			own = ctx;
			live.resolve(ctx);
			await untilAborted(ctx);
		});
		// A remote waiting for a Tailscale client or node is tried again as one comes.
		const dialed = self.derive([local.node, node.node], ([here, own]) => [
			here?.nodeKey ?? "",
			own?.state === "Running" ? (own.nodeKey ?? "") : "",
		]);
		self.on(store.remotes, reconcile);
		self.on(one.thing, reconcile);
		self.on(dialed, reconcile);

		const found = (id: string): Remote => {
			const { remote } = running.get(id) ?? {};
			if (remote === undefined) throw alwaysOnError(messages.message("remoteNotConnected"), "");
			return remote;
		};
		return {
			links: self.derive([links], ([now]) => now),
			machineLinks: self.derive([machineLinks], ([now]) => now),
			versions: self.derive([versions], ([now]) => now),
			pair: async ({ code }, ctx) =>
				store.add({ code, tsMode: local.node.value === null ? "embedded" : "system" }, ctx),
			running: async ({ id }) => running.get(id)?.says ?? null,
			ask: async ({ id, ask, args, ms }) => (await found(id).ask(ask, args ?? undefined, ms)) ?? null,
			update: async ({ id }) => {
				const remote = found(id);
				await remote.updatePlugin().catch((error: unknown) => {
					const text = error instanceof Error ? error.message : String(error);
					throw alwaysOnError(messages.message("updateFailed", text), text);
				});
				return null;
			},
			leaveNode: async () => {
				await queue.run(async () => {
					for (const [id, { says }] of [...running]) {
						if (says.relay !== "tailscale" || says.tsMode === "system") continue;
						await end(id);
						setLink(id, { kind: "failed", problem: { message: messages.message("signInNode"), details: "" } });
						setMachineLink(id, "off");
						setVersion(id, undefined);
					}
				});
				return null;
			},
		};
	});
}

/** What a remote's link is made of: everything but `shareMachine`, which changes in place. */
function madeOf({ id, name, port, secret, relay, tsMode }: KeptRemote): string {
	return JSON.stringify({ id, name, port, secret, relay, tsMode });
}
