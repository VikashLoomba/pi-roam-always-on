// Letting a computer in from a terminal (`always-on-pair`, for `setup.sh` and the setup over SSH, which have no page), as
// the Radius plugin's commands sign in (`command-sign-in.ts`). A command that follows its pairing gives it an id and
// reads how that one ended (`CommandAttempt`). It is kept in memory: a restart forgets it. One at a time: a new start
// and the object's end each end the one under way.
// Over Tailscale it waits for the owner to sign this Pi's node in; the address to do it at shows meanwhile.

import {
	type Context,
	type FacetHost,
	method,
	nul,
	obj,
	oneOf,
	opt,
	type PiRoamPrincipal,
	type Problem,
	reportError,
	type Static,
	str,
	union,
	until,
	untilAborted,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { RelayKind } from "./contract.ts";
import { LinksStore } from "./links-store.ts";
import { messages } from "./messages.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError, problemOf } from "./problems.ts";
import { Sharing } from "./sharing.ts";
import { TailcatClient } from "./tailcat-client.ts";
import { reachable, TailscaleNode } from "./tailscale-node.ts";

/**
 * A pairing to start: the id its command follows it by, the relay, the key and the name of the computer to let in, and
 * what to call this Pi's Tailscale node where it has none yet.
 */
export const CommandStart = obj({
	attempt: str({ min: 1, max: 64 }),
	relay: RelayKind,
	key: str({ pattern: "^nodekey:[0-9a-f]{64}$" }),
	name: str({ min: 1, max: 60 }),
	hostname: opt(str({ pattern: "^[a-z0-9][a-z0-9-]{0,62}$" })),
});

/** A pairing to start (see `CommandStart`). */
export type CommandStart = Static<typeof CommandStart>;

/**
 * The last pairing started: `waiting` from its start until the computer is let in (`done`, with its pairing code) or it
 * failed (`reason`, in English, for a terminal); `authUrl`: where the owner signs this Pi's Tailscale node in, while it
 * waits for that. `null`: none, or the plugin started anew.
 */
export const CommandAttempt = union([
	obj({
		id: str(),
		outcome: oneOf("waiting", "done", "failed"),
		authUrl: union([str(), nul()]),
		code: union([str(), nul()]),
		reason: union([str(), nul()]),
	}),
	nul(),
]);

/** The last pairing started (see `CommandAttempt`). */
export type CommandAttempt = Static<typeof CommandAttempt>;

/** The commands' pairing: the last one, and starting one, which ends the one under way. */
export const CommandPairing = alwaysOnPlugin.local("command-pairing", {
	version: 1,
	params: {},
	members: { attempt: CommandAttempt, start: method(CommandStart, nul()) },
});

/** How long the owner may take to sign this Pi's node in. */
const SIGN_IN_MS = 280_000;

/** Serves `CommandPairing` on `host`. */
export function serveCommandPairing(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(CommandPairing, (_params, self) => {
		const store = self.get(LinksStore, {});
		const sharing = self.get(Sharing, {});
		const tailcat = self.get(TailcatClient, {});
		const tailscale = self.get(TailscaleNode, {});
		const attempt = self.writable<CommandAttempt>(null);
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

		/** Waits until this Pi can be reached over `relay`. */
		const reached = async ({ relay, hostname }: CommandStart, context: Context) => {
			if (relay === "tailcat") return void (await tailcat.ready({}, context));
			await tailscale.use({ by: "pairing", on: true, ...(hostname === undefined ? {} : { hostname }) }, context);
			const deadline = AbortSignal.timeout(SIGN_IN_MS);
			try {
				const waiting = withAbortSignal(deadline, context);
				await until(tailscale.node, (now) => now !== null && reachable(now), waiting);
			} catch (error) {
				throw deadline.aborted ? alwaysOnError(messages.message("signInTimedOut"), "") : error;
			}
		};
		/** Lets the computer in over the relay it asked for; its pairing code. */
		const letIn = async (start: CommandStart, context: Context): Promise<string> => {
			const { relay, key, name } = start;
			try {
				await reached(start, context);
				await store.setShareRelay({ relay }, context);
				const token = await store.letIn({ key, name }, context);
				await sharing.served({}, context);
				return await sharing.code({ relay, token }, context);
			} finally {
				if (relay === "tailscale") await tailscale.use({ by: "pairing", on: false }, await live.promise);
			}
		};

		return {
			attempt: self.derive([attempt, tailscale.node], ([now, node]) =>
				now?.outcome === "waiting" ? { ...now, authUrl: node?.authUrl ?? null } : now,
			),
			start: async (start) => {
				running?.abort();
				const stop = new AbortController();
				running = stop;
				const tell = (outcome: "waiting" | "done" | "failed", code: string | null, reason: string | null) => {
					if (running === stop && !over())
						attempt.set({ id: start.attempt, outcome, authUrl: null, code, reason });
				};
				tell("waiting", null, null);
				const context = withAbortSignal(stop.signal, await live.promise);
				void letIn(start, context).then(
					(code) => tell("done", code, null),
					(error: unknown) => {
						tell("failed", null, reasonOf(problemOf(error, messages.message("pairingFailed"))));
						if (!context.abortSignal?.aborted) reportError("always-on: a pairing did not finish", error, context);
					},
				);
				return null;
			},
		};
	});
}

/** What `problem` says in English, with its details. */
function reasonOf(problem: Problem): string {
	const text = messages.render(problem.message);
	return problem.details === "" ? text : `${text} (${problem.details})`;
}
