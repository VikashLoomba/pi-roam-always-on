// The always-on side: this Pi served over tailcat to the computers let in, and to nobody else.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_PORT, GATE_PORT, PAGE_PORT } from "./gate.ts";
import { genkey, Tailcat } from "./tailcat.ts";

export type ShareOptions = {
	/** The Pi's data directory. */
	readonly dataDir: string;
	/** The port its server listens on. */
	readonly port: number;
	/** The clients let in: their public keys. */
	readonly clients: readonly { readonly key: string }[];
	/** The gate's socket (`GateServer`). */
	readonly gateSocket: string;
	/** The computers' gateway's socket (`Gateway`), exposed on `AGENT_PORT`. */
	readonly agentSocket?: string;
	readonly tailcat: string;
	readonly log: (line: string) => void;
};

export class Share {
	readonly #tunnel: Tailcat;

	private constructor(tunnel: Tailcat) {
		this.#tunnel = tunnel;
	}

	static async open({ dataDir, port, clients, gateSocket, agentSocket, tailcat, log }: ShareOptions): Promise<Share> {
		// tailcat reads an empty list as "everyone".
		if (clients.length === 0) throw new Error("no client to share with");
		const dir = join(dataDir, "always-on");
		await addressIn(dir, tailcat);
		const args = ["serve", `--key=${join(dir, KEY)}`, `--allow=${clients.map(({ key }) => key).join(",")}`, "--log"];
		const ports = [
			`${PAGE_PORT}:${port}`,
			`${GATE_PORT}:${gateSocket}`,
			...(agentSocket === undefined ? [] : [`${AGENT_PORT}:${agentSocket}`]),
		];
		return new Share(new Tailcat(tailcat, [...args, ...ports], log));
	}

	close(): Promise<void> {
		return this.#tunnel.close();
	}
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
