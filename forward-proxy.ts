// A paired computer's port forward, opened from another one: its connections come through the gate (`gate.ts`) as HTTP,
// and each request goes to the computer's `pi-env agent` as a channel of the forward (`gateway.ts`), as Radius's relay
// passes one on. The agent asks the forward's program (`docs/agent.md` of pi-env, "Forward proxy").
//
// A request's body goes within the agent's credit, and the agent's credit for the response is granted as its parts are
// written on, so neither side holds more than a window of it.
//
// A browser's WebSocket is accepted by Pi Roam's own server, at an address good for that one socket, as the terminals
// plugin's page attaches (`attach.ts`): its upgrade is passed on there once the agent took the channel, and the two joined.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { HttpContribution, HttpRequest, WebSocket, WebSocketHandle } from "@earendil-works/pi-roam/v1/server";
import type { GateForward } from "./gate.ts";
import { ChannelRefused, type Gateway, type OpenedChannel } from "./gateway.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import type { ChannelOpen } from "./relay-protocol.ts";
import { isUpgrade, joinSockets, refuseUpgrade } from "./upgrades.ts";

export type ForwardProxyOptions = {
	readonly gateway: Pick<Gateway, "openChannel" | "openSocket">;
	/** The ports forwarded now from the computer of key `computer`. */
	readonly ports: (computer: string) => readonly number[];
	/** The port Pi Roam's own server listens on, once it does. */
	readonly port: () => number | undefined;
};

/** How many bytes of a body are on their way at most, each way: the agent's own default. */
const WINDOW_BYTES = 256 * 1024;

/** The largest part of a request's body sent at once. */
const PART_BYTES = 64 * 1024;

const NOTHING = new Uint8Array(0);

/** The response headers that belong to the program's own connection, not to the one here. */
const HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

/** See the file's head. */
export class ForwardProxy {
	readonly #options: ForwardProxyOptions;
	readonly #server: Server;
	/** Which forward each connection is for. */
	readonly #forwards = new WeakMap<Duplex, GateForward>();
	/** The agents' sockets whose browsers' are on their way, by the address each is taken at. */
	readonly #waiting = new Map<string, WebSocket>();

	/** Where Pi Roam's own server takes the browsers' WebSockets. */
	readonly sockets: NonNullable<HttpContribution["sockets"]> = {
		[alwaysOnPlugin.route("forward/:ticket")]: {
			public: true,
			handler: (socket, request) => this.#take(socket, request),
		},
	};

	constructor(options: ForwardProxyOptions) {
		this.#options = options;
		// It listens nowhere: its connections are the gate's. A long upload has no deadline.
		this.#server = createServer({ requestTimeout: 0 }, (request, response) => this.#request(request, response));
		this.#server.on("upgrade", (request, socket, head) => void this.#upgrade(request, socket, head));
	}

	/** Serves connection `client` as one of forward `forward`; `rest` was read of it already. */
	serve(client: Socket, forward: GateForward, rest: Buffer): void {
		this.#forwards.set(client, forward);
		client.pause();
		if (rest.length > 0) client.unshift(rest);
		this.#server.emit("connection", client);
		// Resumed later: Node's server hangs on a connection resumed while it takes it.
		process.nextTick(() => client.resume());
	}

	#request(request: IncomingMessage, response: ServerResponse): void {
		const forward = this.#forwards.get(request.socket);
		if (forward === undefined) return void response.destroy();
		let credit = WINDOW_BYTES;
		let ended = false;
		let more = () => {};
		const over = () => {
			ended = true;
			more();
		};
		const cut = () => {
			over();
			response.destroy();
		};
		let channel: OpenedChannel;
		try {
			channel = this.#options.gateway.openChannel(
				forward.computer,
				{ ...this.#opening(forward, request, "http"), window: WINDOW_BYTES },
				{
					control: (message) => {
						if (message.type === "connection_close") return void cut();
						if (message.type === "credit") {
							credit += message.bytes;
							return void more();
						}
						const headers = message.headers.filter(([name = ""]) => !HOP_HEADERS.has(name.toLowerCase()));
						try {
							response.writeHead(message.status, headers.flat());
						} catch {
							// A header Node won't write: the program's answer can't be passed on.
							channel.close();
							cut();
						}
					},
					data: (type, payload) => {
						if (type === "end") {
							over();
							return void response.end();
						}
						if (payload.length === 0) return;
						response.write(payload, (error) => {
							if (error === null || error === undefined) channel.credit(payload.length);
						});
					},
					lost: cut,
				},
			);
		} catch {
			// The computer left meanwhile.
			response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
			return void response.end("The computer this port is forwarded from isn't connected.\n");
		}
		response.once("close", () => {
			over();
			channel.close();
		});
		const send = async () => {
			// Not destroyed when it is left early: the answer to it is still on its way.
			for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
				for (let at = 0; at < chunk.length; ) {
					while (credit === 0 && !ended) {
						await new Promise<void>((resolve) => {
							more = resolve;
						});
					}
					if (ended) return;
					const part = chunk.subarray(at, at + Math.min(credit, PART_BYTES));
					credit -= part.length;
					at += part.length;
					channel.send("binary", part);
				}
			}
			channel.send("end", NOTHING);
		};
		// A request cut short ends its response too, which ends the channel.
		send().catch(() => response.destroy());
	}

	async #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
		socket.on("error", () => socket.destroy());
		const forward = this.#forwards.get(socket);
		if (forward === undefined || !isUpgrade(request))
			return void refuseUpgrade(socket, 400, "not a WebSocket upgrade");
		const left = new AbortController();
		const gone = () => left.abort(new Error("the client left"));
		socket.once("close", gone);
		try {
			const channel = await this.#options.gateway.openSocket(
				forward.computer,
				this.#opening(forward, request, "ws"),
				left.signal,
			);
			this.#passOn(request, socket, head, channel);
		} catch (error) {
			refuseUpgrade(socket, error instanceof ChannelRefused && error.code === 1008 ? 403 : 502, "refused");
		} finally {
			socket.off("close", gone);
		}
	}

	/** Passes the browser's upgrade `request` on to Pi Roam's own server, which joins it to the agent's `channel`. */
	#passOn(request: IncomingMessage, socket: Duplex, head: Buffer, channel: WebSocket): void {
		const ticket = randomBytes(32).toString("base64url");
		const port = this.#options.port();
		if (port === undefined) throw new Error("this Pi doesn't listen yet");
		this.#waiting.set(ticket, channel);
		// Whose page it is was judged already, by the agent: only what the handshake needs goes on.
		const handshake: string[] = [];
		for (let at = 0; at + 1 < request.rawHeaders.length; at += 2)
			if (/^sec-websocket-/i.test(request.rawHeaders[at] ?? ""))
				handshake.push(`${request.rawHeaders[at]}: ${request.rawHeaders[at + 1]}`);
		const lines = [
			`GET ${alwaysOnPlugin.route(`forward/${ticket}`)} HTTP/1.1`,
			`Host: 127.0.0.1:${port}`,
			"Upgrade: websocket",
			"Connection: Upgrade",
			...handshake,
		];
		const onward = connect(port, "127.0.0.1", () => {
			onward.write(`${lines.join("\r\n")}\r\n\r\n`);
			onward.write(head);
			onward.pipe(socket);
			socket.pipe(onward);
		});
		onward.on("error", () => socket.destroy());
		onward.once("close", () => {
			// Never taken there: the agent's end goes too.
			if (this.#waiting.delete(ticket)) channel.close(1001);
			socket.destroy();
		});
		socket.once("close", () => onward.destroy());
	}

	/** Joins a browser's WebSocket, accepted by Pi Roam's server, to the agent's its address is for. */
	#take(socket: WebSocketHandle, request: HttpRequest): void {
		const { ticket = "" } = request.params;
		const channel = this.#waiting.get(ticket);
		this.#waiting.delete(ticket);
		if (channel === undefined) socket.close(1008, "gone");
		else joinSockets(socket, channel);
	}

	/** What opens `request`'s channel of `forward`. */
	#opening(forward: GateForward, request: IncomingMessage, kind: "ws" | "http"): ChannelOpen {
		const own = `http://localhost:${forward.port}`;
		const headers: [string, string][] = [];
		for (let at = 0; at + 1 < request.rawHeaders.length; at += 2) {
			const [name = "", value = ""] = request.rawHeaders.slice(at, at + 2);
			// Node's server answered it already.
			if (name.toLowerCase() === "expect") continue;
			headers.push([name, name.toLowerCase() === "origin" ? this.#originOf(value, forward, own) : value]);
		}
		const { method = "GET", url = "/" } = request;
		return { kind, forward: forward.forward, public_origin: own, request: { method, path: url, headers } };
	}

	/**
	 * Origin `origin` as the agent judges it (pi-env's `origin.rs`): a page of this forward, or of another one of its
	 * computer, may use it. At Radius their addresses tell them; here each is a port of `localhost`, so both are told as
	 * the forward's own.
	 */
	#originOf(origin: string, { computer, port }: GateForward, own: string): string {
		const at = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)$/.exec(origin)?.[1];
		if (at === undefined) return origin;
		return Number(at) === port || this.#options.ports(computer).includes(Number(at)) ? own : origin;
	}
}
