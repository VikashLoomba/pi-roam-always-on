// This Pi shared with the computers let in (`Sharing`), as the Radius plugin's `RadiusRemote` shares it through Radius:
// the gate behind the tunnel and the computers' gateway on Pi Roam's own server, the tunnel itself over tailcat or this Pi's Tailscale node, and
// This device's port forwards on it. What is shared, and with whom, is the store's; it follows each change.
//
// Another computer's switch of its relay runs here too: the new relay is served beside the current one for the computer
// that asked, until it reached this Pi over it and commits, or gives up (`relay-switch.ts` is its end).

import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
	arr,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	type FacetHost,
	mapShared,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	reportError,
	type Static,
	str,
	until,
	untilAborted,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { MachineForwards } from "@earendil-works/pi-roam/v1/ports";
import { Http, type HttpContribution, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { type ForwardCarrier, ForwardCarriers } from "@earendil-works/pi-roam/v1/server/ports";
import { SignInFlow } from "@earendil-works/pi-roam/v1/server/sign-in";
import { type AgentGateway, Agents } from "./channel.ts";
import { RelayKind } from "./contract.ts";
import { deviceCarrier, forwardOf } from "./device-carrier.ts";
import { DeviceForwardsStore, MAX_FORWARDS } from "./device-forwards.ts";
import { ForwardProxy } from "./forward-proxy.ts";
import { GateServer } from "./gate.ts";
import { Gateway } from "./gateway.ts";
import { LinksStore } from "./links-store.ts";
import { MachinePorts } from "./machine-ports.ts";
import { messages } from "./messages.ts";
import { log, ownName } from "./own-name.ts";
import { hashOf, pairingCode } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError } from "./problems.ts";
import { Queue } from "./queue.ts";
import { identityOf } from "./remote-identities.ts";
import { addressIn, Share } from "./share.ts";
import { AlwaysOnSync } from "./sync.ts";
import { ownDir, TailcatClient } from "./tailcat-client.ts";
import { addressOf, permitsHttps, reachable, TailscaleNode } from "./tailscale-node.ts";

/** A computer let in: its key and its token's hash. */
const Paired = obj({ key: str(), hash: str() });

/** A computer connected as a machine: its key, and the name it gave (`""`: none). */
const Online = obj({ key: str(), name: str() });

/** This Pi shared with the computers let in. */
export const Sharing = alwaysOnPlugin.local("sharing", {
	version: 1,
	params: {},
	members: {
		/** The computers let in now, the one switching its relay among them: what their requests are known by. */
		paired: arr(Paired),
		/** The computers connected as machines now. */
		online: arr(Online),
		/** The pairing code that reaches this Pi over `relay` with `token`; refused while the relay has no address. */
		code: method(obj({ relay: RelayKind, token: str() }), str()),
		/** Answers once this Pi is served as the store says now. */
		served: method(obj({}), nul()),
		/** Ends every sign-in made as the computer of `key`. */
		endSignIns: method(obj({ key: str() }), nul()),
	},
});

/** A computer's switch of its relay under way: what it is let in by over the new one. */
type Pending = {
	readonly relay: RelayKind;
	readonly key: string;
	readonly name: string;
	readonly token: string;
	readonly hash: string;
};

/** How long a computer may take to reach this Pi over its new relay. */
const SWITCH_MS = 10 * 60_000;

/** How long a computer asking for Tailscale is kept waiting for this Pi's sign-in address before it asks again. */
const SIGN_IN_MS = 6_000;

const NO_CARRIERS: readonly ForwardCarrier[] = [];

/** This device forwards while this Pi is shared. */
const READY: MachineForwards["status"] = { kind: "ready" };

/** Serves `Sharing` on `host`. */
export function serveSharing(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Sharing, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		const links = self.get(LinksStore, {});
		const tailcat = self.get(TailcatClient, {});
		const tailscale = self.get(TailscaleNode, {});
		const store = self.get(DeviceForwardsStore, {});
		const ports = self.registry(MachinePorts);
		const live = Promise.withResolvers<Ctx<PiRoamPrincipal>>();
		// The object's own context while it is live; nothing of it is written once that ended.
		let own: Context | undefined;
		const port = () => runtime.value.listening()?.port;

		const online = self.writable<Static<typeof Online>[]>([]);
		// This device's forwards, on the paired computers' links. Index `by_port`, read whole: at most `MAX_FORWARDS`.
		const rows = self.liveQuery(store.forwards.all, {}, { first: MAX_FORWARDS });
		// A row that did not change keeps its forward's object, so another's change re-sends none to the followers.
		const shown = mapShared(forwardOf);
		const forwards = self.derive(
			[rows],
			([{ rows: now }]): MachineForwards => ({ status: READY, forwards: shown(now) }),
		);
		const taken = (wanted: number) => ports.value.some((each) => each.port === wanted);
		const carriers = [deviceCarrier({ forwards, store, port, taken })];
		// Only a Pi with computers let in has anywhere to forward to.
		const carried = self.writable(NO_CARRIERS);
		self.on(links.clients, ({ value }) => carried.set(value.length > 0 ? carriers : NO_CARRIERS));
		self.contribute(ForwardCarriers, carried);

		const pending = self.writable<Pending | null>(null);
		let expiry: NodeJS.Timeout | undefined;
		const paired = () => [...links.clients.value, ...(pending.value === null ? [] : [pending.value])];

		/** The port this Pi's server listens on: plugins run a moment before it does. */
		const listening = async (context: Context): Promise<number> => {
			for (;;) {
				const now = port();
				if (now !== undefined) return now;
				await sleep(100, undefined, { signal: context.abortSignal });
			}
		};

		const servers = self.open(
			async () => {
				const gateway = new Gateway({
					connected: (hosts) => {
						if (!own?.abortSignal?.aborted) online.set([...hosts]);
					},
				});
				const proxy = new ForwardProxy({
					gateway,
					port,
					ports: (computer) => ports.value.filter((each) => each.computer === computer).map((each) => each.port),
				});
				const gate = await GateServer.open({
					dataDir: runtime.value.dataDir,
					hashes: () => paired().map(({ hash }) => hash),
					port: async () => listening(await live.promise),
					forwards: (hash) => {
						const viewer = paired().find((each) => each.hash === hash)?.key;
						return [
							...rows.value.rows.filter((row) => row.port !== port()).map((row) => ({ ...row, computer: "" })),
							// A computer's own ports are on its `localhost` already.
							...ports.value.filter(({ computer }) => computer !== viewer),
						];
					},
					serve: (client, forward, rest) => proxy.serve(client, forward, rest),
					hooks: { relayStatus, relayPrepare, relayCommit, relayAbort },
				});
				const sockets = { ...gateway.http.sockets, ...proxy.sockets };
				const served: HttpContribution = { ...gateway.http, sockets };
				return { gateway, gate, served, share: undefined as Share | undefined, made: "" };
			},
			async (opened) => {
				clearTimeout(expiry);
				// The held links first, as the Radius plugin ends its own: a computer whose tunnel just stops isn't told.
				await opened.gate.close();
				opened.gateway.close();
				await queue.run(async () => opened.share?.close());
			},
		);
		const agents = self.writable<AgentGateway | undefined>(undefined);
		self.contribute(Agents, agents);
		// Nothing until it is known who is let in.
		const http = self.writable<HttpContribution>({});
		self.contribute(Http, http);
		self.on(rows, () => servers.value.gate.changed());
		self.on(ports, () => servers.value.gate.changed());

		// One change of what is served at a time.
		const queue = new Queue();
		/** Serves this Pi over its relay to the computers let in, and over a pending switch's to its computer. */
		const reconcile = () =>
			queue.run(async () => {
				const context = await live.promise;
				if (context.abortSignal?.aborted) return;
				const { gateway, gate, served } = servers.value;
				const relay = links.shareRelay.value;
				const over = (kind: RelayKind) => [
					...(relay === kind ? links.clients.value : []),
					...(pending.value?.relay === kind ? [pending.value] : []),
				];
				gateway.setClients(paired().map(({ key, hash }) => ({ key, hash })));
				if (http.value !== served) http.set(served);
				/** Reports what kept `relay` from serving; what the object's end cut short is no failure. */
				const failed = (relay: RelayKind, error: unknown) => {
					if (!context.abortSignal?.aborted)
						reportError(`always-on: this Pi isn't served over ${relay}`, error, context);
				};
				await overTailcat(over("tailcat"), context).catch((error: unknown) => failed("tailcat", error));
				const onTailscale = relay === "tailscale" || pending.value?.relay === "tailscale";
				try {
					await tailscale.use({ by: "sharing", on: onTailscale }, context);
					const state = tailscale.node.value;
					const spec = !onTailscale
						? null
						: {
								page: await listening(context),
								gate: gate.path,
								https: links.tailscaleHttps.value && state !== null && permitsHttps(state),
								allowedPeers: over("tailscale").map(({ key }) => key),
							};
					await tailscale.serve({ spec }, context);
				} catch (error) {
					failed("tailscale", error);
				}
			});
		const overTailcat = async (
			clients: readonly { readonly key: string; readonly hash: string }[],
			context: Context,
		) => {
			const opened = servers.value;
			const made = clients.map(({ key, hash }) => `${key} ${hash}`).join("\n");
			if (opened.made === made) return;
			// Told before their tunnel goes.
			if (opened.share !== undefined) opened.gate.endLinks();
			await opened.share?.close();
			opened.share = undefined;
			opened.made = "";
			if (clients.length === 0) return;
			const { tailcat: program } = await tailcat.ready({}, context);
			opened.share = await Share.open({
				dataDir: runtime.value.dataDir,
				port: await listening(context),
				clients,
				gateSocket: opened.gate.path,
				tailcat: program,
				log: (line) => log("share", line),
			});
			opened.made = made;
		};
		// What the node's state changes in what it serves.
		const node = self.derive([tailscale.node], ([now]) =>
			now === null ? "" : `${now.state} ${now.nodeKey} ${permitsHttps(now)}`,
		);
		self.on(links.clients, reconcile);
		self.on(links.shareRelay, reconcile);
		self.on(links.tailscaleHttps, reconcile);
		self.on(node, reconcile);
		self.onLive(async (ctx) => {
			own = ctx;
			live.resolve(ctx);
			const { gateway } = servers.value;
			agents.set({
				openSocket: (key, open, signal) => gateway.openSocket(key, open, signal),
				isOnline: (key) => gateway.isOnline(key),
			});
			await untilAborted(ctx);
		});

		const code = async (
			{ relay, token }: { readonly relay: RelayKind; readonly token: string },
			context: Context,
		) => {
			const common = { token, port: await listening(context), name: ownName() };
			if (relay === "tailcat") {
				const { tailcat: program } = await tailcat.ready({}, context);
				return pairingCode({ address: await addressIn(await ownDir(runtime.value.dataDir), program), ...common });
			}
			const state = tailscale.node.value;
			if (state === null || !reachable(state)) throw alwaysOnError(messages.message("signInNode"), "");
			const dnsName = links.tailscaleHttps.value && permitsHttps(state) ? state.certDomains[0] : undefined;
			return pairingCode({
				relay: "tailscale",
				address: addressOf(state)!,
				...(dnsName === undefined ? {} : { dnsName: dnsName.replace(/\.$/, "") }),
				...common,
			});
		};
		const endSignIns = async (key: string, ctx: Ctx<PiRoamPrincipal>) => {
			const { provider, subject } = identityOf({ key });
			await (await ctx.get(SignInFlow, {})).revokeIdentity({ provider, subject }, ctx);
		};

		// A computer's switch of its relay, asked over the gate it reaches this Pi by now.
		const forget = () => {
			clearTimeout(expiry);
			pending.set(null);
		};
		const relayStatus = async () => ({ relay: links.shareRelay.value, tailscale: tailscale.status.value });
		const relayPrepare = async ({ relay, key, name }: Record<string, unknown>): Promise<unknown> => {
			if (relay !== "tailcat" && relay !== "tailscale") throw new Error("relay must be tailcat or tailscale");
			if (typeof key !== "string" || !/^nodekey:[0-9a-f]{64}$/.test(key)) throw new Error("invalid client key");
			const context = await live.promise;
			if (relay === "tailscale") {
				await tailscale.use({ by: "pairing", on: true }, context);
				// Its first ask waits a little, so it brings the sign-in address.
				const soon = withAbortSignal(AbortSignal.timeout(SIGN_IN_MS), context);
				await until(tailscale.node, (now) => now !== null && (reachable(now) || now.authUrl !== null), soon).catch(
					() => {},
				);
				const state = tailscale.node.value;
				if (state === null || !reachable(state)) return { status: "needs-login", authUrl: state?.authUrl ?? null };
			}
			const known = pending.value;
			if (known === null || known.relay !== relay || known.key !== key) {
				forget();
				const token = randomBytes(32).toString("base64url");
				const label = typeof name === "string" && name !== "" ? name.slice(0, 60) : "Computer";
				pending.set({ relay, key, name: label, token, hash: hashOf(token) });
				// The object may have ended meanwhile.
				expiry = setTimeout(() => void relayAbort().catch(() => {}), SWITCH_MS);
			}
			await reconcile();
			await tailscale.use({ by: "pairing", on: false }, context);
			const token = pending.value?.token;
			if (token === undefined) throw new Error("the relay switch ended");
			return { status: "ready", code: await code({ relay, token }, context), httpsUrl: tailscale.httpsUrl.value };
		};
		const relayCommit = async ({ relay, keepKey, oldKey }: Record<string, unknown>): Promise<unknown> => {
			const switching = pending.value;
			if (switching === null) throw new Error("no pending relay switch");
			if (relay !== switching.relay || keepKey !== switching.key) throw new Error("relay switch mismatch");
			const context = await live.promise;
			const { key, name, hash } = switching;
			const left = typeof oldKey === "string" && oldKey !== key ? oldKey : null;
			// The same computer under another key: a machine of it deleted by hand stays deleted.
			if (left !== null) {
				// Let go of at once: the sync holds this object.
				const sync = await context.get(AlwaysOnSync, {});
				await sync.moved({ from: left, to: key }, context).finally(() => sync.release());
			}
			await links.switchShare({ relay: switching.relay, key, name, hash, oldKey: left }, context);
			forget();
			if (left !== null)
				await endSignIns(left, context).catch((error: unknown) =>
					reportError("always-on: ending a computer's sign-ins", error, BACKGROUND_CONTEXT),
				);
			return { ok: true };
		};
		const relayAbort = async (): Promise<unknown> => {
			forget();
			await tailscale.use({ by: "pairing", on: false }, await live.promise);
			await reconcile();
			return { ok: true };
		};

		return {
			paired: self.derive([links.clients, pending], ([clients, switching]) =>
				[...clients, ...(switching === null ? [] : [switching])].map(({ key, hash }) => ({ key, hash })),
			),
			online: self.derive([online], ([now]) => now),
			code: (args, ctx) => code(args, ctx),
			served: async () => {
				await reconcile();
				return null;
			},
			endSignIns: async ({ key }, ctx) => {
				await endSignIns(key, ctx);
				return null;
			},
		};
	});
}
