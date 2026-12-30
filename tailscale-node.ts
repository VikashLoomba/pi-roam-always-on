// This Pi's own Tailscale node (`TailscaleNode`), embedded (`ts-helper.ts`) and apart from any client the computer
// runs. It runs while someone uses it: the sharing over Tailscale, a remote dialed through it, a pairing under way, or
// the owner who started it. Server code of this plugin only.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	arr,
	bool,
	type Context,
	type FacetHost,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	type PiRoamPrincipal,
	type Problem,
	type Static,
	str,
	union,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { TailscaleStatus } from "./contract.ts";
import { LinksStore } from "./links-store.ts";
import { messages } from "./messages.ts";
import { log, ownName } from "./own-name.ts";
import { tsNodeHostname } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError, problemOf } from "./problems.ts";
import { Queue } from "./queue.ts";
import { ownDir, setupCommand } from "./tailcat-client.ts";
import { ensureTsHelper, INITIAL_TS_SERVE, TsNode, type TsServeStatus } from "./ts-helper.ts";

/** The node as its helper last told: how it stands, its sign-in address, and its names and addresses once it runs. */
export const NodeState = obj({
	state: str(),
	authUrl: union([str(), nul()]),
	dnsName: union([str(), nul()]),
	ipv4: union([str(), nul()]),
	ipv6: union([str(), nul()]),
	certDomains: arr(str()),
	tailnet: union([str(), nul()]),
	nodeKey: union([str(), nul()]),
	magicDns: bool(),
});

/** The node as its helper last told (see `NodeState`). */
export type NodeState = Static<typeof NodeState>;

/** Who uses the node: it runs while anyone does. */
const User = oneOf("owner", "sharing", "remotes", "pairing");

/** What the node serves to the peers let in: the Pi's page, the gate's socket, and tailnet HTTPS. */
const ServeSpec = obj({ page: int(), gate: str(), https: bool(), allowedPeers: arr(str()) });

/** This Pi's own Tailscale node. */
export const TailscaleNode = alwaysOnPlugin.local("tailscale-node", {
	version: 2,
	params: {},
	members: {
		/** The node while it is there; `null`: none runs. */
		node: union([NodeState, nul()]),
		/** Its helper's pid. */
		pid: union([int(), nul()]),
		/** How it stands, as the page shows it. */
		status: TailscaleStatus,
		/** Its direct tailnet HTTPS address, while it serves one. */
		httpsUrl: union([str(), nul()]),
		/** Uses the node as `by` (started, asked for as `hostname`), or no longer; answers once it is there, or gone. */
		use: method(obj({ by: User, on: bool(), hostname: opt(str()) }), nul()),
		/** Names the node `hostname` from now on; one that runs starts anew. */
		rename: method(obj({ hostname: str() }), nul()),
		/** Signs the node out and stops it, whoever uses it. */
		logout: method(obj({}), nul()),
		/** Serves `spec`, or nothing (`null`). */
		serve: method(obj({ spec: union([ServeSpec, nul()]) }), nul()),
		/** Forwards ports of this computer's loopback to ports of `address`, under `id`, in place of what it had. */
		forward: method(obj({ id: str(), address: str(), ports: arr(obj({ local: int(), remote: int() })) }), nul()),
		unforward: method(obj({ id: str() }), nul()),
	},
});

/** Whether others reach the node of `state`: running, with an address. */
export function reachable(state: NodeState): boolean {
	return state.state === "Running" && addressOf(state) !== null;
}

/** Where others reach the node of `state`; `null`: nowhere yet. */
export function addressOf({ ipv4, ipv6, dnsName }: NodeState): string | null {
	return ipv4 ?? ipv6 ?? dnsName;
}

/** Whether the node may serve tailnet HTTPS, as its tailnet permits. */
export function permitsHttps({ magicDns, certDomains }: NodeState): boolean {
	return magicDns && certDomains.length > 0;
}

/** What the node's helper is doing, apart from the node's own state. */
type Phase = { readonly kind: "off" | "starting" | "there" } | { readonly kind: "failed"; readonly problem: Problem };

/** The tailnet permits no HTTPS. */
const HTTPS_NOT_PERMITTED: Problem = { message: messages.message("tsHttpsUnavailable"), details: "" };

/** Why the node serves no HTTPS, by its helper's own words `note`. */
function httpsProblem(note: string | null): Problem | null {
	return note === null ? null : { message: messages.message("httpsFailed"), details: note };
}

/** Serves `TailscaleNode` on `host`. */
export function serveTailscaleNode(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(TailscaleNode, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		const links = self.get(LinksStore, {});
		const phase = self.writable<Phase>({ kind: "off" });
		const state = self.writable<NodeState | null>(null);
		const serving = self.writable<TsServeStatus>(INITIAL_TS_SERVE);
		const pid = self.writable<number | null>(null);
		const name = self.writable("");
		const live = Promise.withResolvers<Context>();
		// The object's own context while it is live; nothing of it is written once that ended.
		let own: Context | undefined;
		const over = () => own?.abortSignal?.aborted === true;
		const users = new Set<Static<typeof User>>();
		// Starts and stops one at a time: a stop never meets a start under way.
		const queue = new Queue();
		let node: TsNode | undefined;

		const start = async (hostname: string | undefined) => {
			if (node !== undefined) return;
			const { abortSignal } = await live.promise;
			phase.set({ kind: "starting" });
			try {
				const dir = await ownDir(runtime.value.dataDir);
				const binary = await ensureTsHelper(dir, (line) => log("tailscale", line), abortSignal);
				abortSignal?.throwIfAborted();
				const stateDir = join(dir, "tsnet");
				await mkdir(stateDir, { recursive: true, mode: 0o700 });
				name.set(hostname || name.value || links.tailscaleHostname.value || tsNodeHostname(ownName()));
				const opened: TsNode = new TsNode({
					binary,
					stateDir,
					hostname: name.value,
					log: (line) => log("tailscale", line),
					onState: (now) => {
						if (node !== opened || over()) return;
						state.set({ ...now, certDomains: [...now.certDomains] });
						pid.set(opened.pid ?? null);
					},
					onServe: (now) => {
						if (node === opened && !over()) serving.set(now);
					},
					onError: (message) => log("tailscale", message),
				});
				node = opened;
				state.set({ ...opened.state, certDomains: [...opened.state.certDomains] });
				pid.set(opened.pid ?? null);
				phase.set({ kind: "there" });
			} catch (error) {
				const problem = problemOf(error, messages.message("nodeFailed"));
				phase.set({ kind: "failed", problem });
				throw alwaysOnError(problem.message, problem.details);
			}
		};
		const stop = async (signOut = false) => {
			const running = node;
			node = undefined;
			if (running !== undefined) {
				if (signOut) await running.logout().catch(() => {});
				await running.close();
			}
		};
		const stopped = async (signOut = false) => {
			await stop(signOut);
			state.set(null);
			pid.set(null);
			serving.set(INITIAL_TS_SERVE);
			phase.set({ kind: "off" });
		};
		self.open(
			async () => undefined,
			() => queue.run(() => stop()),
		);
		self.onLive(async (ctx) => {
			own = ctx;
			live.resolve(ctx);
			await untilAborted(ctx);
		});

		const { shareRelay, tailscaleHttps } = links;
		const httpsUrl = self.derive([state, serving, shareRelay, tailscaleHttps], ([now, served, relay, wanted]) =>
			now !== null && relay === "tailscale" && wanted && permitsHttps(now) ? served.httpsUrl : null,
		);
		return {
			node: self.derive([state], ([now]) => now),
			pid: self.derive([pid], ([now]) => now),
			httpsUrl,
			status: self.derive(
				[phase, state, serving, name, httpsUrl, shareRelay, tailscaleHttps],
				([doing, now, served, hostname, url, relay, wanted]): TailscaleStatus => {
					if (doing.kind === "failed") return { kind: "failed", problem: doing.problem };
					if (doing.kind === "off") return { kind: "off" };
					if (doing.kind === "starting" || now === null) return { kind: "starting" };
					if (now.state === "NeedsLogin" || now.state === "NeedsMachineAuth")
						return { kind: "needsLogin", hostname, authUrl: now.authUrl };
					if (now.state !== "Running") return { kind: "starting" };
					const serves = relay === "tailscale" && wanted;
					return {
						kind: "running",
						hostname,
						dnsName: now.dnsName,
						ipv4: now.ipv4,
						httpsUrl: url,
						httpsNote: serves ? (permitsHttps(now) ? httpsProblem(served.httpsNote) : HTTPS_NOT_PERMITTED) : null,
						tailnet: now.tailnet,
						nodeKey: now.nodeKey,
						command: now.nodeKey === null ? "" : setupCommand(now.nodeKey, "tailscale"),
					};
				},
			),
			use: async ({ by, on, hostname }) => {
				if (on) users.add(by);
				else users.delete(by);
				await queue.run(async () => {
					if (users.size > 0) await start(hostname);
					else if (node !== undefined) await stopped();
				});
				return null;
			},
			rename: async ({ hostname }) => {
				await queue.run(async () => {
					if (hostname === name.value) return;
					name.set(hostname);
					if (node === undefined) return;
					await stopped();
					await start(hostname);
				});
				return null;
			},
			logout: async () => {
				users.clear();
				await queue.run(() => stopped(true));
				return null;
			},
			serve: async ({ spec }) => {
				if (spec === null) node?.unserve();
				else node?.serve(spec);
				return null;
			},
			forward: async ({ id, address, ports }) => {
				if (node === undefined) throw alwaysOnError(messages.message("signInNode"), "");
				await node.forward(id, address, ports);
				return null;
			},
			unforward: async ({ id }) => {
				node?.unforward(id);
				return null;
			},
		};
	});
}
