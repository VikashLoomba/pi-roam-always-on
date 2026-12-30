// This Pi as the gateway of the paired computers' `pi-env agent`s: what Radius's gateway is to the machines enrolled
// there (`docs/agent.md` of `@earendil-works/pi-env`), after the stand-in for it in the Radius plugin's tests
// (`test/fake-relay.ts`). An agent takes any gateway on its own `localhost`, where the tunnel to this one ends.
//
// - `POST /v1/oauth/token`: a computer's pairing token is its enrollment code. Its grant is made from that token's hash
//   and good for its agent's connections only, so nothing of it is stored, and it ends as the computer is let in no
//   longer.
// - `/v1/servers/<id>/connect`: the agent's host socket, on which this Pi opens channels to the computer: a pi-env
//   session's (`openSocket`), or a port forward's request (`openChannel`) or WebSocket (`openSocket`).
// - `/v1/servers/<id>/channels/<channel>`: the agent's socket for a WebSocket channel.
//
// A computer is told by its token: the server id its agent names itself by is ignored.

import { createHash, randomUUID } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, NetConnectOpts } from "node:net";
import type { Duplex } from "node:stream";
import type { WebSocket } from "@earendil-works/pi-roam/v1/server";
import { hashOf, known } from "./pairing.ts";
import {
	CHANNEL_SUBPROTOCOL,
	type ChannelMessage,
	type ChannelOpen,
	decodeFrame,
	encodeFrame,
	type FrameType,
	HOST_SUBPROTOCOL,
	parseAgentMessage,
} from "./relay-protocol.ts";
import { acceptUpgrade, isUpgrade, offeredProtocols, refuseUpgrade } from "./upgrades.ts";

/** A computer let in: its key and its pairing token's hash. */
export type GatewayClient = { readonly key: string; readonly hash: string };

/** A computer whose agent is connected: its key and the name it gave (`""`: none). */
export type GatewayHost = { readonly key: string; readonly name: string };

export type GatewayOptions = {
	/** The Unix socket it listens on (or a loopback port in tests). */
	readonly listen: string | { readonly host: string; readonly port: number };
	/** Told which computers are connected at each connect and each loss. */
	readonly connected: (hosts: readonly GatewayHost[]) => void;
};

/** What takes the agent's part of a channel. */
export type Channel = {
	/** The agent's message about it; a `connection_close` ended it. */
	control(message: ChannelMessage): void;
	/** A part of its body; an `end` ended it. */
	data(type: FrameType, payload: Buffer): void;
	/** The computer's connection was lost, and the channel with it. */
	lost(): void;
};

/** This Pi's end of an open channel; nothing of it is sent once the channel ended. */
export type OpenedChannel = {
	readonly id: string;
	send(type: FrameType, payload: Uint8Array): void;
	/** Grants the agent `bytes` more. */
	credit(bytes: number): void;
	/** Ends the channel, and what the agent does for it. */
	close(): void;
};

/** The agent refused a WebSocket channel, with a close code (1008: by its rules; 1011: nothing answered). */
export class ChannelRefused extends Error {
	readonly code: number;

	constructor(code: number) {
		super(`the computer's agent refused the channel (${code})`);
		this.code = code;
	}
}

/** The one user the agents serve: whoever this Pi's own rules let through to them. */
const OWNER = { kind: "user", id: "owner", organization_id: "always-on" } as const;

/** A connected agent, and its channels by id. */
type Host = GatewayHost & {
	readonly grant: string;
	readonly socket: WebSocket;
	readonly channels: Map<string, Channel>;
	/** The WebSocket channels waiting for the agent's socket. */
	readonly waiting: Map<string, (socket: WebSocket) => void>;
	/** The agent's sockets of its WebSocket channels. */
	readonly sockets: Set<WebSocket>;
	/** When it last said anything. */
	heard: number;
};

const CODE_GRANT = "urn:radius:params:oauth:grant-type:enrollment_code";

/** How long a grant's access token lasts; the agent then asks for it again. */
const EXPIRES_S = 86_400;

const FORM_MAX_BYTES = 16 * 1024;

const BEAT_MS = 5_000;

/** Silence from an agent after which it is asked for a word, and after which its connection counts as lost. */
const IDLE_MS = 30_000;
const LOST_MS = 60_000;

/** How long an agent may take to pair a WebSocket channel: what Radius's relay gives one. */
const OPEN_MS = 15_000;

/** See the file's head. */
export class Gateway {
	readonly #options: GatewayOptions;
	readonly #server: Server;
	readonly #hosts = new Map<string, Host>();
	readonly #beat: NodeJS.Timeout;
	/** The computers let in; `undefined` until told, when no agent is refused: it would take that for its removal. */
	#clients: readonly GatewayClient[] | undefined;

	private constructor(options: GatewayOptions) {
		this.#options = options;
		this.#server = createServer((request, response) => this.#request(request, response));
		this.#server.on("upgrade", (request, socket, head) => this.#upgrade(request, socket, head));
		this.#server.on("clientError", (_error, socket) => {
			// A computer whose plugin is older than 0.8.0 speaks lines, not HTTP: this refuses it in its own words.
			if (socket.writable) socket.end(`${JSON.stringify({ kind: "error", error: "unsupported" })}\n`);
			else socket.destroy();
		});
		this.#beat = setInterval(() => this.#look(), BEAT_MS);
	}

	static async open(options: GatewayOptions): Promise<Gateway> {
		const gateway = new Gateway(options);
		const { listen } = options;
		if (typeof listen === "string") await rm(listen, { force: true });
		await new Promise<void>((resolve, reject) => {
			gateway.#server.once("error", reject);
			if (typeof listen === "string") gateway.#server.listen(listen, resolve);
			else gateway.#server.listen(listen.port, listen.host, resolve);
		});
		if (typeof listen === "string") await chmod(listen, 0o600);
		return gateway;
	}

	/** Where it listens. */
	address(): NetConnectOpts {
		const { listen } = this.#options;
		if (typeof listen === "string") return { path: listen };
		const { address, port } = this.#server.address() as AddressInfo;
		return { host: address, port };
	}

	/** Lets in the computers of `clients` and no other: one let in no longer loses its connection. */
	setClients(clients: readonly GatewayClient[]): void {
		this.#clients = clients;
		for (const host of [...this.#hosts.values()])
			if (!clients.some(({ key, hash }) => key === host.key && grantOf(hash) === host.grant)) this.#lose(host);
	}

	isOnline(key: string): boolean {
		return this.#hosts.has(key);
	}

	/** Opens a channel to the computer of `key`, its agent's part of it to `channel`; throws when it isn't connected. */
	openChannel(key: string, open: ChannelOpen, channel: Channel): OpenedChannel {
		const host = this.#hosts.get(key);
		if (host === undefined) throw new Error("the computer isn't connected");
		const id = randomUUID();
		host.channels.set(id, channel);
		tell(host, { type: "connection_open", connection_id: id, principal: OWNER, ...open });
		const there = () => host.channels.has(id);
		return {
			id,
			send: (type, payload) => {
				if (there()) host.socket.send(encodeFrame(id, type, payload));
			},
			credit: (bytes) => {
				if (there()) tell(host, { type: "credit", connection_id: id, bytes });
			},
			close: () => {
				if (host.channels.delete(id)) tell(host, { type: "connection_close", connection_id: id, code: 1000 });
			},
		};
	}

	/**
	 * Opens a WebSocket channel to the computer of `key`: its agent's socket for it. Rejects when the agent refuses it
	 * (`ChannelRefused`), takes too long or isn't connected, or when `signal` aborts.
	 */
	openSocket(key: string, open: ChannelOpen, signal?: AbortSignal): Promise<WebSocket> {
		return new Promise((resolve, reject) => {
			signal?.throwIfAborted();
			const settled = () => {
				clearTimeout(late);
				signal?.removeEventListener("abort", left);
				host?.waiting.delete(opened.id);
			};
			const fail = (error: unknown) => {
				settled();
				opened.close();
				reject(error);
			};
			const left = () => fail(signal?.reason);
			const opened = this.openChannel(key, open, {
				control: (message) => {
					if (message.type === "connection_close") fail(new ChannelRefused(message.code ?? 1011));
				},
				data: () => {},
				lost: () => fail(new Error("the computer's connection was lost")),
			});
			const host = this.#hosts.get(key);
			host?.waiting.set(opened.id, (socket) => {
				settled();
				// From here on it is its socket's: the agent says nothing more of it on its host socket.
				host.channels.delete(opened.id);
				host.sockets.add(socket);
				socket.once("close", () => host.sockets.delete(socket));
				resolve(socket);
			});
			const late = setTimeout(() => fail(new Error(`no answer in ${OPEN_MS} ms`)), OPEN_MS);
			signal?.addEventListener("abort", left, { once: true });
		});
	}

	async close(): Promise<void> {
		clearInterval(this.#beat);
		for (const host of [...this.#hosts.values()]) this.#lose(host);
		this.#server.closeAllConnections();
		await new Promise<void>((resolve) => this.#server.close(() => resolve()));
		const { listen } = this.#options;
		if (typeof listen === "string") await rm(listen, { force: true });
	}

	/** The token endpoint: an enrollment by a pairing token, or a grant asked for again. */
	#request(request: IncomingMessage, response: ServerResponse): void {
		const answer = (status: number, value: unknown) => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify(value));
		};
		if (request.method !== "POST" || request.url !== "/v1/oauth/token") {
			request.resume();
			return void answer(404, { error: "not_found" });
		}
		const parts: Buffer[] = [];
		let size = 0;
		request.on("data", (part: Buffer) => {
			size += part.length;
			if (size > FORM_MAX_BYTES) request.destroy();
			else parts.push(part);
		});
		request.on("error", () => {});
		request.on("end", () => {
			if (this.#clients === undefined) return void answer(503, { error: "temporarily_unavailable" });
			const form = new URLSearchParams(Buffer.concat(parts).toString("utf8"));
			const client =
				form.get("grant_type") === CODE_GRANT
					? this.#clients.find(({ hash }) => known(form.get("code") ?? "", [hash]))
					: form.get("grant_type") === "refresh_token"
						? this.#granted(form.get("refresh_token") ?? "")
						: undefined;
			if (client === undefined) return void answer(400, { error: "invalid_grant" });
			const grant = grantOf(client.hash);
			answer(200, {
				access_token: grant,
				refresh_token: grant,
				token_type: "Bearer",
				expires_in: EXPIRES_S,
				organization_id: OWNER.organization_id,
				principal_id: OWNER.id,
			});
		});
	}

	/** The computer let in whose grant is `grant`. */
	#granted(grant: string): GatewayClient | undefined {
		return this.#clients?.find(({ hash }) => known(grant, [hashOf(grantOf(hash))]));
	}

	/** An agent's upgrade: its host socket, or its socket for a WebSocket channel. */
	#upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		socket.on("error", () => socket.destroy());
		const [path = "", query = ""] = (request.url ?? "").split("?");
		if (this.#clients === undefined) return void refuseUpgrade(socket, 503, "starting");
		const client = this.#granted((request.headers.authorization ?? "").replace(/^Bearer /, ""));
		if (client === undefined) return void refuseUpgrade(socket, 401, '{"error":{"code":"invalid_token"}}');
		const offered = offeredProtocols(request);
		const channel = /^\/v1\/servers\/[^/]+\/channels\/([0-9a-f-]{36})$/.exec(path)?.[1];
		if (channel !== undefined) {
			const pair = this.#hosts.get(client.key)?.waiting.get(channel);
			if (pair === undefined || !isUpgrade(request) || !offered.includes(CHANNEL_SUBPROTOCOL))
				return void refuseUpgrade(socket, 404, "no such channel");
			return void pair(acceptUpgrade(request, socket, head, CHANNEL_SUBPROTOCOL));
		}
		if (!/^\/v1\/servers\/[^/]+\/connect$/.test(path)) return void refuseUpgrade(socket, 404, "not found");
		if (!isUpgrade(request) || !offered.includes(HOST_SUBPROTOCOL))
			return void refuseUpgrade(socket, 400, `this gateway speaks ${HOST_SUBPROTOCOL}`);
		const search = new URLSearchParams(query);
		const before = this.#hosts.get(client.key);
		if (before !== undefined && search.get("replace") !== "1")
			return void refuseUpgrade(socket, 409, "host already connected");
		const name = (search.get("name") ?? "").trim().slice(0, 60);
		const host: Host = {
			key: client.key,
			name,
			grant: grantOf(client.hash),
			socket: acceptUpgrade(request, socket, head, HOST_SUBPROTOCOL),
			channels: new Map(),
			waiting: new Map(),
			sockets: new Set(),
			heard: Date.now(),
		};
		this.#hosts.set(client.key, host);
		if (before !== undefined) {
			before.socket.close(1012, "Server host replaced");
			this.#lose(before);
		}
		host.socket.on("message", (data: Buffer, binary: boolean) => this.#heard(host, data, binary));
		host.socket.once("close", () => this.#lose(host));
		this.#told();
	}

	/** Takes what agent `host` said on its host socket. */
	#heard(host: Host, data: Buffer, binary: boolean): void {
		host.heard = Date.now();
		if (binary) {
			const frame = decodeFrame(data);
			const channel = frame === undefined ? undefined : host.channels.get(frame.channel);
			if (frame === undefined || channel === undefined) return;
			if (frame.type === "end") host.channels.delete(frame.channel);
			return void channel.data(frame.type, frame.payload);
		}
		const message = parseAgentMessage(data.toString("utf8"));
		// Radius's relay ends a host's socket for a message it can't read, too.
		if (message === undefined) return void host.socket.close(1002, "Server host protocol error");
		if (!("connection_id" in message)) {
			if (message.type === "ping") tell(host, { type: "pong" });
			return;
		}
		const channel = host.channels.get(message.connection_id);
		if (message.type === "connection_close") host.channels.delete(message.connection_id);
		channel?.control(message);
	}

	/** Lets go of agent `host`: its socket, its channels and their sockets. */
	#lose(host: Host): void {
		const current = this.#hosts.get(host.key) === host;
		if (current) this.#hosts.delete(host.key);
		// One that was replaced is told so first: its socket closes by itself.
		if (current) host.socket.terminate();
		const channels = [...host.channels.values()];
		host.channels.clear();
		for (const channel of channels) channel.lost();
		for (const socket of [...host.sockets]) socket.terminate();
		if (current) this.#told();
	}

	/** Asks each silent agent for a word, and lets go of one silent for too long: its computer slept, or is gone. */
	#look(): void {
		const now = Date.now();
		for (const host of [...this.#hosts.values()]) {
			// A clock stepped back would otherwise stop this until it caught up.
			if (now < host.heard) host.heard = now;
			if (now - host.heard >= LOST_MS) this.#lose(host);
			else if (now - host.heard >= IDLE_MS) tell(host, { type: "ping" });
		}
	}

	#told(): void {
		this.#options.connected([...this.#hosts.values()].map(({ key, name }) => ({ key, name })));
	}
}

/** Sends control message `message` to agent `host`. */
function tell(host: Host, message: Readonly<Record<string, unknown>>): void {
	host.socket.send(JSON.stringify({ version: 2, ...message }));
}

/** The grant of the computer whose pairing token's hash is `hash`: it opens its agent's connections and nothing else. */
function grantOf(hash: string): string {
	return createHash("sha256").update(`always-on agent ${hash}`).digest("base64url");
}
