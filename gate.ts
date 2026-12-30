// The always-on side's gate: the one local socket behind the tunnel (`gate.sock`) that paired computers ask, over tailcat
// and Tailscale alike. On the other computer the tunnel ends at a loopback port, so the gate asks for the computer's
// token at each connection.

import { chmod, mkdir, rm } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { askLine, fields, joined, readHeader } from "./lines.ts";
import { hashOf, known } from "./pairing.ts";
import { PLUGIN_VERSION } from "./plugin.ts";

/**
 * The tunnel's ports: the Pi's page (80), the gate (81), and the paired computers' gateway
 * (82, `gateway.ts`). With Tailscale, port 443
 * also serves direct tailnet-only HTTPS with an automatic Let's Encrypt certificate.
 */
export const PAGE_PORT = 80;
export const GATE_PORT = 81;
export const AGENT_PORT = 82;

/**
 * A port forward as the gate gives it: its id, the port it reaches, and the key of the paired computer the port is on
 * (`""`: this one).
 */
export type GateForward = { readonly forward: string; readonly port: number; readonly computer: string };

export type GateHooks = {
	readonly relayStatus?: () => Promise<unknown>;
	readonly relayPrepare?: (args: Record<string, unknown>) => Promise<unknown>;
	readonly relayCommit?: (args: Record<string, unknown>) => Promise<unknown>;
	readonly relayAbort?: () => Promise<unknown>;
};

export type GateServerOptions = {
	readonly dataDir: string;
	readonly hashes: () => readonly string[];
	/** The port the Pi's server listens on, once it does. */
	readonly port: () => Promise<number>;
	/** This Pi's port forwards now, for the computer of token hash `hash`. */
	readonly forwards: (hash: string) => readonly GateForward[];
	/** Serves connection `client`, `rest` read of it already, as one of forward `forward` of a paired computer. */
	readonly serve: (client: Socket, forward: GateForward, rest: Buffer) => void;
	readonly hooks?: GateHooks;
};

/** How often a held link is told where the Pi stands though nothing changed. */
const BEAT_MS = 20_000;

/**
 * Shared authenticated Unix-socket gate (`gate.sock`) used by both tailcat and Tailscale relays. A connection asks one
 * thing: a paired computer's `link`, held and told this Pi's version, port and forwards at once and at each change; a
 * `forward`'s stream; or what `gateAnswer` answers in a line.
 */
export class GateServer {
	readonly path: string;
	readonly #options: GateServerOptions;
	readonly #server: Server;
	readonly #connections = new Set<Socket>();
	/** The held links, each with its computer's token hash. */
	readonly #links = new Map<Socket, string>();
	readonly #beat: NodeJS.Timeout;

	private constructor(path: string, options: GateServerOptions) {
		this.path = path;
		this.#options = options;
		this.#server = createServer((client) => this.#serve(client));
		this.#beat = setInterval(() => this.changed(), BEAT_MS);
	}

	static async open(options: GateServerOptions): Promise<GateServer> {
		const dir = join(options.dataDir, "always-on");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const socket = join(dir, "gate.sock");
		await rm(socket, { force: true });
		const gate = new GateServer(socket, options);
		await new Promise<void>((resolve, reject) => {
			gate.#server.once("error", reject);
			gate.#server.listen(socket, resolve);
		});
		await chmod(socket, 0o600);
		return gate;
	}

	/** Tells every held link where the Pi stands now: its forwards changed. */
	changed(): void {
		for (const [link, hash] of this.#links) this.#tell(link, hash).catch(() => link.destroy());
	}

	/** Ends every held link, so its computer learns at once that the tunnel under it goes. */
	endLinks(): void {
		for (const link of this.#links.keys()) link.destroy();
	}

	async close(): Promise<void> {
		clearInterval(this.#beat);
		const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
		// Held links and forwards' streams end only here.
		for (const connection of this.#connections) connection.destroy();
		await closed;
		await rm(this.path, { force: true });
	}

	#serve(client: Socket): void {
		this.#connections.add(client);
		client.once("close", () => this.#connections.delete(client));
		client.on("error", () => client.destroy());
		client.setTimeout(120_000, () => client.destroy());
		readHeader(client, (request, rest) => {
			const { hashes, dataDir, hooks } = this.#options;
			const { token, ask } = request;
			if (ask === "link" || ask === "forward") {
				if (typeof token !== "string" || !known(token, hashes())) return void client.destroy();
				if (ask === "link") this.#hold(client, hashOf(token));
				else this.#forward(client, hashOf(token), fields(request.args).forward, rest);
				return;
			}
			client.resume();
			gateAnswer(request, hashes(), join(dataDir, "server.sock"), hooks).then(
				(answer) => client.end(`${JSON.stringify(answer)}\n`),
				() => client.destroy(),
			);
		});
	}

	#hold(client: Socket, hash: string): void {
		client.setTimeout(0);
		client.resume();
		this.#links.set(client, hash);
		client.once("close", () => this.#links.delete(client));
		this.#tell(client, hash).catch(() => client.destroy());
	}

	async #tell(link: Socket, hash: string): Promise<void> {
		const port = await this.#options.port().catch(() => undefined);
		if (port === undefined) return void link.destroy();
		const forwards = this.#options.forwards(hash).map((each) => ({ forward: each.forward, port: each.port }));
		if (link.writable) link.write(`${JSON.stringify({ version: PLUGIN_VERSION, port, forwards })}\n`);
	}

	/** Joins `client` to the program on the port of forward `id`; refused unless that forward is open for it now. */
	#forward(client: Socket, hash: string, id: unknown, rest: Buffer): void {
		const found = this.#options.forwards(hash).find(({ forward }) => forward === id);
		if (found === undefined) return void client.destroy();
		if (found.computer !== "") {
			client.setTimeout(0);
			client.write("ok\n");
			this.#options.serve(client, found, rest);
			return;
		}
		// By name: a dev server on macOS may listen on `::1` only.
		const program = connect(found.port, "localhost");
		const failed = () => client.destroy();
		program.once("error", failed);
		program.once("connect", () => {
			program.off("error", failed);
			client.setTimeout(0);
			client.write("ok\n");
			if (rest.length > 0) program.write(rest);
			joined(client, program);
		});
	}
}

/**
 * The gate's answer: authenticates the client's token and answers `version`, handles relay-switch hooks, or forwards
 * `status`/commands to `server.sock`.
 */
export async function gateAnswer(
	request: unknown,
	hashes: readonly string[],
	socket: string,
	hooks?: GateHooks,
): Promise<unknown> {
	const { token: given, ask, args } = fields(request);
	if (typeof given !== "string" || !known(given, hashes)) throw new Error("wrong token");
	if (ask === "status") return askLine({ path: socket }, { kind: "status" }, 5_000);
	if (ask === "version") return { version: PLUGIN_VERSION };
	if (ask === "relay-status") {
		if (hooks?.relayStatus === undefined) throw new Error("relay switching not supported");
		return hooks.relayStatus();
	}
	if (ask === "relay-prepare") {
		if (hooks?.relayPrepare === undefined) throw new Error("relay switching not supported");
		return hooks.relayPrepare(fields(args));
	}
	if (ask === "relay-commit") {
		if (hooks?.relayCommit === undefined) throw new Error("relay switching not supported");
		return hooks.relayCommit(fields(args));
	}
	if (ask === "relay-abort") {
		if (hooks?.relayAbort === undefined) throw new Error("relay switching not supported");
		return hooks.relayAbort();
	}
	if (typeof ask === "string" && ask !== "") {
		const timeoutMs = ask === "owner-link" ? 5_000 : 120_000;
		return askLine(
			{ path: socket },
			{ kind: "command", name: ask, ...(args === undefined ? {} : { args }) },
			timeoutMs,
		);
	}
	throw new Error("invalid request");
}
