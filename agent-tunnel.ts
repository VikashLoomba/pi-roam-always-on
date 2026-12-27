// Reverse `pi-env` tunnel over port 82 (`AGENT_PORT`), reusing the existing tailcat tunnel:
// - `AgentHub` (server): accepts each paired client's control connection and opens on-demand reverse byte streams.
// - `AgentClient` (client): holds the control connection and spawns `pi-env serve --token <hex>` per opened stream.

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import { type AddressInfo, connect, createServer, type NetConnectOpts, type Server, type Socket } from "node:net";
import { delimiter } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Transport, TransportEvents } from "@earendil-works/pi-roam/v1/server";
import type { MachineLinkState } from "./contract.ts";
import { fields } from "./lines.ts";
import { known } from "./pairing.ts";

const MAX_HEADER = 16 * 1024;
const STREAM_ID = /^[0-9a-f]{32}$/;
const PI_ENV_TOKEN = /^[0-9a-f]{1,64}$/;

export type AgentClientAuth = { readonly key: string; readonly hash: string };
export type AgentPresence = { readonly online: boolean; readonly name?: string };

export type AgentHubOptions = {
	readonly listen: string | { readonly host: string; readonly port: number };
	readonly clients?: readonly AgentClientAuth[];
	readonly onPresence?: (key: string, presence: AgentPresence) => void;
};

type Pending = {
	readonly key: string;
	readonly events: TransportEvents;
	readonly resolve: (transport: Transport) => void;
	readonly reject: (error: Error) => void;
};

/** Server-side reverse tunnel hub listening on `agent.sock` (or loopback TCP in tests). */
export class AgentHub {
	readonly #server: Server;
	readonly #unixPath: string | undefined;
	readonly #onPresence: ((key: string, presence: AgentPresence) => void) | undefined;
	#clients = new Map<string, string>();
	readonly #controls = new Map<string, Socket>();
	readonly #pending = new Map<string, Pending>();
	readonly #streams = new Map<string, Set<Socket>>();
	#closed = false;

	private constructor(server: Server, unixPath: string | undefined, options: AgentHubOptions) {
		this.#server = server;
		this.#unixPath = unixPath;
		this.#onPresence = options.onPresence;
		if (options.clients !== undefined) this.setClients(options.clients);
	}

	static async open(options: AgentHubOptions): Promise<AgentHub> {
		let hub: AgentHub | undefined;
		const server = createServer((socket) => {
			if (hub !== undefined) hub.#accept(socket);
		});
		const unixPath = typeof options.listen === "string" ? options.listen : undefined;
		if (unixPath !== undefined) await rm(unixPath, { force: true });
		hub = new AgentHub(server, unixPath, options);
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			if (typeof options.listen === "string") server.listen(options.listen, () => resolve());
			else server.listen(options.listen.port, options.listen.host, () => resolve());
		});
		if (unixPath !== undefined) await chmod(unixPath, 0o600);
		return hub;
	}

	address(): NetConnectOpts {
		if (this.#unixPath !== undefined) return { path: this.#unixPath };
		const { address, port } = this.#server.address() as AddressInfo;
		return { host: address, port };
	}

	setClients(clients: readonly AgentClientAuth[]): void {
		const next = new Map(clients.map(({ key, hash }) => [key, hash]));
		const prev = this.#clients;
		this.#clients = next;
		for (const [key, hash] of prev) if (next.get(key) !== hash) this.disconnectClient(key);
	}

	isOnline(key: string): boolean {
		return this.#controls.has(key);
	}

	onlineKeys(): string[] {
		return [...this.#controls.keys()].sort();
	}

	disconnectClient(key: string): void {
		const control = this.#controls.get(key);
		if (control !== undefined) {
			this.#controls.delete(key);
			control.destroy();
			this.#onPresence?.(key, { online: false });
		}
		for (const [id, pending] of [...this.#pending]) {
			if (pending.key !== key) continue;
			this.#pending.delete(id);
			pending.reject(new Error("always-on: client computer is offline"));
		}
		for (const socket of this.#streams.get(key) ?? []) socket.destroy();
		this.#streams.delete(key);
	}

	openStream(key: string, piEnvToken: string, events: TransportEvents, signal?: AbortSignal): Promise<Transport> {
		if (this.#closed) return Promise.reject(new Error("always-on: hub closed"));
		if (!PI_ENV_TOKEN.test(piEnvToken)) return Promise.reject(new Error("always-on: invalid pi-env token"));
		if (signal?.aborted) return Promise.reject(new Error("always-on: aborted"));
		const control = this.#controls.get(key);
		if (control === undefined || control.destroyed)
			return Promise.reject(new Error("always-on: client computer is offline"));

		const streamId = randomBytes(16).toString("hex");
		return new Promise<Transport>((resolve, reject) => {
			let done = false;
			const cleanup = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			};
			const fail = (error: Error) => {
				if (done) return;
				done = true;
				this.#pending.delete(streamId);
				cleanup();
				reject(error);
			};
			const onAbort = () => fail(new Error("always-on: aborted"));
			const timer = setTimeout(() => fail(new Error("always-on: timed out waiting for client")), 15_000);
			signal?.addEventListener("abort", onAbort, { once: true });
			this.#pending.set(streamId, {
				key,
				events,
				resolve: (transport) => {
					if (done) return void transport.close();
					done = true;
					cleanup();
					resolve(transport);
				},
				reject: fail,
			});
			control.write(`${JSON.stringify({ kind: "open", streamId, piEnvToken })}\n`);
		});
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		for (const key of [...this.#controls.keys(), ...this.#streams.keys()]) this.disconnectClient(key);
		for (const pending of [...this.#pending.values()]) pending.reject(new Error("always-on: hub closed"));
		this.#pending.clear();
		await new Promise<void>((resolve) => this.#server.close(() => resolve()));
		if (this.#unixPath !== undefined) await rm(this.#unixPath, { force: true });
	}

	#auth(key: unknown, token: unknown): string | undefined {
		if (typeof key !== "string" || typeof token !== "string") return undefined;
		const hash = this.#clients.get(key);
		return hash !== undefined && known(token, [hash]) ? key : undefined;
	}

	#accept(socket: Socket): void {
		socket.on("error", () => socket.destroy());
		readHeader(socket, (header, rest) => {
			if (header.kind === "control") this.#control(socket, header);
			else if (header.kind === "stream") this.#stream(socket, header, rest);
			else socket.destroy();
		});
	}

	#control(socket: Socket, header: Record<string, unknown>): void {
		const key = this.#auth(header.key, header.token);
		if (key === undefined) return void socket.end(`${JSON.stringify({ kind: "error", error: "unauthorized" })}\n`);
		const name =
			typeof header.name === "string" && header.name.trim() !== "" ? header.name.trim().slice(0, 60) : undefined;
		const prev = this.#controls.get(key);
		if (prev !== undefined) {
			this.#controls.delete(key);
			prev.destroy();
		}
		this.#controls.set(key, socket);
		socket.setKeepAlive(true, 15_000);
		socket.once("close", () => {
			if (this.#controls.get(key) === socket) this.disconnectClient(key);
		});
		socket.write(`${JSON.stringify({ kind: "ok" })}\n`);
		socket.resume();
		this.#onPresence?.(key, { online: true, ...(name === undefined ? {} : { name }) });
	}

	#stream(socket: Socket, header: Record<string, unknown>, rest: Buffer): void {
		const streamId = typeof header.streamId === "string" ? header.streamId : "";
		const pending = STREAM_ID.test(streamId) ? this.#pending.get(streamId) : undefined;
		if (pending === undefined || this.#auth(pending.key, header.token) === undefined)
			return void socket.end("error unauthorized\n");
		this.#pending.delete(streamId);

		const group = this.#streams.get(pending.key) ?? new Set<Socket>();
		this.#streams.set(pending.key, group.add(socket));
		let ended = false;
		const finish = (reason: string) => {
			if (ended) return;
			ended = true;
			group.delete(socket);
			pending.events.end(reason);
		};
		socket.on("data", (chunk: Buffer) => {
			if (!ended) pending.events.data(chunk);
		});
		socket.on("error", (error) => finish(error.message));
		socket.once("close", () => finish("The tunnel to the client computer closed"));

		pending.resolve({
			write: (data) => {
				if (!socket.destroyed) socket.write(data);
			},
			close: () => {
				socket.end();
			},
		});
		socket.write("ok\n");
		if (rest.length > 0 && !ended) pending.events.data(rest);
		socket.resume();
	}
}

export type AgentClientOptions = {
	readonly target: NetConnectOpts;
	readonly token: string;
	readonly key: string;
	readonly name: string;
	readonly daemon: string | undefined;
	readonly changed?: (state: MachineLinkState) => void;
};

type DaemonChild = ChildProcessByStdio<Writable, Readable, null>;

/** Client-side reverse agent: maintains the control socket and spawns `pi-env serve --token` per opened stream. */
export class AgentClient {
	readonly #options: AgentClientOptions;
	#control: Socket | undefined;
	#timer: NodeJS.Timeout | undefined;
	#retryMs = 1_000;
	readonly #streams = new Set<Socket>();
	readonly #children = new Set<DaemonChild>();
	#closed = false;

	constructor(options: AgentClientOptions) {
		this.#options = options;
		if (options.daemon === undefined) {
			options.changed?.("failed");
			return;
		}
		this.#connect();
	}

	async close(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#timer);
		this.#control?.destroy();
		this.#control = undefined;
		for (const socket of [...this.#streams]) socket.end();
		await Promise.all([...this.#children].map(stopChild));
		for (const socket of [...this.#streams]) socket.destroy();
		this.#streams.clear();
	}

	#connect(): void {
		if (this.#closed) return;
		this.#options.changed?.("connecting");
		const socket = connect(this.#options.target);
		this.#control = socket;
		socket.setKeepAlive(true, 15_000);
		let authed = false;
		let failed = false;
		let text = "";

		socket.once("connect", () => {
			const { token, key, name } = this.#options;
			socket.write(`${JSON.stringify({ kind: "control", token, key, name })}\n`);
		});
		socket.on("data", (chunk: Buffer) => {
			text += chunk.toString("utf8");
			for (;;) {
				const end = text.indexOf("\n");
				if (end < 0) return;
				const line = text.slice(0, end);
				text = text.slice(end + 1);
				if (line === "") continue;
				const msg = fields(JSON.parse(line));
				if (!authed) {
					if (msg.kind === "ok") {
						authed = true;
						this.#retryMs = 1_000;
						this.#options.changed?.("connected");
					} else {
						failed = true;
						socket.destroy();
						return;
					}
				} else if (msg.kind === "open") {
					const streamId = typeof msg.streamId === "string" ? msg.streamId : "";
					const piEnvToken = typeof msg.piEnvToken === "string" ? msg.piEnvToken : "";
					if (STREAM_ID.test(streamId) && PI_ENV_TOKEN.test(piEnvToken)) this.#openStream(streamId, piEnvToken);
				}
			}
		});
		socket.on("error", () => socket.destroy());
		socket.once("close", () => {
			if (this.#control === socket) this.#control = undefined;
			if (this.#closed) return;
			if (failed) this.#options.changed?.("failed");
			const wait = this.#retryMs;
			this.#retryMs = Math.min(this.#retryMs * 2, 30_000);
			this.#timer = setTimeout(() => this.#connect(), wait);
		});
	}

	#openStream(streamId: string, piEnvToken: string): void {
		const daemon = this.#options.daemon;
		if (this.#closed || daemon === undefined) return;
		const socket = connect(this.#options.target);
		this.#streams.add(socket);
		let child: DaemonChild | undefined;

		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ kind: "stream", token: this.#options.token, streamId })}\n`);
		});
		readLineRaw(socket, (line, rest) => {
			if (line !== "ok" || this.#closed) return void socket.destroy();
			const spawned = spawn(daemon, ["serve", "--token", piEnvToken], {
				stdio: ["pipe", "pipe", "ignore"],
				env: daemonEnv(),
			});
			child = spawned;
			this.#children.add(spawned);
			spawned.stdin.on("error", () => {});
			spawned.stdout.pipe(socket);
			if (rest.length > 0) spawned.stdin.write(rest);
			socket.pipe(spawned.stdin);
			spawned.once("error", () => socket.destroy());
			spawned.once("exit", () => {
				this.#children.delete(spawned);
				socket.end();
			});
		});
		socket.on("error", () => socket.destroy());
		socket.once("close", () => {
			this.#streams.delete(socket);
			if (child !== undefined) void stopChild(child);
		});
	}
}

function readHeader(socket: Socket, done: (header: Record<string, unknown>, rest: Buffer) => void): void {
	readLineRaw(socket, (line, rest) => {
		try {
			done(fields(JSON.parse(line)), rest);
		} catch {
			socket.destroy();
		}
	});
}

function readLineRaw(socket: Socket, done: (line: string, rest: Buffer) => void): void {
	let head = Buffer.alloc(0);
	const onData = (chunk: Buffer) => {
		head = Buffer.concat([head, chunk]);
		const end = head.indexOf(0x0a);
		if (end < 0) {
			if (head.length > MAX_HEADER) socket.destroy();
			return;
		}
		socket.off("data", onData);
		socket.pause();
		done(head.subarray(0, end).toString("utf8"), head.subarray(end + 1));
	};
	socket.on("data", onData);
}

function daemonEnv(): NodeJS.ProcessEnv {
	if (process.platform !== "darwin") return process.env;
	const current = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	const extra = ["/opt/homebrew/bin", "/usr/local/bin"].filter((dir) => !current.includes(dir));
	return extra.length === 0 ? process.env : { ...process.env, PATH: [...current, ...extra].join(delimiter) };
}

function stopChild(child: DaemonChild): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		child.once("exit", done);
		child.once("error", done);
		try {
			child.stdin.end();
		} catch {}
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {}
		}, 2_000);
	});
}
