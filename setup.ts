// Setting another computer up over this one's SSH (`RemoteSetup`): looking for its Pis, the owner's answers, then the
// steps of `ssh.ts`, one setup at a time. Each step ends in a state of `Setup`. Server code of this plugin only.

import { join } from "node:path";
import {
	type Context,
	type FacetHost,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	str,
	union,
	untilAborted,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { RelayKind, Setup, type TailscaleClientMode } from "./contract.ts";
import { LinksStore } from "./links-store.ts";
import { LocalTailscale } from "./local-tailscale.ts";
import { messages } from "./messages.ts";
import { ownName } from "./own-name.ts";
import { pairingCode } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError } from "./problems.ts";
import {
	addressOf,
	type HostKeys,
	hostKeysOf,
	inspectRemote,
	overSsh,
	provisionRemote,
	sshProblemOf,
	type Target,
	targetOf,
	trust,
} from "./ssh.ts";
import { TailcatClient } from "./tailcat-client.ts";
import { TailscaleNode } from "./tailscale-node.ts";

/** A setup of another computer over SSH. */
export const RemoteSetup = alwaysOnPlugin.local("setup", {
	version: 2,
	params: {},
	members: {
		now: Setup,
		/** Looks for Pis on `target`. */
		look: method(obj({ target: str() }), nul()),
		/** Trusts the shown keys of an unknown computer, and looks again. */
		trustHost: method(obj({}), nul()),
		/** Sets the looked-at computer up with its Pi `pi` (`null`: the one that runs) over `relay`. */
		install: method(obj({ pi: union([str(), nul()]), relay: RelayKind }), nul()),
		/** Ends the setup under way, or clears what the last one left. */
		cancel: method(obj({}), nul()),
	},
});

const LOOK_MS = 60_000;

/** How many of the setup's lines show. */
const LINES = 12;

/** Serves `RemoteSetup` on `host`. */
export function serveSetup(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(RemoteSetup, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		const store = self.get(LinksStore, {});
		const local = self.get(LocalTailscale, {});
		const tailcat = self.get(TailcatClient, {});
		const node = self.get(TailscaleNode, {});
		const now = self.writable<Setup>({ kind: "idle" });
		const live = Promise.withResolvers<Context>();
		// The object's own context while it is live; nothing of it is written once that ended.
		let own: Context | undefined;
		const over = () => own?.abortSignal?.aborted === true;
		self.onLive(async (ctx) => {
			own = ctx;
			live.resolve(ctx);
			await untilAborted(ctx);
		});
		let running: AbortController | undefined;
		let looked: Target | undefined;
		let keys: HostKeys | undefined;

		/** Runs `step` for `target` in place of the one before; its state, or its failure, shows unless it was ended. */
		const start = (target: string, step: (context: Context, show: (state: Setup) => void) => Promise<Setup>) => {
			running?.abort();
			const stop = new AbortController();
			running = stop;
			const show = (state: Setup) => {
				if (running === stop && !over()) now.set(state);
			};
			void live.promise
				.then((ctx) => step(withAbortSignal(stop.signal, ctx), show))
				.then(show, (error: unknown) => {
					const lines = now.value.kind === "running" ? now.value.lines : [];
					show({ kind: "failed", target, problem: sshProblemOf(error), lines });
				});
		};

		/** Where `target` is reached; the keys Pi trusts are in a file of the plugin's own. */
		const addressTo = (target: Target) => addressOf(target, join(runtime.value.dataDir, "always-on", "known_hosts"));
		const look = (text: string) => {
			const target = targetOf(text);
			looked = target;
			start(text, async (context, show) => {
				show({ kind: "looking", target: text });
				const address = addressTo(target);
				const found = await hostKeysOf(address);
				if (found.match !== "trusted") {
					keys = found;
					const { match, fingerprints, trusted } = found;
					const shown = { fingerprints: [...fingerprints], trusted: [...trusted] };
					return { kind: "unknownHost", target: text, match, ...shown };
				}
				const { installed, pis } = await overSsh(address, (connection) =>
					inspectRemote(connection, context.abortSignal!, LOOK_MS),
				);
				return { kind: "choose", target: text, installed, pis };
			});
		};

		/** The key this computer is let in by over `relay`, and how it dials Tailscale. */
		const keyOver = async (
			relay: RelayKind,
			context: Context,
		): Promise<{ readonly key: string; readonly tsMode: TailscaleClientMode | undefined }> => {
			if (relay === "tailcat") return { key: (await tailcat.ready({}, context)).key, tsMode: undefined };
			const here = await local.refresh({}, context);
			if (here !== null) return { key: here.nodeKey, tsMode: "system" };
			await node.use({ by: "owner", on: true }, context);
			const state = node.node.value;
			if (state?.state !== "Running" || state.nodeKey === null)
				throw alwaysOnError(messages.message("signInNode"), "");
			return { key: state.nodeKey, tsMode: "embedded" };
		};

		return {
			now: self.derive([now], ([state]) => state),
			look: async ({ target }) => {
				look(target);
				return null;
			},
			trustHost: async () => {
				const { value } = now;
				if (value.kind !== "unknownHost" || keys === undefined || looked === undefined)
					throw alwaysOnError(messages.message("lookFirst"), "");
				const shown = keys;
				keys = undefined;
				await trust(addressTo(looked), shown);
				look(value.target);
				return null;
			},
			install: async ({ pi, relay }) => {
				const { value } = now;
				const target = looked;
				if (value.kind !== "choose" || target === undefined) throw alwaysOnError(messages.message("lookFirst"), "");
				if (pi !== null && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(pi)) throw new Error("not a Pi's name");
				const { target: text } = value;
				start(text, async (context, show) => {
					let lines: string[] = [];
					let authUrl: string | undefined;
					const running = () =>
						show({ kind: "running", target: text, lines, ...(authUrl === undefined ? {} : { authUrl }) });
					running();
					const { key, tsMode } = await keyOver(relay, context);
					const pairing = await overSsh(addressTo(target), (connection) =>
						provisionRemote(connection, {
							pi: pi ?? undefined,
							relay,
							clientKey: key,
							clientName: ownName(),
							onLine: (each) => {
								lines = [...lines, each].slice(-LINES);
								running();
							},
							onAuthUrl: (url) => {
								authUrl = url;
								running();
							},
							signal: context.abortSignal!,
						}),
					);
					const code = pairingCode(pairing);
					const name = await store.add({ code, ...(tsMode === undefined ? {} : { tsMode }) }, context);
					return { kind: "done", target: text, name };
				});
				return null;
			},
			cancel: async () => {
				running?.abort();
				running = undefined;
				now.set({ kind: "idle" });
				return null;
			},
		};
	});
}
