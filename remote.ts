// The Mac's side: a remote Pi as an entry among this computer's Pis, which the desktop app lists.
//
// The app finds a Pi by its folder in Pi's data folder: it asks `server.sock` there for the status (its port) and an
// owner link, then opens http://127.0.0.1:<port>. This keeps such a folder whose sockets answer for the remote and
// whose port is this plugin's proxy to it (`page-proxy.ts`). It never holds a Pi's data. The link behind it is
// `remote-link.ts`'s.
//
// Pi's own commands act on what these sockets say, so they say only what is safe here:
// - The pids are the relay process's: Pi kills them when a stop fails, and the remote's would name other programs here.
// - A stop ends the link for a while, never the remote Pi.
// - A restart is told that a process that has ended took it over, so Pi gives up. It would start a new Pi in the folder.
// - While the remote is away the "supervisor" still answers: the entry shows as starting, and nothing starts there.

import { execFile } from "node:child_process";
import { chmod, mkdir, readdir, rm, rmdir, stat } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import type { LinkNow, MachineLinkState } from "./contract.ts";
import { type ForwardPort, openForwardPort } from "./forward-port.ts";
import { AGENT_PORT, GATE_PORT, PAGE_PORT } from "./gate.ts";
import { answerLine, askLine, fields } from "./lines.ts";
import { MachineAgent } from "./machine-agent.ts";
import { closeProxy, openProxy, SignInGrants } from "./page-proxy.ts";
import type { Pairing } from "./pairing.ts";
import { keepLink, type Told } from "./remote-link.ts";
import { Tailcat } from "./tailcat.ts";
import type { TsPortMapping } from "./ts-helper.ts";

const ASK_MS = 4000;
/** How long a stop lasts. */
const STOPPED_MS = 30_000;
/** The longest socket path macOS binds. */
const MAX_SOCKET_PATH = 103;

/** This remote's port forwards through this computer's own Tailscale node. */
export type NodeForwards = {
	pid(): number | undefined;
	forward(ports: readonly TsPortMapping[]): Promise<void>;
	unforward(): Promise<void>;
};

export type RemoteTransport =
	| { readonly kind: "tailcat"; readonly tailcat: string; readonly key: string }
	| { readonly kind: "tailscale"; readonly node: NodeForwards }
	| { readonly kind: "tailscale-direct" };

export type RemoteOptions = {
	/** The entry's name in the app. */
	readonly name: string;
	/** The folder of this computer's Pis. */
	readonly pisDir: string;
	readonly pairing: Pairing;
	/** The port its page opens at here, while it is free. */
	readonly port: number;
	readonly transport: RemoteTransport;
	readonly computerName: string;
	readonly shareMachine: boolean;
	/** pi-env on this computer, and the folder of its agent for this remote. */
	readonly daemon: string | undefined;
	readonly agentState: string;
	readonly log: (line: string) => void;
	/** Told each change of how the link stands. */
	readonly changed: (state: LinkNow) => void;
	readonly machineChanged: (state: MachineLinkState) => void;
	readonly versionChanged?: (version: string | null) => void;
};

type TunnelHandle = {
	pid(): number | undefined;
	restart(): void;
	close(): Promise<void>;
};

type Link = {
	readonly tunnel: TunnelHandle;
	readonly gate: { readonly host: string; readonly port: number };
	readonly agent: { readonly host: string; readonly port: number };
	readonly port: number;
	readonly proxy: HttpServer;
	readonly grants: SignInGrants;
	readonly sockets: readonly Server[];
	/** The remote's port forwards listened for here, by id; `undefined`: its port is taken here (logged once). */
	readonly forwards: Map<string, ForwardPort | undefined>;
	/** Aborted as the link ends. */
	readonly ended: AbortController;
};

export class Remote {
	readonly #options: RemoteOptions;
	readonly #dir: string;
	/** The pid of a process that has ended. */
	readonly #ended: number;
	/** The remote Pi's own port, as its last status said. */
	#remotePort: number;
	#shareMachine: boolean;
	/** The remote signs this computer in as itself; one older than 0.8.0 does by its owner link. */
	#signsIn = false;
	#link: Link | undefined;
	#agent: MachineAgent | undefined;
	#timer: NodeJS.Timeout | undefined;
	#closed = false;

	private constructor(options: RemoteOptions, ended: number) {
		this.#options = options;
		this.#dir = join(options.pisDir, options.name);
		this.#remotePort = options.pairing.port;
		this.#shareMachine = options.shareMachine;
		this.#ended = ended;
	}

	static async open(options: RemoteOptions): Promise<Remote> {
		const remote = new Remote(options, await endedPid());
		await remote.#connect();
		return remote;
	}

	async setShareMachine(share: boolean): Promise<void> {
		if (this.#shareMachine === share) return;
		this.#shareMachine = share;
		if (this.#closed) return;
		if (share) this.#startAgent();
		else await this.#stopAgent();
	}

	/** Sends a token-authenticated request over this remote's gate (used by updates and relay switching). */
	ask(ask: string, args?: unknown, ms = ASK_MS): Promise<unknown> {
		return this.#ask(ask, args, ms);
	}

	/** Updates `vikash.always-on` on the remote Pi over its authenticated gate. */
	async updatePlugin(): Promise<void> {
		const listed = fields(await this.#ask("plugin-sources", undefined, 15_000));
		const rows = Array.isArray(fields(listed.value).sources)
			? (fields(listed.value).sources as Record<string, unknown>[])
			: [];
		const found = rows.find((each) => Array.isArray(each.plugins) && each.plugins.includes("vikash.always-on"));
		const source = typeof found?.source === "string" ? found.source : "git:github.com/VikashLoomba/pi-roam-always-on";
		try {
			const res = fields(await this.#ask("plugin-update", { source }, 120_000));
			if (res.kind !== "answer") throw new Error(typeof res.message === "string" ? res.message : "update failed");
			const value = fields(res.value);
			if (value.ok === false) {
				const lines = Array.isArray(value.lines) ? value.lines.join("\n") : "update failed";
				throw new Error(lines);
			}
		} catch (error) {
			// Updating `vikash.always-on` on the remote reloads its own gate mid-request, closing the socket right as
			// the rollout succeeds; wait briefly for the reloaded gate to answer and check its version.
			const msg = error instanceof Error ? error.message : String(error);
			if (!/closed before an answer|ECONNRESET|ECONNREFUSED|no answer/.test(msg)) throw error;
			for (let tries = 0; tries < 20 && !this.#closed; tries++) {
				await new Promise((resolve) => setTimeout(resolve, 1000));
				const ver = await this.#ask("version", undefined, 3_000)
					.then((ans) => fields(ans).version)
					.catch(() => undefined);
				if (typeof ver === "string") {
					this.#options.versionChanged?.(ver);
					return;
				}
			}
			throw error;
		}
		await this.#checkVersion();
	}

	async close(): Promise<void> {
		this.#closed = true;
		await this.#disconnect();
	}

	async #connect(): Promise<void> {
		const { log, name, pairing, transport, changed } = this.#options;
		changed({ kind: "connecting" });
		await ownFolder(this.#dir);
		const port = await freePort(this.#options.port).catch(() => freePort(0));
		const grants = new SignInGrants(port);
		let proxy: HttpServer;
		let tunnel: TunnelHandle;
		let gateTarget: { readonly host: string; readonly port: number };
		let agentTarget: { readonly host: string; readonly port: number };
		if (transport.kind === "tailscale-direct") {
			proxy = await openProxy({
				port,
				tunnel: { host: pairing.address, port: PAGE_PORT },
				token: pairing.token,
				remotePort: () => this.#remotePort,
				grants,
			});
			gateTarget = { host: pairing.address, port: GATE_PORT };
			agentTarget = { host: pairing.address, port: AGENT_PORT };
			tunnel = {
				pid: () => undefined,
				restart: () => {},
				close: async () => {},
			};
		} else {
			const page = await freePort(0);
			const gate = await freePort(0);
			const agent = await freePort(0);
			proxy = await openProxy({
				port,
				tunnel: page,
				token: pairing.token,
				remotePort: () => this.#remotePort,
				grants,
			});
			gateTarget = { host: "127.0.0.1", port: gate };
			agentTarget = { host: "127.0.0.1", port: agent };
			try {
				if (transport.kind === "tailcat") {
					const args = [
						"forward",
						`--key=${transport.key}`,
						pairing.address,
						`${page}:${PAGE_PORT}`,
						`${gate}:${GATE_PORT}`,
						`${agent}:${AGENT_PORT}`,
					];
					const proc = new Tailcat(transport.tailcat, args, log);
					tunnel = {
						pid: () => proc.pid,
						restart: () => proc.restart(),
						close: () => proc.close(),
					};
				} else {
					const mappings = [
						{ local: page, remote: PAGE_PORT },
						{ local: gate, remote: GATE_PORT },
						{ local: agent, remote: AGENT_PORT },
					];
					const { node } = transport;
					await node.forward(mappings);
					tunnel = {
						pid: () => node.pid(),
						restart: () => void node.forward(mappings).catch(() => {}),
						close: () => node.unforward(),
					};
				}
			} catch (error) {
				closeProxy(proxy);
				throw error;
			}
		}
		const sockets: Server[] = [];
		const link: Link = {
			tunnel,
			gate: gateTarget,
			agent: agentTarget,
			port,
			proxy,
			grants,
			sockets,
			forwards: new Map(),
			ended: new AbortController(),
		};
		this.#link = link;
		try {
			for (const [file, answer] of [
				["server.sock", (request: unknown) => this.#serverAnswer(request)],
				["supervisor.sock", (request: unknown) => this.#supervisorAnswer(request)],
			] as const)
				sockets.push(await listenOn(join(this.#dir, file), answer));
		} catch (error) {
			await this.#disconnect();
			throw error;
		}
		log(`${name} opens at port ${port} (${transport.kind})`);
		if (this.#shareMachine) this.#startAgent();
		else this.#options.machineChanged("off");
		void keepLink(
			{
				gate: gateTarget,
				token: pairing.token,
				restart: () => tunnel.restart(),
				told: (told) => this.#told(link, told),
				askOlder: () => this.#askOlder(link),
				offline: (problem) => changed({ kind: "unreachable", problem }),
			},
			link.ended.signal,
		);
	}

	#startAgent(): void {
		const link = this.#link;
		if (link === undefined || this.#agent !== undefined || !this.#shareMachine) return;
		const { pairing, computerName, daemon, agentState, log, machineChanged } = this.#options;
		this.#agent = new MachineAgent({
			gateway: link.agent,
			token: pairing.token,
			name: computerName,
			daemon,
			state: agentState,
			log,
			changed: machineChanged,
		});
	}

	async #stopAgent(): Promise<void> {
		const agent = this.#agent;
		this.#agent = undefined;
		if (agent !== undefined) await agent.close();
		if (!this.#closed) this.#options.machineChanged("off");
	}

	async #disconnect(): Promise<void> {
		clearTimeout(this.#timer);
		if (!this.#closed) this.#options.versionChanged?.(null);
		await this.#stopAgent();
		const link = this.#link;
		if (link === undefined) return;
		this.#link = undefined;
		link.ended.abort();
		closeProxy(link.proxy);
		for (const forward of link.forwards.values()) forward?.close();
		for (const server of link.sockets) server.close();
		for (const name of ["server.sock", "supervisor.sock"]) await rm(join(this.#dir, name), { force: true });
		// Only while empty: whatever else is there is not this plugin's.
		await rmdir(this.#dir).catch(() => {});
		await link.tunnel.close();
	}

	/** A stop asked by the app or `pi-roam stop`: this link's alone, and back after a while. */
	#pause(): void {
		void this.#disconnect().then(() => {
			if (this.#closed) return;
			this.#options.changed({ kind: "paused" });
			this.#timer = setTimeout(() => {
				this.#connect().catch((error: Error) => this.#options.changed({ kind: "failed", problem: error.message }));
			}, STOPPED_MS);
		});
	}

	/** Takes what the remote told over `link`. */
	async #told(link: Link, { version, port, forwards }: Told): Promise<void> {
		if (this.#link !== link) return;
		this.#signsIn = true;
		if (typeof port === "number") this.#remotePort = port;
		this.#options.changed({ kind: "connected", port: link.port });
		this.#options.versionChanged?.(typeof version === "string" ? version : null);
		await this.#listen(link, forwards);
	}

	/** A remote whose plugin is older than 0.8.0: asked instead, so it can still be used, and updated from here. */
	async #askOlder(link: Link): Promise<void> {
		const { port } = fields(await this.#ask("status"));
		if (this.#link !== link) return;
		this.#signsIn = false;
		if (typeof port === "number") this.#remotePort = port;
		this.#options.changed({ kind: "connected", port: link.port });
		await this.#checkVersion();
	}

	/** Listens here on each port the remote forwards now, and no longer on one it closed. */
	async #listen(link: Link, told: unknown): Promise<void> {
		const wanted = new Map<string, number>();
		for (const each of Array.isArray(told) ? told : []) {
			const { forward, port } = fields(each);
			if (typeof forward === "string" && typeof port === "number") wanted.set(forward, port);
		}
		for (const [forward, open] of link.forwards) {
			if (wanted.has(forward)) continue;
			open?.close();
			link.forwards.delete(forward);
		}
		const { log, name, pairing } = this.#options;
		for (const [forward, port] of wanted) {
			if (link.forwards.get(forward) !== undefined) continue;
			try {
				const open = await openForwardPort({ gate: link.gate, token: pairing.token, forward, port });
				if (this.#link !== link) return open.close();
				link.forwards.set(forward, open);
				log(`port ${port} of ${name} opens at localhost:${port}`);
			} catch (error) {
				// Tried again each time the remote tells its forwards: the port may be free then.
				if (!link.forwards.has(forward))
					log(`port ${port} of ${name} can't open here: ${(error as Error).message}`);
				link.forwards.set(forward, undefined);
			}
		}
	}

	async #checkVersion(): Promise<void> {
		const link = this.#link;
		if (link === undefined) return;
		try {
			const { version } = fields(await this.#ask("version"));
			if (this.#link === link) this.#options.versionChanged?.(typeof version === "string" ? version : "<0.3.0");
		} catch {
			if (this.#link === link) this.#options.versionChanged?.("<0.3.0");
		}
	}

	#ask(ask: string, args?: unknown, ms = ASK_MS): Promise<unknown> {
		if (this.#link === undefined) throw new Error("not connected");
		const to = this.#link.gate;
		const body =
			args === undefined
				? { token: this.#options.pairing.token, ask }
				: { token: this.#options.pairing.token, ask, args };
		return askLine(to, body, ms);
	}

	async #serverAnswer(request: unknown): Promise<unknown> {
		const { kind, name } = fields(request);
		const port = this.#link?.port ?? this.#options.port;
		if (kind === "status") return localStatus(await this.#ask("status"), this.#pid(), port);
		if (kind !== "command" || typeof name !== "string") return { kind: "invalid" };
		if (name === "owner-link") {
			if (this.#link !== undefined && this.#signsIn) return { kind: "answer", value: this.#link.grants.link() };
			return localLink(await this.#ask("owner-link"), port);
		}
		if (name === "stop") {
			setImmediate(() => this.#pause());
			return { kind: "answer", value: null };
		}
		return { kind: "unknown", name };
	}

	async #supervisorAnswer(request: unknown): Promise<unknown> {
		const { kind } = fields(request);
		if (kind === "status") return { kind: "supervising", pid: this.#pid(), server: this.#pid() };
		if (kind === "hand-over") return { kind: "handed-over", pid: this.#ended };
		if (kind !== "stop") return { kind: "invalid" };
		setImmediate(() => this.#pause());
		return { kind: "stopping" };
	}

	#pid(): number {
		return this.#link?.tunnel.pid() ?? this.#ended;
	}
}

/** The remote's status as this computer's: the local relay's pid for the Pi's, no workers, the local port. */
export function localStatus(answer: unknown, pid: number, port: number): unknown {
	const status = fields(answer);
	if (status.kind !== "running" && status.kind !== "starting") throw new Error("no status");
	return { ...status, pid, workers: [], ...(status.kind === "running" ? { port, host: "127.0.0.1" } : {}) };
}

/** The remote's owner link at the local port. */
export function localLink(answer: unknown, port: number): unknown {
	const { kind, value } = fields(answer);
	if (kind !== "answer" || typeof value !== "string") throw new Error("no owner link");
	const link = new URL(value);
	return { kind, value: `http://127.0.0.1:${port}${link.pathname}${link.search}${link.hash}` };
}

/** Makes `dir`, refusing one that holds anything but this plugin's own sockets: a real Pi's data. */
async function ownFolder(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	if (!(await stat(dir)).isDirectory()) throw new Error(`${dir} is no folder`);
	const others = (await readdir(dir)).filter((name) => name !== "server.sock" && name !== "supervisor.sock");
	if (others.length > 0) throw new Error(`${dir} holds a Pi of this computer: give the remote another name`);
	await chmod(dir, 0o700);
}

/** Listens on `path`, over a dead socket's file but never a live one's. */
async function listenOn(path: string, answer: (request: unknown) => Promise<unknown>): Promise<Server> {
	if (Buffer.byteLength(path) > MAX_SOCKET_PATH)
		throw new Error(`${path} is too long: give the remote a shorter name`);
	const live = await askLine({ path }, { kind: "status" }, 1000).then(
		() => true,
		(error: NodeJS.ErrnoException) => error.code !== "ENOENT" && error.code !== "ECONNREFUSED",
	);
	if (live) throw new Error(`${path} is in use`);
	await rm(path, { force: true });
	const server = createServer((socket) => answerLine(socket, answer));
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, resolve);
	});
	return server;
}

/** `port` when it is free on loopback, any free one for 0. */
export function freePort(port: number): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject()));
		});
	});
}

function endedPid(): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = execFile("/bin/sh", ["-c", ":"], () => {
			if (child.pid === undefined) reject(new Error("/bin/sh did not start"));
			else resolve(child.pid);
		});
	});
}
