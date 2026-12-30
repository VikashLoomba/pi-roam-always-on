// This Pi as the gateway of the paired computers' `pi-env agent`s: what Radius's gateway is to the machines enrolled
// there (`docs/agent.md` of `@earendil-works/pi-env`), after the stand-in for it in the Radius plugin's tests
// (`test/fake-relay.ts`). Pi Roam's own server takes the agents (`http`), as it takes the terminals' plugin socket: their
// requests come as the page's do, through the computer's end of it (`page-proxy.ts`), which an agent takes for its gateway.
//
// - `v1/oauth/token`: a computer's pairing token is its enrollment code. Its grant is made from that token's hash and
//   good for its agent's connections only, so nothing of it is stored, and it ends as the computer is let in no longer.
// - `v1/servers/<id>/connect`: the agent's host socket, on which this Pi opens channels to the computer: a pi-env
//   session's (`openSocket`), or a port forward's request (`openChannel`) or WebSocket (`openSocket`).
// - `v1/servers/<id>/channels/<channel>`: the agent's socket for a WebSocket channel.
//
// A computer is told by its end's marks and its agent's grant, which name the same one: the server id its agent names
// itself by is ignored. A silent agent is let go of by Pi Roam's server, which pings each plugin socket.

import { createHash, randomUUID } from "node:crypto";
import type {
	HttpContribution,
	HttpRequest,
	HttpResponse,
	WebSocket,
	WebSocketHandle,
} from "@earendil-works/pi-roam/v1/server";
import { hashOf, known } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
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
import { principalOf } from "./remote-mark.ts";
import { MESSAGE_MAX_BYTES } from "./upgrades.ts";

/** A computer let in: its key and its pairing token's hash. */
export type GatewayClient = { readonly key: string; readonly hash: string };

/** A computer whose agent is connected: its key and the name it gave (`""`: none). */
export type GatewayHost = { readonly key: string; readonly name: string };

export type GatewayOptions = {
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
};

const CODE_GRANT = "urn:radius:params:oauth:grant-type:enrollment_code";

/** How long a grant's access token lasts; the agent then asks for it again. */
const EXPIRES_S = 86_400;

const FORM_MAX_BYTES = 16 * 1024;

/** The close code of a socket that isn't taken: by the rules. */
const POLICY = 1008;

/** How long an agent may take to pair a WebSocket channel: what Radius's relay gives one. */
const OPEN_MS = 15_000;

/** See the file's head. */
export class Gateway {
	readonly #options: GatewayOptions;
	readonly #hosts = new Map<string, Host>();
	#clients: readonly GatewayClient[] = [];

	/** What Pi Roam's own server serves the agents, once `setClients` was called: an agent refused before gives up. */
	readonly http: HttpContribution = {
		maxPayload: MESSAGE_MAX_BYTES,
		routes: {
			[`POST ${alwaysOnPlugin.route("v1/oauth/token")}`]: {
				public: true,
				handler: (request) => this.#token(request),
			},
		},
		sockets: {
			[alwaysOnPlugin.route("v1/servers/:server/connect")]: {
				public: true,
				handler: (socket, request) => this.#connect(socket, request),
			},
			[alwaysOnPlugin.route("v1/servers/:server/channels/:channel")]: {
				public: true,
				handler: (socket, request) => this.#pair(socket, request),
			},
		},
	};

	constructor(options: GatewayOptions) {
		this.#options = options;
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

	/** Lets go of every agent. */
	close(): void {
		for (const host of [...this.#hosts.values()]) this.#lose(host);
	}

	/** The token endpoint: an enrollment by a pairing token, or a grant asked for again. */
	async #token(request: HttpRequest): Promise<HttpResponse> {
		const parts: Uint8Array[] = [];
		for await (const part of request.body(FORM_MAX_BYTES)) parts.push(part);
		const form = new URLSearchParams(Buffer.concat(parts).toString("utf8"));
		const client =
			form.get("grant_type") === CODE_GRANT
				? this.#clients.find(({ hash }) => known(form.get("code") ?? "", [hash]))
				: form.get("grant_type") === "refresh_token"
					? this.#granted(form.get("refresh_token") ?? "")
					: undefined;
		if (client === undefined) return { kind: "json", status: 400, value: { error: "invalid_grant" } };
		const grant = grantOf(client.hash);
		return {
			kind: "json",
			value: {
				access_token: grant,
				refresh_token: grant,
				token_type: "Bearer",
				expires_in: EXPIRES_S,
				organization_id: OWNER.organization_id,
				principal_id: OWNER.id,
			},
		};
	}

	/** The computer let in whose grant is `grant`. */
	#granted(grant: string): GatewayClient | undefined {
		return this.#clients.find(({ hash }) => known(grant, [hashOf(grantOf(hash))]));
	}

	/** The computer whose agent sent `request`: its end's marks and the agent's grant name the same one. */
	#clientOf(request: HttpRequest): GatewayClient | undefined {
		const client = this.#granted((request.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
		if (client === undefined || principalOf(request, this.#clients)?.key !== client.key) return undefined;
		return client;
	}

	/** An agent's socket for a WebSocket channel. */
	#pair(socket: WebSocketHandle, request: HttpRequest): void {
		const client = this.#clientOf(request);
		const host = client === undefined ? undefined : this.#hosts.get(client.key);
		const pair = host?.waiting.get(request.params.channel ?? "");
		if (pair === undefined || socket.protocol !== CHANNEL_SUBPROTOCOL)
			return void socket.close(POLICY, "no such channel");
		pair(socket);
	}

	/** An agent's host socket. */
	#connect(socket: WebSocketHandle, request: HttpRequest): void {
		const client = this.#clientOf(request);
		if (client === undefined || socket.protocol !== HOST_SUBPROTOCOL) return void socket.close(POLICY, "refused");
		const before = this.#hosts.get(client.key);
		if (before !== undefined && request.query.get("replace") !== "1")
			return void socket.close(POLICY, "host already connected");
		const host: Host = {
			key: client.key,
			name: (request.query.get("name") ?? "").trim().slice(0, 60),
			grant: grantOf(client.hash),
			socket,
			channels: new Map(),
			waiting: new Map(),
			sockets: new Set(),
		};
		this.#hosts.set(client.key, host);
		if (before !== undefined) {
			before.socket.close(1012, "Server host replaced");
			this.#lose(before);
		}
		socket.on("message", (data: Buffer, binary: boolean) => this.#heard(host, data, binary));
		socket.once("close", () => this.#lose(host));
		this.#told();
	}

	/** Takes what agent `host` said on its host socket. */
	#heard(host: Host, data: Buffer, binary: boolean): void {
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
