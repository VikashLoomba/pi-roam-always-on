// The always-on side: this Pi served over tailcat to the clients let in, and to nobody else.
//
// Three tunnel ports: the Pi's page (80), an authenticated gate to the server's `server.sock` command channel (81),
// and the reverse `pi-env` agent hub (82). On the other computer the tunnel ends at a loopback port, so the gate
// requires the client's pairing token before forwarding requests to `server.sock`.

import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { answerLine, askLine, fields } from "./lines.ts";
import { known } from "./pairing.ts";
import { PLUGIN_VERSION } from "./plugin.ts";
import { genkey, Tailcat } from "./tailcat.ts";

/** The tunnel's ports. */
export const PAGE_PORT = 80;
export const GATE_PORT = 81;
export const AGENT_PORT = 82;

export type ShareOptions = {
	/** The Pi's data directory. */
	readonly dataDir: string;
	/** The port its server listens on. */
	readonly port: number;
	/** The clients let in: their public keys and their tokens' hashes. */
	readonly clients: readonly { readonly key: string; readonly hash: string }[];
	/** Optional reverse-agent Unix socket (`AgentHub`) exposed on `AGENT_PORT`. */
	readonly agentSocket?: string;
	readonly tailcat: string;
	readonly log: (line: string) => void;
};

export class Share {
	readonly #gate: Server;
	readonly #tunnel: Tailcat;

	private constructor(gate: Server, tunnel: Tailcat) {
		this.#gate = gate;
		this.#tunnel = tunnel;
	}

	static async open({ dataDir, port, clients, agentSocket, tailcat, log }: ShareOptions): Promise<Share> {
		// tailcat reads an empty list as "everyone".
		if (clients.length === 0) throw new Error("no client to share with");
		const dir = join(dataDir, "always-on");
		await addressIn(dir, tailcat);
		const hashes = clients.map(({ hash }) => hash);
		const socket = join(dir, "gate.sock");
		await rm(socket, { force: true });
		const gate = createServer((client) =>
			answerLine(client, (request) => gateAnswer(request, hashes, join(dataDir, "server.sock")), 120_000),
		);
		await new Promise<void>((resolve, reject) => {
			gate.once("error", reject);
			gate.listen(socket, resolve);
		});
		await chmod(socket, 0o600);
		const args = ["serve", `--key=${join(dir, KEY)}`, `--allow=${clients.map(({ key }) => key).join(",")}`, "--log"];
		const ports = [
			`${PAGE_PORT}:${port}`,
			`${GATE_PORT}:${socket}`,
			...(agentSocket === undefined ? [] : [`${AGENT_PORT}:${agentSocket}`]),
		];
		return new Share(gate, new Tailcat(tailcat, [...args, ...ports], log));
	}

	async close(): Promise<void> {
		await this.#tunnel.close();
		await new Promise<void>((resolve) => this.#gate.close(() => resolve()));
	}
}

/** The gate's answer: authenticates the client's token and answers `version` or forwards `status`/commands to `server.sock`. */
export async function gateAnswer(request: unknown, hashes: readonly string[], socket: string): Promise<unknown> {
	const { token: given, ask, args } = fields(request);
	if (typeof given !== "string" || !known(given, hashes)) throw new Error("wrong token");
	if (ask === "status") return askLine({ path: socket }, { kind: "status" }, 5_000);
	if (ask === "version") return { version: PLUGIN_VERSION };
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

const KEY = "server.private.json";

/** This Pi's tailcat address, made once with its key: it stays the same across restarts. */
export async function addressIn(dir: string, tailcat: string): Promise<string> {
	const file = join(dir, "server.address");
	const kept = await readFile(file, "utf8").catch(() => undefined);
	if (kept !== undefined) return kept.trim();
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const address = await genkey(tailcat, [`--key=${join(dir, KEY)}`, "--fixed-region", "--force"]);
	await writeFile(file, `${address}\n`, { mode: 0o600 });
	return address;
}
