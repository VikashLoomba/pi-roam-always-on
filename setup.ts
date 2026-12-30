// Setting another computer up over this one's SSH (`RemoteSetup`): looking for its Pis, the owner's answers, then the
// steps of `ssh.ts`, one setup at a time. Each step ends in a state of `Setup`. Server code of this plugin only.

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
import { RelayKind, Setup, type TailscaleClientMode } from "./contract.ts";
import { LinksStore } from "./links-store.ts";
import { LocalTailscale } from "./local-tailscale.ts";
import { ownName } from "./own-name.ts";
import { pairingCode } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import {
	type HostKeys,
	hostKeys,
	inspectRemote,
	provisionRemote,
	type Target,
	targetOf,
	trust,
	UnknownHost,
} from "./ssh.ts";
import { TailcatClient } from "./tailcat-client.ts";
import { TailscaleNode } from "./tailscale-node.ts";

/** A setup of another computer over SSH. */
export const RemoteSetup = alwaysOnPlugin.local("setup", {
	version: 1,
	params: {},
	members: {
		now: Setup,
		/** Looks for Pis on `target`. */
		look: method(obj({ target: str() }), nul()),
		/** Records the shown keys of an unknown computer as known, and looks again. */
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
				.then(show, (error: Error) => {
					const lines = now.value.kind === "running" ? now.value.lines : [];
					show({ kind: "failed", target, problem: error.message, lines });
				});
		};

		const look = (text: string) => {
			const target = targetOf(text);
			looked = target;
			start(text, async (context, show) => {
				show({ kind: "looking", target: text });
				try {
					const { installed, pis } = await inspectRemote(target, context.abortSignal!, LOOK_MS);
					return { kind: "choose", target: text, installed, pis };
				} catch (error) {
					if (!(error instanceof UnknownHost)) throw error;
					keys = await hostKeys(target);
					return { kind: "unknownHost", target: text, fingerprints: [...keys.fingerprints] };
				}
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
				throw new Error("Sign in this computer's embedded Tailscale node first.");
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
				if (value.kind !== "unknownHost" || keys === undefined) throw new Error("no computer to trust");
				const shown = keys;
				keys = undefined;
				await trust(shown);
				look(value.target);
				return null;
			},
			install: async ({ pi, relay }) => {
				const { value } = now;
				const target = looked;
				if (value.kind !== "choose" || target === undefined) throw new Error("look for the computer's Pis first");
				if (pi !== null && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(pi)) throw new Error("not a Pi's name");
				const { target: text } = value;
				start(text, async (context, show) => {
					let lines: string[] = [];
					let authUrl: string | undefined;
					const running = () =>
						show({ kind: "running", target: text, lines, ...(authUrl === undefined ? {} : { authUrl }) });
					running();
					const { key, tsMode } = await keyOver(relay, context);
					const pairing = await provisionRemote({
						target,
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
					});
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
