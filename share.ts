// The always-on side: this Pi served over tailcat to the clients let in, and to nobody else.
//
// Two tunnel ports: the Pi's page, and a gate to the two questions the desktop app asks before it opens a page (its
// status and an owner link). An owner link makes its holder the owner, so the gate wants the client's token too: on the
// other computer the tunnel ends at a loopback port, which every user there can reach. Nothing else passes: `stop`
// least of all.

import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { answerLine, askLine, fields } from "./lines.ts";
import { known } from "./pairing.ts";
import { genkey, Tailcat } from "./tailcat.ts";

/** The tunnel's ports. */
export const PAGE_PORT = 80;
export const GATE_PORT = 81;

export type ShareOptions = {
	/** The Pi's data directory. */
	readonly dataDir: string;
	/** The port its server listens on. */
	readonly port: number;
	/** The clients let in: their public keys and their tokens' hashes. */
	readonly clients: readonly { readonly key: string; readonly hash: string }[];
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

	static async open({ dataDir, port, clients, tailcat, log }: ShareOptions): Promise<Share> {
		// tailcat reads an empty list as "everyone".
		if (clients.length === 0) throw new Error("no client to share with");
		const dir = join(dataDir, "always-on");
		await addressIn(dir, tailcat);
		const hashes = clients.map(({ hash }) => hash);
		const socket = join(dir, "gate.sock");
		await rm(socket, { force: true });
		const gate = createServer((client) =>
			answerLine(client, (request) => gateAnswer(request, hashes, join(dataDir, "server.sock"))),
		);
		await new Promise<void>((resolve, reject) => {
			gate.once("error", reject);
			gate.listen(socket, resolve);
		});
		await chmod(socket, 0o600);
		const args = ["serve", `--key=${join(dir, KEY)}`, `--allow=${clients.map(({ key }) => key).join(",")}`, "--log"];
		return new Share(gate, new Tailcat(tailcat, [...args, `${PAGE_PORT}:${port}`, `${GATE_PORT}:${socket}`], log));
	}

	async close(): Promise<void> {
		await this.#tunnel.close();
		await new Promise<void>((resolve) => this.#gate.close(() => resolve()));
	}
}

/** The gate's answer: the Pi's own to `status` and `owner-link`, for a request with a client's token. */
export async function gateAnswer(request: unknown, hashes: readonly string[], socket: string): Promise<unknown> {
	const { token: given, ask } = fields(request);
	if (typeof given !== "string" || !known(given, hashes)) throw new Error("wrong token");
	if (ask === "status") return askLine({ path: socket }, { kind: "status" }, 5000);
	if (ask === "owner-link") return askLine({ path: socket }, { kind: "command", name: "owner-link" }, 5000);
	throw new Error("not served");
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
