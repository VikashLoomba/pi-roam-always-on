// This computer as a machine of a remote Pi: `pi-env agent` (`agent-cli.ts`) enrolled at that Pi's gateway
// (`gateway.ts`), as `pi-env install` makes a computer a machine at Radius. The agent keeps its connection itself (its
// heartbeat, its tries) and its port forwards in its folder; it runs with the login shell's environment.
//
// pi-env takes a gateway without TLS on this computer's `localhost` only. The tunnel to the remote may end elsewhere
// (the system's Tailscale), so a port here leads there. That port is another one at each start, so the agent is enrolled
// anew at each, with the pairing's token as its code.

import { connect, createServer, type NetConnectOpts, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { type AgentCli, agentCli } from "./agent-cli.ts";
import type { MachineLinkState } from "./contract.ts";
import { joined } from "./lines.ts";

export type MachineAgentOptions = {
	/** The remote's gateway, at the tunnel's end. */
	readonly gateway: NetConnectOpts;
	readonly token: string;
	/** This computer's name. */
	readonly name: string;
	/** pi-env on this computer. */
	readonly daemon: string | undefined;
	/** The agent's folder, for this remote alone. */
	readonly state: string;
	readonly log: (line: string) => void;
	readonly changed: (state: MachineLinkState) => void;
};

const RETRY_MIN_MS = 1_000;

const RETRY_MAX_MS = 30_000;

/** How long the agent is given between two reads while it connects, and once it is connected. */
const SETTLE_MS = 2_000;
const LOOK_MS = 15_000;

/** What the agent says of its connection, as the settings show it. */
const STATES: Readonly<Record<string, MachineLinkState>> = {
	connecting: "connecting",
	retrying: "connecting",
	connected: "connected",
	revoked: "failed",
	stopped: "failed",
};

/** Keeps the agent of one remote running until it is closed: see the file's head. */
export class MachineAgent {
	readonly #options: MachineAgentOptions;
	readonly #end = new AbortController();
	readonly #ended: Promise<void>;
	/** Why it failed last: said once however often it is tried. */
	#problem = "";

	constructor(options: MachineAgentOptions) {
		this.#options = options;
		this.#ended = this.#keep(this.#end.signal).catch((error: Error) => this.#failed(error));
	}

	/** Ends the agent, and with it what the remote's sessions run here. */
	async close(): Promise<void> {
		this.#end.abort();
		await this.#ended;
	}

	#changed(state: MachineLinkState): void {
		if (!this.#end.signal.aborted) this.#options.changed(state);
	}

	#failed(error: Error): void {
		if (this.#end.signal.aborted) return;
		if (error.message !== this.#problem) this.#options.log(`this computer as a machine: ${error.message}`);
		this.#problem = error.message;
		this.#changed("failed");
	}

	async #keep(signal: AbortSignal): Promise<void> {
		const { daemon, state, gateway, token, name } = this.#options;
		if (daemon === undefined) throw new Error("no pi-env for this computer");
		const cli = agentCli(daemon, state);
		const way = await wayTo(gateway);
		try {
			let wait = RETRY_MIN_MS;
			while (!signal.aborted) {
				this.#changed("connecting");
				try {
					await cli.enroll({ code: token, gateway: `http://127.0.0.1:${way.port}`, name }, signal);
					const over = new AbortController();
					const connected = () => {
						wait = RETRY_MIN_MS;
						this.#problem = "";
					};
					await cli
						.run((pid) => void this.#follow(cli, pid, connected, over.signal), signal)
						.finally(() => over.abort());
				} catch (error) {
					this.#failed(error as Error);
				}
				await sleep(wait, undefined, { signal }).catch(() => {});
				wait = Math.min(wait * 2, RETRY_MAX_MS);
			}
		} finally {
			way.close();
		}
	}

	/** Shows how agent `pid` stands until `signal` aborts; `connected` is called each time it reads connected. */
	async #follow(cli: AgentCli, pid: number, connected: () => void, signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			// A failed read is tried again: the agent runs on.
			const relay = await cli.status(signal).then(
				(status) => status.relay,
				() => null,
			);
			if (signal.aborted) return;
			// Until it reports itself, its folder has an earlier one's report.
			const state = relay?.pid === pid ? (STATES[relay.relay] ?? "connecting") : "connecting";
			this.#changed(state);
			if (state === "connected") connected();
			await sleep(state === "connected" ? LOOK_MS : SETTLE_MS, undefined, { signal }).catch(() => {});
		}
	}
}

/** A port of this computer's `localhost` whose connections go to `target`. */
async function wayTo(target: NetConnectOpts): Promise<{ readonly port: number; close(): void }> {
	const sockets = new Set<Socket>();
	const server = createServer((client) => {
		sockets.add(client);
		client.once("close", () => sockets.delete(client));
		joined(client, connect(target));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	return {
		port: typeof address === "object" && address !== null ? address.port : 0,
		close: () => {
			server.close();
			for (const socket of sockets) socket.destroy();
		},
	};
}
