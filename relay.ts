// The page over the tunnel. Pi's server answers a loopback `Host` with its own port only, and the page's security policy
// names the origin it was opened at. So the Mac's end marks each request with its token and the origin the browser
// sees, and the shared Pi verifies that as a relay (`Http`'s `relays`). Both ends may then use different ports.

import { createServer, type IncomingMessage, request, type Server } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { known } from "./pairing.ts";

export const RELAY = "vikash.always-on";
const TOKEN = "x-always-on-token";
const ORIGIN = "x-always-on-origin";

/** The origin a relayed request was made at; `undefined` when no client's token is on it. */
export function verified(headers: Headers, hashes: readonly string[]): { origin: string } | undefined {
	const token = headers.get(TOKEN);
	const origin = headers.get(ORIGIN);
	if (token === null || origin === null || !known(token, hashes)) return undefined;
	return /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(origin) ? { origin } : undefined;
}

export type TunnelEndpoint = number | { readonly host: string; readonly port: number };

export type ProxyOptions = {
	/** The port browsers open, on loopback. */
	readonly port: number;
	/** The tunnel's target: a loopback port number, or a direct `{ host, port }` endpoint (system Tailscale). */
	readonly tunnel: TunnelEndpoint;
	readonly token: string;
	/** The shared Pi's own port now. */
	readonly remotePort: () => number;
};

/** Serves the shared Pi's page at `port`. */
export async function openProxy(options: ProxyOptions): Promise<Server> {
	const { port, tunnel } = options;
	const targetHost = typeof tunnel === "number" ? "127.0.0.1" : tunnel.host;
	const targetPort = typeof tunnel === "number" ? tunnel : tunnel.port;
	const server = createServer((from, to) => {
		const headers = marked(from, options);
		if (headers === undefined) return void to.writeHead(403).end();
		const onward = request({ host: targetHost, port: targetPort, method: from.method, path: from.url, headers });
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
		from.pipe(onward);
	});
	const sockets = new Set<Duplex>();
	server.on("upgrade", (from: IncomingMessage, client: Duplex, head: Buffer) => {
		client.on("error", () => client.destroy());
		const headers = marked(from, options);
		if (headers === undefined) return void client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
		const onward = connect(targetPort, targetHost, () => {
			const lines = [];
			for (let at = 0; at < headers.length; at += 2) lines.push(`${headers[at]}: ${headers[at + 1]}`);
			onward.write(`${from.method} ${from.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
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

/** Ends `server` now, its open connections too. */
export function closeProxy(server: Server): void {
	server.closeAllConnections();
	server.close();
	// `close` waits for upgraded sockets, which end only here.
	server.emit("close");
}

/**
 * The raw headers to send on; `undefined` for a `Host` that isn't this port's on loopback: another site's name pointed
 * here (DNS rebinding).
 */
function marked(from: IncomingMessage, { port, token, remotePort }: ProxyOptions): string[] | undefined {
	const host = from.headers.host?.toLowerCase();
	if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return undefined;
	const headers: string[] = [];
	for (let at = 0; at < from.rawHeaders.length; at += 2) {
		const [name = "", value = ""] = from.rawHeaders.slice(at, at + 2);
		if (/^(host|forwarded|x-forwarded-.*|x-always-on-.*)$/i.test(name)) continue;
		headers.push(name, value);
	}
	headers.push("Host", `127.0.0.1:${remotePort()}`, "X-Forwarded-Host", host);
	headers.push(TOKEN, token, ORIGIN, `http://${host}`);
	return headers;
}
