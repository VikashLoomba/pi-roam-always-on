// What runs on this computer: the share, the remotes' links, and a setup over SSH. Told what to run (`apply`); how it
// stands goes to `show`.

import { type FSWatcher, watch } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { AgentHub, type AgentPresence } from "./agent-tunnel.ts";
import type { Computer, MachineLinkState, RemotePi, Setup } from "./contract.ts";
import { fields } from "./lines.ts";
import { type Pairing, pairingCode, pairingOf } from "./pairing.ts";
import { type LinkState, Remote } from "./remote.ts";
import { addressIn, Share } from "./share.ts";
import { type HostKeys, hostKeys, runScript, type Target, targetOf, trust, UnknownHost } from "./ssh.ts";
import { ensureTailcat, genkey } from "./tailcat.ts";

const SCRIPT = "https://raw.githubusercontent.com/VikashLoomba/pi-roam-always-on/main/setup.sh";
const LOOK_MS = 60_000;
const INSTALL_MS = 15 * 60_000;
const LINES = 12;

export type WantedRemote = {
	readonly id: string;
	readonly name: string;
	readonly port: number;
	readonly secret: string;
	readonly shareMachine: boolean;
};
export type WantedClient = { readonly key: string; readonly hash: string };
export type Wanted = { readonly remotes: readonly WantedRemote[]; readonly clients: readonly WantedClient[] };

export type Shown = {
	readonly computer: Computer;
	readonly links: Readonly<Record<string, LinkState>>;
	readonly machineLinks: Readonly<Record<string, MachineLinkState>>;
	readonly versions: Readonly<Record<string, string | null>>;
	readonly online: readonly string[];
	readonly setup: Setup;
};
export const NOTHING_SHOWN: Shown = {
	computer: { kind: "starting" },
	links: {},
	machineLinks: {},
	versions: {},
	online: [],
	setup: { kind: "idle" },
};

export type LinksOptions = {
	readonly dataDir: string;
	readonly port: () => number | undefined;
	readonly daemon: () => string | undefined;
	readonly show: (shown: Shown) => void;
	readonly onPresence?: (key: string, presence: AgentPresence) => void;
	/** A remote's pairing, from the Pi's secrets. */
	readonly pairing: (remote: WantedRemote) => Promise<Pairing>;
	/** Lets a client in, with a new token. */
	readonly letIn: (client: { readonly key: string; readonly name: string }) => Promise<string>;
	/** Adds a remote; gives its name. */
	readonly add: (pairing: Pairing) => Promise<string>;
};

type Running = { readonly made: string; close(): Promise<void> };
type RunningRemote = Running & { setShareMachine(share: boolean): Promise<void>; updatePlugin(): Promise<void> };
type Tools = { readonly tailcat: string; readonly key: string; readonly keyFile: string };

export class Links {
	readonly #options: LinksOptions;
	readonly #dir: string;
	#shown = NOTHING_SHOWN;
	readonly #remotes = new Map<string, RunningRemote>();
	#share: Running | undefined;
	#hub: AgentHub | undefined;
	#agentSocket: string | undefined;
	#line: Promise<void> = Promise.resolve();
	#tools: Promise<Tools> | undefined;
	#setup: AbortController | undefined;
	#closing = new AbortController();
	#target: Target | undefined;
	#keys: HostKeys | undefined;
	#watcher: FSWatcher | undefined;
	#closed = false;

	constructor(options: LinksOptions) {
		this.#options = options;
		this.#dir = join(options.dataDir, "always-on");
	}

	get hub(): AgentHub | undefined {
		return this.#hub;
	}

	async open(): Promise<void> {
		await mkdir(this.#dir, { recursive: true, mode: 0o700 });
		await chmod(this.#dir, 0o700);
		this.#agentSocket = join(this.#dir, "agent.sock");
		this.#hub = await AgentHub.open({
			listen: this.#agentSocket,
			onPresence: (key, presence) => {
				if (this.#closed) return;
				this.#show({ online: this.#hub?.onlineKeys() ?? [] });
				this.#options.onPresence?.(key, presence);
			},
		});
		this.#watcher = watch(this.#dir, (_event, file) => {
			if (file === null || file === "pair-request.json") this.#request();
		});
		this.#request();
		void this.#ready().catch(() => {});
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#closing.abort();
		this.#watcher?.close();
		this.#setup?.abort();
		await this.#line;
		await Promise.all([this.#share, ...this.#remotes.values()].map((each) => each?.close()));
		await this.#hub?.close();
		this.#hub = undefined;
	}

	/** Updates `vikash.always-on` on connected remote `id` over its gate. */
	async updateRemote(id: string): Promise<void> {
		const remote = this.#remotes.get(id);
		if (remote === undefined) throw new Error("remote is not connected");
		await remote.updatePlugin();
	}

	/** Runs `wanted` and nothing else; what is wanted as it runs already goes on. */
	apply(wanted: Wanted): Promise<void> {
		this.#line = this.#line.then(() => this.#change(wanted)).catch((error: Error) => log("links", error.message));
		return this.#line;
	}

	async #change({ remotes, clients }: Wanted): Promise<void> {
		if (this.#closed) return;
		this.#hub?.setClients(clients);
		const share = clients.length === 0 ? "" : JSON.stringify(clients);
		if ((this.#share?.made ?? "") !== share) {
			await this.#share?.close();
			this.#share = undefined;
			if (share !== "") {
				try {
					const { tailcat } = await this.#ready();
					const { dataDir } = this.#options;
					const say = (line: string) => log("share", line);
					const opened = await Share.open({
						dataDir,
						port: await this.#port(),
						clients,
						...(this.#agentSocket === undefined ? {} : { agentSocket: this.#agentSocket }),
						tailcat,
						log: say,
					});
					this.#share = { made: share, close: () => opened.close() };
				} catch (error) {
					log("share", `failed: ${(error as Error).message}`);
				}
			}
		}
		for (const [id, running] of this.#remotes) {
			const remote = remotes.find((each) => each.id === id);
			if (remote !== undefined && remoteIdentity(remote) === running.made) {
				await running.setShareMachine(remote.shareMachine);
				continue;
			}
			this.#remotes.delete(id);
			await running.close();
			this.#link(id, undefined);
			this.#machineLink(id, undefined);
			this.#version(id, undefined);
		}
		for (const remote of remotes) if (!this.#remotes.has(remote.id)) await this.#connect(remote);
	}

	/** One link's failure leaves the others running; the page and the log say it. */
	async #connect(remote: WantedRemote): Promise<void> {
		const { id, name, port, shareMachine } = remote;
		const changed = (state: LinkState) => this.#link(id, state);
		const machineChanged = (state: MachineLinkState) => this.#machineLink(id, state);
		const versionChanged = (version: string | null) => this.#version(id, version);
		changed({ kind: "connecting" });
		try {
			const { tailcat, key, keyFile } = await this.#ready();
			const pairing = await this.#options.pairing(remote);
			const pisDir = dirname(this.#options.dataDir);
			const say = (line: string) => log(name, line);
			const opened = await Remote.open({
				name,
				pisDir,
				pairing,
				port,
				key: keyFile,
				clientKey: key,
				computerName: ownName(),
				shareMachine,
				daemon: this.#options.daemon(),
				tailcat,
				log: say,
				changed,
				machineChanged,
				versionChanged,
			});
			this.#remotes.set(id, {
				made: remoteIdentity(remote),
				setShareMachine: (share) => opened.setShareMachine(share),
				updatePlugin: () => opened.updatePlugin(),
				close: () => opened.close(),
			});
		} catch (error) {
			changed({ kind: "failed", problem: (error as Error).message });
			log(name, `failed: ${(error as Error).message}`);
		}
	}

	#link(id: string, state: LinkState | undefined): void {
		const { [id]: _, ...links } = this.#shown.links;
		this.#show({ links: state === undefined ? links : { ...links, [id]: state } });
	}

	#machineLink(id: string, state: MachineLinkState | undefined): void {
		const { [id]: _, ...machineLinks } = this.#shown.machineLinks;
		this.#show({ machineLinks: state === undefined ? machineLinks : { ...machineLinks, [id]: state } });
	}

	#version(id: string, version: string | null | undefined): void {
		const { [id]: _, ...versions } = this.#shown.versions;
		this.#show({ versions: version === undefined ? versions : { ...versions, [id]: version } });
	}

	#show(change: Partial<Shown>): void {
		this.#shown = { ...this.#shown, ...change };
		if (!this.#closed) this.#options.show(this.#shown);
	}

	/** tailcat and this computer's key, made once; tried again after a failure. */
	#ready(): Promise<Tools> {
		this.#tools ??= this.#prepare().then(
			(tools) => {
				const command = `curl -fsSL ${SCRIPT} | sh -s -- --allow ${tools.key} --name '${ownName()}'`;
				this.#show({ computer: { kind: "ready", key: tools.key, command } });
				return tools;
			},
			(error: Error) => {
				this.#tools = undefined;
				this.#show({ computer: { kind: "failed", problem: error.message } });
				throw error;
			},
		);
		return this.#tools;
	}

	async #prepare(): Promise<Tools> {
		const tailcat = await ensureTailcat(this.#dir, (line) => log("tailcat", line), this.#closing.signal);
		const keyFile = join(this.#dir, "client.private.json");
		const shown = join(this.#dir, "client.public");
		const kept = await readFile(shown, "utf8").catch(() => undefined);
		if (kept !== undefined) return { tailcat, key: kept.trim(), keyFile };
		const key = await genkey(tailcat, ["--client", `--key=${keyFile}`, "--force"]);
		await writeFile(shown, `${key}\n`, { mode: 0o600 });
		return { tailcat, key, keyFile };
	}

	/** The server's port: plugins run a moment before it listens. */
	async #port(): Promise<number> {
		for (let tries = 0; tries < 300 && !this.#closed; tries++) {
			const port = this.#options.port();
			if (port !== undefined) return port;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error("the Pi's server does not listen");
	}

	// The setup script's request: a file only this computer's user can write, answered in one only they can read.

	#request(): void {
		void this.#answer().catch((error: Error) => log("pairing", error.message));
	}

	async #answer(): Promise<void> {
		const file = join(this.#dir, "pair-request.json");
		const taken = join(this.#dir, "pair-request.taken");
		try {
			await rename(file, taken);
		} catch {
			return;
		}
		const { id, key, name } = fields(JSON.parse(await readFile(taken, "utf8")));
		await rm(taken, { force: true });
		if (typeof id !== "string" || !/^[\w-]{1,60}$/.test(id)) throw new Error("a request without an id");
		let answer: string;
		try {
			if (typeof key !== "string" || !/^nodekey:[0-9a-f]{64}$/.test(key)) throw new Error("not a client key");
			const { tailcat } = await this.#ready();
			const address = await addressIn(this.#dir, tailcat);
			const port = await this.#port();
			const token = await this.#options.letIn({
				key,
				name: typeof name === "string" && name !== "" ? name : "Computer",
			});
			answer = `ok ${pairingCode({ address, token, port, name: ownName() })}`;
		} catch (error) {
			answer = `error ${(error as Error).message}`;
		}
		const to = join(this.#dir, `pair-answer-${id}`);
		await writeFile(`${to}.new`, `${answer}\n`, { mode: 0o600 });
		await rename(`${to}.new`, to);
	}

	// A setup over SSH: one at a time, each step ending in a state of `Setup`.

	look(text: string): void {
		const target = targetOf(text);
		this.#target = target;
		this.#step(text, async (signal) => {
			this.#show({ setup: { kind: "looking", target: text } });
			try {
				const out = await runScript(target, ["--list"], () => {}, signal, LOOK_MS);
				return { kind: "choose", target: text, installed: /^roam installed$/m.test(out), pis: pisIn(out) };
			} catch (error) {
				if (!(error instanceof UnknownHost)) throw error;
				this.#keys = await hostKeys(target);
				return { kind: "unknownHost", target: text, fingerprints: [...this.#keys.fingerprints] };
			}
		});
	}

	async trustHost(): Promise<void> {
		const { setup } = this.#shown;
		const keys = this.#keys;
		if (setup.kind !== "unknownHost" || keys === undefined) throw new Error("no computer to trust");
		this.#keys = undefined;
		await trust(keys);
		this.look(setup.target);
	}

	install(pi: string | undefined): void {
		const { setup } = this.#shown;
		const target = this.#target;
		if (setup.kind !== "choose" || target === undefined) throw new Error("look for the computer's Pis first");
		if (pi !== undefined && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(pi)) throw new Error("not a Pi's name");
		const { target: text } = setup;
		this.#step(text, async (signal) => {
			let lines: string[] = [];
			const show = () => this.#show({ setup: { kind: "running", target: text, lines } });
			show();
			const { key } = await this.#ready();
			const args = ["--allow", key, "--name", ownName(), ...(pi === undefined ? [] : ["--pi", pi])];
			const line = (each: string) => {
				if (signal.aborted) return;
				lines = [...lines, each].slice(-LINES);
				show();
			};
			const out = await runScript(target, args, line, signal, INSTALL_MS);
			const code = /^pairing-code (\S+)$/m.exec(out)?.[1];
			if (code === undefined) throw new Error("the setup gave no pairing code");
			const name = await this.#options.add(pairingOf(code));
			return { kind: "done", target: text, name };
		});
	}

	cancelSetup(): void {
		this.#setup?.abort();
		this.#setup = undefined;
		this.#show({ setup: { kind: "idle" } });
	}

	#step(target: string, run: (signal: AbortSignal) => Promise<Setup>): void {
		this.#setup?.abort();
		const abort = new AbortController();
		this.#setup = abort;
		void run(abort.signal).then(
			(setup) => {
				if (!abort.signal.aborted) this.#show({ setup });
			},
			(error: Error) => {
				if (abort.signal.aborted) return;
				const { setup } = this.#shown;
				const lines = setup.kind === "running" ? setup.lines : [];
				this.#show({ setup: { kind: "failed", target, problem: error.message, lines } });
			},
		);
	}
}

/** What identifies a remote tunnel: everything except `shareMachine`, which toggles in place. */
function remoteIdentity({ id, name, port, secret }: WantedRemote): string {
	return JSON.stringify({ id, name, port, secret });
}

/** The Pis `setup.sh --list` printed. */
export function pisIn(out: string): RemotePi[] {
	return [...out.matchAll(/^pi ([a-z0-9][a-z0-9-]*) (\S+) (\d+|-)$/gm)].map(([, name = "", state, port]) => ({
		name,
		running: state === "running",
		port: port === "-" ? null : Number(port),
	}));
}

/** This computer's name as the other one shows it; safe in a shell's quotes. */
function ownName(): string {
	const name = hostname()
		.replace(/\.(local|lan|home)$/, "")
		.replace(/[^A-Za-z0-9 ._-]/g, "")
		.slice(0, 60);
	return name === "" ? "Computer" : name;
}

function log(name: string, line: string): void {
	console.log(`always-on: ${name}: ${line}`);
}
