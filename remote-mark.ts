// How Pi Roam tells the paired computers' relayed requests from everyone else's, as the Radius plugin tells its host
// link's (`remote-mark.ts`): each carries marks, here set at the computer's end (`page-proxy.ts`). Its token names the
// computer and is compared in constant time against the hashes kept here; with it come the origin its browser sees and
// whether that end lets the request sign in. Whatever the browser sent under these names is dropped, so only a paired
// computer's end sets them.

import type { HttpRelay, HttpRequest } from "@earendil-works/pi-roam/v1/server";
import { known } from "./pairing.ts";

/** The relay's name: Chord's provenance of the requests it verified (`{ kind: "relayed", relay }`). */
export const RELAY = "vikash.always-on.paired";

/** The relay of a computer whose plugin is older than 0.8.0: it signs in by an owner link, so no identity is named. */
const OLDER_RELAY = "vikash.always-on";

/** The prefix of every mark: a browser's header under it is dropped. */
const PREFIX = "x-always-on-";

const TOKEN = `${PREFIX}token`;

const ORIGIN = `${PREFIX}origin`;

/** Whether the computer's end lets the request sign in (`granted`), or not (`known`); none from an older plugin. */
const IDENTITY = `${PREFIX}identity`;

/**
 * Request headers never passed on: the `Host` (the shared Pi's own goes instead), forwarded ones, and the cookie (the
 * browser's for every port of its computer's loopback, none of them the shared Pi's, which sets none).
 */
const DROPPED: ReadonlySet<string> = new Set(["host", "forwarded", "cookie"]);

/** A computer let in: its key and its token's hash. */
export type PairedClient = { readonly key: string; readonly hash: string };

/** A principal a relayed request was opened by: a paired computer, by its key, let sign in when `granted`. */
export type MarkedPrincipal = { readonly kind: "computer"; readonly key: string; readonly granted: boolean };

/** What the computer's end marks a request with: its token, the origin its browser sees, and whether it may sign in. */
export type RequestMarks = { readonly token: string; readonly origin: string; readonly granted: boolean };

/**
 * The raw headers to send on for a request with `raw`, to the shared Pi listening on `port` there: the browser's
 * without the dropped ones, forwarded ones and any mark, in their order, then the forwarded host (so Chord asks the
 * relays) and the marks.
 */
export function markedHeaders(raw: readonly string[], marks: RequestMarks, port: number): string[] {
	const headers = ["Host", `127.0.0.1:${port}`];
	for (let at = 0; at + 1 < raw.length; at += 2) {
		const name = raw[at]!.toLowerCase();
		if (DROPPED.has(name) || name.startsWith("x-forwarded-") || name.startsWith(PREFIX)) continue;
		headers.push(raw[at]!, raw[at + 1]!);
	}
	headers.push("X-Forwarded-Host", new URL(marks.origin).host, TOKEN, marks.token, ORIGIN, marks.origin);
	headers.push(IDENTITY, marks.granted ? "granted" : "known");
	return headers;
}

/** The relays that recognize the marks of the computers let in now, by their tokens' `hashes`. */
export function markRelays(hashes: () => readonly string[]): readonly HttpRelay[] {
	return [
		{ name: RELAY, verify: ({ headers }) => (headers.has(IDENTITY) ? verified(headers, hashes()) : undefined) },
		{ name: OLDER_RELAY, verify: ({ headers }) => (headers.has(IDENTITY) ? undefined : verified(headers, hashes())) },
	];
}

/** The marked origin of a request carrying a known token. Chord asks only for forwarded requests on loopback. */
export function verified(headers: Headers, hashes: readonly string[]): { readonly origin: string } | undefined {
	const presented = headers.get(TOKEN);
	const origin = headers.get(ORIGIN);
	if (presented === null || origin === null || !known(presented, hashes)) return undefined;
	return /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(origin) ? { origin } : undefined;
}

/**
 * The principal that opened `request`, one of `clients`. Asked only of a request `RELAY` verified (the sign-in plugin's
 * `RelayedIdentities` checks its provenance): its marks were set by the computer's end, a browser's dropped.
 */
export function principalOf(request: HttpRequest, clients: readonly PairedClient[]): MarkedPrincipal | undefined {
	const presented = request.headers.get(TOKEN);
	const client = presented === null ? undefined : clients.find(({ hash }) => known(presented, [hash]));
	if (client === undefined) return undefined;
	return { kind: "computer", key: client.key, granted: request.headers.get(IDENTITY) === "granted" };
}
