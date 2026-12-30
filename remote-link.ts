// A paired computer's link to a remote Pi, kept as the Radius plugin keeps its host link (`remote-link.ts`): one
// connection to the remote's gate (`gate.ts`) at a time, told where the Pi stands at once and at each change. Its
// heartbeat runs on the wall clock, so a computer that slept finds its link stale at once.
//
// Radius's link goes to one address, so each of its tries is a new connection. This one goes through a tunnel, so each
// try is a new tunnel; the gate behind it is asked until it answers, as a new tunnel takes seconds to meet the other
// end and says nothing when it does.

import { connect } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fields } from "./lines.ts";

/** What the remote's gate tells over the link: its Pi's version of this plugin, its port and its port forwards. */
export type Told = { readonly version: unknown; readonly port: unknown; readonly forwards: unknown };

/** What the link works with. */
export type LinkParts = {
	/** The remote's gate, at the tunnel's end here. */
	readonly gate: { readonly host: string; readonly port: number };
	readonly token: string;
	/** Starts the tunnel anew. */
	restart(): void;
	/** Takes what the remote told; the next is read once it answered. */
	told(told: Told): Promise<void>;
	/** Asks a remote whose plugin is older than 0.8.0, which holds no link; rejects when it can't be reached. */
	askOlder(): Promise<void>;
	/** Shows that the link is down, and why. */
	offline(problem: string): void;
};

const RETRY_MIN_MS = 1_000;

const RETRY_MAX_MS = 30_000;

/** Keeps the link up until `signal` aborts (see the file's head); resolves then. */
export async function keepLink(parts: LinkParts, signal: AbortSignal): Promise<void> {
	let backoff = RETRY_MIN_MS;
	for (;;) {
		const ended = await connectOnce(parts, signal);
		if (signal.aborted) return;
		if (ended.kind !== "failed") backoff = RETRY_MIN_MS;
		parts.offline(ended.problem);
		await sleep(backoff, undefined, { signal }).catch(() => {});
		if (signal.aborted) return;
		backoff = Math.min(backoff * 2, RETRY_MAX_MS);
		parts.restart();
	}
}

/** How one connection ended: it never opened, it closed after it opened, or the remote holds none. */
type Ended =
	| { readonly kind: "failed" | "closed"; readonly problem: string }
	| { readonly kind: "older"; readonly problem: string };

/** How long a try may take to open: the relay's handshake's time in the Radius plugin. */
const HANDSHAKE_MS = 30_000;

/** How long the gate may take to answer one ask, and the pause before the next. */
const ASK_MS = 4_000;
const ASK_AGAIN_MS = 1_000;

/** How often a remote that holds no link is asked. */
const OLDER_MS = 10_000;

/** One try: the gate asked through the tunnel until it answers, then the link until it is lost. */
async function connectOnce(parts: LinkParts, signal: AbortSignal): Promise<Ended> {
	let ended: Ended = { kind: "failed", problem: "" };
	for (let since = Date.now(); Date.now() - since < HANDSHAKE_MS && !signal.aborted; ) {
		ended = await hold(parts, signal);
		if (ended.kind === "closed") return ended;
		if (ended.kind === "older") since = Date.now();
		await sleep(ended.kind === "older" ? OLDER_MS : ASK_AGAIN_MS, undefined, { signal }).catch(() => {});
	}
	return ended;
}

/** How often the heartbeat looks at the clock. */
const BEAT_MS = 5_000;

/** Silence from the remote after which the link counts as lost: it tells something every 20 s (`gate.ts`). */
const LOST_MS = 60_000;

/** One connection to the gate: what it tells, until it closes. */
async function hold(parts: LinkParts, signal: AbortSignal): Promise<Ended> {
	const socket = connect({ ...parts.gate, signal });
	const lines = createInterface({ input: socket });
	let why: string | undefined;
	let opened = false;
	let heard = Date.now();
	const end = (problem: string) => {
		why ??= problem;
		socket.destroy();
	};
	socket.on("error", (error) => {
		why ??= error.message;
	});
	socket.once("close", () => lines.close());
	const late = setTimeout(() => end(`no answer in ${ASK_MS} ms`), ASK_MS);
	const beat = setInterval(() => {
		const now = Date.now();
		// A clock stepped back (NTP, by hand) would otherwise stop the heartbeat until it caught up.
		if (now < heard) heard = now;
		if (now - heard >= LOST_MS) end(`no message from the remote for ${Math.round((now - heard) / 1000)} s`);
	}, BEAT_MS);
	try {
		socket.write(`${JSON.stringify({ token: parts.token, ask: "link" })}\n`);
		for await (const line of lines) {
			clearTimeout(late);
			heard = Date.now();
			const { kind, version, port, forwards } = fields(JSON.parse(line));
			// The answer of a gate that passes what it doesn't know on to its Pi.
			if (kind === "unknown") {
				await parts.askOlder();
				return { kind: "older", problem: "" };
			}
			opened = true;
			if (signal.aborted) break;
			await parts.told({ version, port, forwards });
		}
	} catch (error) {
		why ??= (error as Error).message;
	} finally {
		clearTimeout(late);
		clearInterval(beat);
		socket.destroy();
	}
	return opened
		? { kind: "closed", problem: why ?? "the remote closed the link" }
		: { kind: "failed", problem: why ?? "the link closed before it opened" };
}
