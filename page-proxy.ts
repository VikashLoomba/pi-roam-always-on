// The page over the tunnel, at a paired computer's end. The shared Pi answers a loopback `Host` with its own port only,
// and the page's security policy names the origin it was opened at. So each request goes marked with this computer's
// token and the origin the browser sees (`remote-mark.ts`), and the shared Pi verifies that as a relay. Both ends may
// then use different ports.
//
// This computer's `pi-env agent` connects this way too, so the shared Pi's own server takes it (`gateway.ts`): what it asks
// under `/v1/` is the plugin's there, whose addresses Pi Roam keeps under `/x/<plugin>/`.
//
// Signing in goes as through Radius: the shared Pi signs in whom the relay names (`remote-identities.ts`), and this end
// lets only what this computer's user opened ask for it (`SignInGrants`).

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { SIGN_IN_PREFIX } from "@earendil-works/pi-roam/v1/server/sign-in";
import { fields } from "./lines.ts";
import { hashOf, known } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { SIGN_IN_PATH } from "./remote-identities.ts";
import { markedHeaders } from "./remote-mark.ts";

/** Where an owner link's token is posted, under either prefix of the base's routes: the only link the desktop app takes. */
const OWNER_LINK_PATH = `${SIGN_IN_PREFIX}owner/`;
const OWNER_LINK_POST = /^\/_(?:pi-roam|p4)\/sign-in\/owner\/$/;
/** The most bytes of such a post. */
const POST_MAX = 4096;
/** How long a grant is valid, as long as an owner link. */
const GRANT_MS = 10 * 60_000;

export type TunnelEndpoint = number | { readonly host: string; readonly port: number };

export type ProxyOptions = {
	/** The port browsers open, on loopback. */
	readonly port: number;
	/** The tunnel's target: a loopback port number, or a direct `{ host, port }` endpoint (system Tailscale). */
	readonly tunnel: TunnelEndpoint;
	readonly token: string;
	/** The shared Pi's own port now. */
	readonly remotePort: () => number;
	readonly grants: SignInGrants;
};

/**
 * Who may sign in through the page's port. Every program and user of this computer reaches it, so only what was given a
 * grant: the token of an owner link made here (`link`, asked over the entry's private socket), which the desktop app and
 * the link's own page post once. A fresh link drops the previous, as the Pi's own do.
 */
export class SignInGrants {
	readonly #port: number;
	#grant: { readonly hash: string; readonly expiresAt: number } | undefined;

	constructor(port: number) {
		this.#port = port;
	}

	link(): string {
		const grant = randomBytes(32).toString("base64url");
		this.#grant = { hash: hashOf(grant), expiresAt: Date.now() + GRANT_MS };
		return `http://127.0.0.1:${this.#port}${OWNER_LINK_PATH}#${grant}`;
	}

	/** Whether the post `body` brings the grant, used up then. Another token is the shared Pi's own link's, or none. */
	take(body: Buffer): boolean {
		const held = this.#grant;
		if (held === undefined || Date.now() >= held.expiresAt) return false;
		let token: unknown;
		try {
			({ token } = fields(JSON.parse(body.toString("utf8"))));
		} catch {
			return false;
		}
		if (typeof token !== "string" || !known(token, [held.hash])) return false;
		this.#grant = undefined;
		return true;
	}
}

/** Serves the shared Pi's page at `port`. */
export async function openProxy(options: ProxyOptions): Promise<Server> {
	const { port, tunnel, token, remotePort, grants } = options;
	const targetHost = typeof tunnel === "number" ? "127.0.0.1" : tunnel.host;
	const targetPort = typeof tunnel === "number" ? tunnel : tunnel.port;
	const server = createServer((from, to) => {
		const origin = originOf(from, port);
		if (origin === undefined) return void to.writeHead(403).end();
		const send = (path: string | undefined, granted: boolean, body?: Buffer) => {
			const headers = markedHeaders(from.rawHeaders, { token, origin, granted }, remotePort());
			const onward = request({ host: targetHost, port: targetPort, method: from.method, path, headers });
			onward.once("response", (answer) => {
				to.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.rawHeaders);
				answer.pipe(to);
				answer.once("error", () => to.destroy());
			});
			onward.once("error", () => {
				if (to.headersSent) to.destroy();
				else to.writeHead(502, { "content-type": "text/plain" }).end("The remote Pi can't be reached now.\n");
			});
			to.once("close", () => onward.destroy());
			if (body === undefined) from.pipe(onward);
			else onward.end(body);
		};
		if (from.method !== "POST" || !OWNER_LINK_POST.test(from.url ?? "")) return send(thereOf(from.url), false);
		bodyOf(from).then(
			(body) => (grants.take(body) ? send(SIGN_IN_PATH, true, body) : send(from.url, false, body)),
			() => to.destroy(),
		);
	});
	const sockets = new Set<Duplex>();
	server.on("upgrade", (from: IncomingMessage, client: Duplex, head: Buffer) => {
		client.on("error", () => client.destroy());
		const origin = originOf(from, port);
		if (origin === undefined) return void client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
		const headers = markedHeaders(from.rawHeaders, { token, origin, granted: false }, remotePort());
		const onward = connect(targetPort, targetHost, () => {
			const lines = [];
			for (let at = 0; at < headers.length; at += 2) lines.push(`${headers[at]}: ${headers[at + 1]}`);
			onward.write(`${from.method} ${thereOf(from.url)} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
			onward.write(head);
			onward.pipe(client);
			client.pipe(onward);
		});
		sockets.add(client);
		onward.on("error", () => client.destroy());
		onward.once("close", () => client.destroy());
		client.once("close", () => {
			sockets.delete(client);
			onward.destroy();
		});
	});
	server.on("close", () => {
		for (const socket of sockets) socket.destroy();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	return server;
}

/** Where the shared Pi serves path `path` of this port. */
function thereOf(path = "/"): string {
	return path.startsWith("/v1/") ? alwaysOnPlugin.route(path.slice(1)) : path;
}

/** The body of an owner link's post; rejects one too large or cut short. */
async function bodyOf(from: IncomingMessage): Promise<Buffer> {
	const parts: Buffer[] = [];
	let size = 0;
	for await (const part of from as AsyncIterable<Buffer>) {
		size += part.byteLength;
		if (size > POST_MAX) throw new Error("the post is too large");
		parts.push(part);
	}
	return Buffer.concat(parts);
}

/** Ends `server` now, its open connections too. */
export function closeProxy(server: Server): void {
	server.closeAllConnections();
	server.close();
	// `close` waits for upgraded sockets, which end only here.
	server.emit("close");
}

/**
 * The origin a browser of this computer asked at, on the page's `port`; `undefined` for another `Host`: another site's
 * name pointed here (DNS rebinding).
 */
function originOf(from: IncomingMessage, port: number): string | undefined {
	const host = from.headers.host?.toLowerCase();
	return host === `127.0.0.1:${port}` || host === `localhost:${port}` ? `http://${host}` : undefined;
}
