// Moving a connected remote to the other relay, or from this computer's own Tailscale node to the client that runs here
// (`RelaySwitcher`), one at a time: this computer's end first, then the remote's over the link it has (`sharing.ts`),
// the new way tried before anything is given up, and only then the remote's pairing replaced. Server code of this
// plugin only.

import { setTimeout as sleep } from "node:timers/promises";
import {
	type Context,
	type FacetHost,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	str,
	until,
	untilAborted,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { RelayKind, RelaySwitch, type TailscaleClientMode } from "./contract.ts";
import { GATE_PORT } from "./gate.ts";
import { askLine, fields } from "./lines.ts";
import { LinksStore } from "./links-store.ts";
import { LocalTailscale } from "./local-tailscale.ts";
import { messages } from "./messages.ts";
import { log, ownName } from "./own-name.ts";
import { pairingOf } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError, problemOf } from "./problems.ts";
import { freePort } from "./remote.ts";
import { Remotes } from "./remotes.ts";
import { Tailcat } from "./tailcat.ts";
import { TailcatClient } from "./tailcat-client.ts";
import { TailscaleNode } from "./tailscale-node.ts";

/** Moving a connected remote to another relay. */
export const RelaySwitcher = alwaysOnPlugin.local("relay-switch", {
	version: 2,
	params: {},
	members: {
		now: RelaySwitch,
		start: method(obj({ id: str(), relay: RelayKind }), nul()),
		/** Ends the one under way, or clears what a failed one left. */
		cancel: method(obj({}), nul()),
	},
});

/** How long someone may take to sign a node in to Tailscale. */
const SIGN_IN_MS = 5 * 60_000;

/** How often the new way is tried before it counts as none. */
const PROBES = 20;

/** The new way to the remote's gate while it is tried, and its end. */
type Probe = { readonly target: { readonly host: string; readonly port: number }; close(): Promise<void> };

/** Serves `RelaySwitcher` on `host`. */
export function serveRelaySwitch(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(RelaySwitcher, (_params, self) => {
		const store = self.get(LinksStore, {});
		const remotes = self.get(Remotes, {});
		const local = self.get(LocalTailscale, {});
		const tailcat = self.get(TailcatClient, {});
		const node = self.get(TailscaleNode, {});
		const now = self.writable<RelaySwitch>({ kind: "idle" });
		const live = Promise.withResolvers<Context>();
		let running: AbortController | undefined;
		// The object's own context while it is live; nothing of it is written once that ended.
		let own: Context | undefined;
		const over = () => own?.abortSignal?.aborted === true;
		self.onLive(async (ctx) => {
			own = ctx;
			live.resolve(ctx);
			await untilAborted(ctx);
		});

		type Phase = Extract<RelaySwitch, { kind: "working" }>["phase"];
		type Show = (phase: Phase, authUrl?: string | null) => void;

		/** This computer's key over `relay`, its end started, and how it dials Tailscale. */
		const prepareHere = async (
			relay: RelayKind,
			from: { readonly relay: RelayKind; readonly tsMode: TailscaleClientMode | null },
			show: Show,
			context: Context,
		): Promise<{ readonly key: string; readonly tsMode: TailscaleClientMode | undefined }> => {
			if (relay === "tailcat") return { key: (await tailcat.ready({}, context)).key, tsMode: undefined };
			const here = await local.refresh({}, context);
			if (here !== null) return { key: here.nodeKey, tsMode: "system" };
			if (from.relay === "tailscale") throw alwaysOnError(messages.message("localTailscaleOff"), "");
			// The owner's from here on: it stays, signed in, whether or not the switch succeeds.
			await node.use({ by: "owner", on: true }, context);
			const deadline = AbortSignal.timeout(SIGN_IN_MS);
			const waiting = withAbortSignal(deadline, context);
			for (;;) {
				const state = node.node.value;
				if (state?.state === "Running" && state.nodeKey !== null) return { key: state.nodeKey, tsMode: "embedded" };
				show("needs-local-login", state?.authUrl ?? null);
				try {
					await until(node.node, (next) => next !== state, waiting);
				} catch (error) {
					if (!deadline.aborted) throw error;
					throw alwaysOnError(messages.message("signInTimedOut"), "");
				}
			}
		};

		/** The new way to the gate at `address`, for the time it is tried. */
		const probe = async (
			id: string,
			name: string,
			relay: RelayKind,
			tsMode: TailscaleClientMode | undefined,
			address: string,
			context: Context,
		): Promise<Probe> => {
			if (tsMode === "system") return { target: { host: address, port: GATE_PORT }, close: async () => {} };
			const port = await freePort(0);
			const target = { host: "127.0.0.1", port };
			if (relay === "tailscale") {
				const probeId = `probe:${id}`;
				await node.forward({ id: probeId, address, ports: [{ local: port, remote: GATE_PORT }] }, context);
				return { target, close: async () => void (await node.unforward({ id: probeId }, await live.promise)) };
			}
			const { tailcat: program, keyFile } = await tailcat.ready({}, context);
			const args = ["forward", `--key=${keyFile}`, address, `${port}:${GATE_PORT}`];
			const tunnel = new Tailcat(program, args, (line) => log(`${name}-switch`, line));
			return { target, close: () => tunnel.close() };
		};

		const run = async (id: string, relay: RelayKind, context: Context, show: Show) => {
			const from = await remotes.running({ id }, context);
			if (from === null) throw alwaysOnError(messages.message("remoteNotConnected"), "");
			const { name } = from;
			show("preparing-local");
			const { key, tsMode } = await prepareHere(relay, from, show, context);
			let asked = false;
			let tried: Probe | undefined;
			try {
				show("preparing-remote");
				let ready: { readonly code: string; readonly httpsUrl: string | null } | undefined;
				for (const since = Date.now(); ready === undefined; ) {
					if (Date.now() - since > SIGN_IN_MS) throw alwaysOnError(messages.message("signInTimedOut"), "");
					const args = { relay, key, name: ownName() };
					const said = fields(await remotes.ask({ id, ask: "relay-prepare", args, ms: 30_000 }, context));
					asked = true;
					if (said.status === "needs-login") {
						show(
							"needs-remote-login",
							typeof said.authUrl === "string" && said.authUrl !== "" ? said.authUrl : null,
						);
						await sleep(2000, undefined, { signal: context.abortSignal });
					} else if (said.status === "ready" && typeof said.code === "string") {
						const { httpsUrl } = said;
						ready = {
							code: said.code,
							httpsUrl: typeof httpsUrl === "string" && httpsUrl !== "" ? httpsUrl : null,
						};
					} else throw new Error("remote returned an unexpected response during relay preparation");
				}

				show("verifying");
				const { address, token } = pairingOf(ready.code);
				tried = await probe(id, name, relay, tsMode, address, context);
				let why: string | undefined = "no answer";
				for (let count = 0; count < PROBES && why !== undefined; count++) {
					why = await askLine(tried.target, { token, ask: "status" }, 4_000).then(
						(answer) => (["running", "starting"].includes(String(fields(answer).kind)) ? undefined : "no status"),
						(error: Error) => error.message,
					);
					if (why !== undefined) await sleep(1000, undefined, { signal: context.abortSignal });
				}
				if (why !== undefined) throw new Error(`could not reach ${name} over ${relay}: ${why}`);

				show("committing");
				const args = { relay, keepKey: key, oldKey: from.key };
				await askLine(tried.target, { token, ask: "relay-commit", args }, 15_000);
				await tried.close();
				tried = undefined;
				if (tsMode === "system") await node.use({ by: "owner", on: false }, context);
				await store.replace({ id, ...ready, ...(tsMode === undefined ? {} : { tsMode }) }, context);
			} catch (error) {
				await tried?.close().catch(() => {});
				if (asked)
					await remotes.ask({ id, ask: "relay-abort", args: null, ms: 5_000 }, await live.promise).catch(() => {});
				throw error;
			}
		};

		return {
			now: self.derive([now], ([state]) => state),
			start: async ({ id, relay }, ctx) => {
				const from = await remotes.running({ id }, ctx);
				if (from === null) throw alwaysOnError(messages.message("remoteNotConnected"), "");
				// Also from this computer's own node to the client that runs here, over the same relay.
				if (from.relay === relay && !(relay === "tailscale" && from.tsMode === "embedded")) return null;
				running?.abort();
				const stop = new AbortController();
				running = stop;
				const context = withAbortSignal(stop.signal, await live.promise);
				const show: Show = (phase, authUrl = null) => {
					if (context.abortSignal?.aborted || over()) return;
					now.set({ kind: "working", remoteId: id, remoteName: from.name, target: relay, phase, authUrl });
				};
				void run(id, relay, context, show).then(
					() => {
						if (running === stop && !over()) now.set({ kind: "idle" });
					},
					(error: unknown) => {
						if (running !== stop || context.abortSignal?.aborted || over()) return;
						const problem = problemOf(error, messages.message("switchFailed"));
						now.set({ kind: "failed", remoteId: id, target: relay, problem });
					},
				);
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
