// What runs on this computer: the share (tailcat or embedded Tailscale), the remotes' links, interactive Tailscale
// login, setup over SSH, and live relay switching over the gate. Told what to run (`apply`); how it stands goes to `show`.

import { randomBytes } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { AgentHub, type AgentPresence } from "./agent-tunnel.ts";
import type {
	Computer,
	MachineLinkState,
	RelayKind,
	RelaySwitch,
	RemotePi,
	Setup,
	SystemTailscale,
	TailscaleClientMode,
	TailscaleStatus,
} from "./contract.ts";
import { askLine, fields } from "./lines.ts";
import { hashOf, type Pairing, pairingCode, pairingOf, relayOf, tsNodeHostname } from "./pairing.ts";
import { PLUGIN_VERSION } from "./plugin.ts";
import { freePort, type LinkState, Remote, type RemoteTransport } from "./remote.ts";
import { addressIn, GATE_PORT, GateServer, Share } from "./share.ts";
import { type HostKeys, hostKeys, runScript, type Target, targetOf, trust, UnknownHost } from "./ssh.ts";
import { detectSystemTailscale, type SystemTailscaleInfo } from "./system-tailscale.ts";
import { ensureTailcat, genkey, Tailcat } from "./tailcat.ts";
import { ensureTsHelper, TsNode, type TsServeStatus, type TsState } from "./ts-helper.ts";

const SCRIPT = "https://raw.githubusercontent.com/VikashLoomba/pi-roam-always-on/main/setup.sh";
const LOOK_MS = 60_000;
const INSTALL_MS = 15 * 60_000;
const LINES = 12;
const SWITCH_TTL_MS = 10 * 60_000;
const SYSTEM_TS_POLL_MS = 15_000;

export type WantedRemote = {
	readonly id: string;
	readonly name: string;
	readonly port: number;
	readonly secret: string;
	readonly shareMachine: boolean;
	readonly relay: RelayKind;
	readonly tsMode: TailscaleClientMode | undefined;
};
export type WantedClient = { readonly key: string; readonly hash: string };
export type Wanted = {
	readonly shareRelay: RelayKind;
	readonly tailscaleHttps: boolean;
	readonly tailscaleHostname: string;
	readonly remotes: readonly WantedRemote[];
	readonly clients: readonly WantedClient[];
};

export type Shown = {
	readonly computer: Computer;
	readonly systemTailscale: SystemTailscale;
	readonly tailscale: TailscaleStatus;
	readonly httpsHost: string | null;
	readonly extraHashes: readonly string[];
	readonly links: Readonly<Record<string, LinkState>>;
	readonly machineLinks: Readonly<Record<string, MachineLinkState>>;
	readonly versions: Readonly<Record<string, string | null>>;
	readonly online: readonly string[];
	readonly setup: Setup;
	readonly relaySwitch: RelaySwitch;
};

export const NOTHING_SHOWN: Shown = {
	computer: { kind: "starting" },
	systemTailscale: { kind: "unavailable" },
	tailscale: { kind: "off" },
	httpsHost: null,
	extraHashes: [],
	links: {},
	machineLinks: {},
	versions: {},
	online: [],
	setup: { kind: "idle" },
	relaySwitch: { kind: "idle" },
};

export type LinksOptions = {
	readonly dataDir: string;
	readonly port: () => number | undefined;
	readonly daemon: () => string | undefined;
	readonly show: (shown: Shown) => void;
	readonly onPresence?: (key: string, presence: AgentPresence) => void;
	/** A remote's pairing, from the Pi's secrets. */
	readonly pairing: (remote: WantedRemote) => Promise<Pairing>;
	/** Lets a client in, with a new token (or a pre-generated hash). */
	readonly letIn: (client: { readonly key: string; readonly name: string; readonly hash?: string }) => Promise<string>;
	/** Commits a relay switch on this sharing Pi: switches `shareRelay`, stores the new client, drops `oldKey`. */
	readonly commitServerSwitch: (args: {
		readonly relay: RelayKind;
		readonly key: string;
		readonly name: string;
		readonly hash: string;
		readonly oldKey?: string;
	}) => Promise<void>;
	/** Sets this Pi's sharing relay (used when `setup.sh --relay ...` pairs this Pi). */
	readonly setShareRelay: (relay: RelayKind) => Promise<void>;
	/** Adds a remote; gives its name. */
	readonly add: (pairing: Pairing, tsMode?: TailscaleClientMode) => Promise<string>;
	/** Replaces an existing remote's pairing in place (same id, name, port and machine-sharing pref). */
	readonly replaceRemote: (
		id: string,
		pairing: Pairing,
		httpsUrl: string | null,
		tsMode?: TailscaleClientMode,
	) => Promise<void>;
};

type Running = { readonly made: string; close(): Promise<void> };
type RunningRemote = Running & {
	readonly relay: RelayKind;
	readonly tsMode: TailscaleClientMode | undefined;
	readonly clientKey: string;
	readonly name: string;
	setShareMachine(share: boolean): Promise<void>;
	updatePlugin(): Promise<void>;
	ask(ask: string, args?: unknown, ms?: number): Promise<unknown>;
};
type Tools = { readonly tailcat: string; readonly key: string; readonly keyFile: string };

type PendingServerSwitch = {
	readonly relay: RelayKind;
	readonly key: string;
	readonly name: string;
	readonly token: string;
	readonly hash: string;
	readonly timer: NodeJS.Timeout;
};

export class Links {
	readonly #options: LinksOptions;
	readonly #dir: string;
	#shown = NOTHING_SHOWN;
	#wanted: Wanted = {
		shareRelay: "tailcat",
		tailscaleHttps: false,
		tailscaleHostname: "",
		remotes: [],
		clients: [],
	};
	readonly #remotes = new Map<string, RunningRemote>();
	#share: Running | undefined;
	#gate: GateServer | undefined;
	#hub: AgentHub | undefined;
	#agentSocket: string | undefined;
	#tsNode: TsNode | undefined;
	#tsStarting: Promise<TsNode> | undefined;
	#tsHostname = "";
	#tsWantedExplicit = false;
	#systemTs: SystemTailscaleInfo | null = null;
	#systemTsTimer: NodeJS.Timeout | undefined;
	#pendingSwitch: PendingServerSwitch | undefined;
	#line: Promise<void> = Promise.resolve();
	#tools: Promise<Tools> | undefined;
	#setup: AbortController | undefined;
	#switchAbort: AbortController | undefined;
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

	get systemTailscale(): SystemTailscaleInfo | null {
		return this.#systemTs;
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
		this.#gate = await GateServer.open({
			dataDir: this.#options.dataDir,
			hashes: () => this.#effectiveHashes(),
			hooks: {
				relayStatus: () => this.#gateRelayStatus(),
				relayPrepare: (args) => this.#gateRelayPrepare(args),
				relayCommit: (args) => this.#gateRelayCommit(args),
				relayAbort: () => this.#gateRelayAbort(),
			},
		});
		this.#watcher = watch(this.#dir, (_event, file) => {
			if (file === null || file === "pair-request.json") this.#request();
		});
		this.#request();
		void this.#ready().catch(() => {});
		void this.#refreshSystemTailscale();
		this.#systemTsTimer = setInterval(() => void this.#refreshSystemTailscale(), SYSTEM_TS_POLL_MS);
		this.#systemTsTimer.unref();
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#closing.abort();
		clearInterval(this.#systemTsTimer);
		this.#watcher?.close();
		this.#setup?.abort();
		this.#switchAbort?.abort();
		this.#clearPendingSwitch();
		await this.#line;
		await Promise.all([this.#share, ...this.#remotes.values()].map((each) => each?.close()));
		await this.#tsNode?.close();
		this.#tsNode = undefined;
		await this.#gate?.close();
		this.#gate = undefined;
		await this.#hub?.close();
		this.#hub = undefined;
	}

	/** Updates `vikash.always-on` on connected remote `id` over its gate. */
	async updateRemote(id: string): Promise<void> {
		const remote = this.#remotes.get(id);
		if (remote === undefined) throw new Error("remote is not connected");
		await remote.updatePlugin();
	}

	/** Starts this Pi's embedded Tailscale node so the user can sign in interactively. */
	async startTailscale(hostnameOverride?: string): Promise<void> {
		this.#tsWantedExplicit = true;
		if (hostnameOverride !== undefined && hostnameOverride !== "") {
			const clean = hostnameOverride
				.toLowerCase()
				.replace(/[^a-z0-9-]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 63);
			if (clean !== "" && clean !== this.#tsHostname && this.#tsNode !== undefined) {
				await this.#tsNode.close();
				this.#tsNode = undefined;
				this.#tsStarting = undefined;
			}
			if (clean !== "") this.#tsHostname = clean;
		}
		await this.#ensureTsNode();
		await this.apply(this.#wanted);
	}

	/** Logs out and stops this Pi's embedded Tailscale node. */
	async logoutTailscale(): Promise<void> {
		this.#tsWantedExplicit = false;
		// Close any active remotes using the embedded Tailscale node so they don't keep polling dead forward ports.
		for (const [id, running] of [...this.#remotes]) {
			if (running.relay === "tailscale" && running.tsMode !== "system") {
				this.#remotes.delete(id);
				await running.close();
				this.#link(id, { kind: "failed", problem: "Sign in this computer's embedded Tailscale node to connect." });
				this.#machineLink(id, "off");
				this.#version(id, null);
			}
		}
		const node = this.#tsNode;
		this.#tsNode = undefined;
		this.#tsStarting = undefined;
		if (node !== undefined) {
			await node.logout().catch(() => {});
			await node.close();
		}
		this.#show({ tailscale: { kind: "off" }, httpsHost: null });
	}

	/** Runs `wanted` and nothing else; what is wanted as it runs already goes on. */
	apply(wanted: Wanted): Promise<void> {
		this.#wanted = wanted;
		this.#line = this.#line.then(() => this.#change(wanted)).catch((error: Error) => log("links", error.message));
		return this.#line;
	}

	async #change(wanted: Wanted): Promise<void> {
		if (this.#closed) return;
		const { shareRelay, tailscaleHostname, remotes, clients } = wanted;
		if (tailscaleHostname !== "" && this.#tsHostname === "") this.#tsHostname = tailscaleHostname;

		const allClients = [
			...clients,
			...(this.#pendingSwitch === undefined
				? []
				: [{ key: this.#pendingSwitch.key, hash: this.#pendingSwitch.hash }]),
		];
		this.#hub?.setClients(allClients);

		// Determine which server-side shares should run (one relay at a time, except temporary overlap during a switch).
		const tailcatClients = [
			...(shareRelay === "tailcat" ? clients : []),
			...(this.#pendingSwitch?.relay === "tailcat"
				? [{ key: this.#pendingSwitch.key, hash: this.#pendingSwitch.hash }]
				: []),
		];
		const wantTailcatShare = tailcatClients.length > 0 ? JSON.stringify(tailcatClients) : "";
		if ((this.#share?.made ?? "") !== wantTailcatShare) {
			await this.#share?.close();
			this.#share = undefined;
			if (wantTailcatShare !== "") {
				try {
					const { tailcat } = await this.#ready();
					const { dataDir } = this.#options;
					const say = (line: string) => log("share", line);
					const opened = await Share.open({
						dataDir,
						port: await this.#port(),
						clients: tailcatClients,
						...(this.#gate === undefined ? {} : { gateSocket: this.#gate.path }),
						...(this.#agentSocket === undefined ? {} : { agentSocket: this.#agentSocket }),
						tailcat,
						log: say,
					});
					this.#share = { made: wantTailcatShare, close: () => opened.close() };
				} catch (error) {
					log("share", `failed: ${(error as Error).message}`);
				}
			}
		}

		// Determine if this Pi needs its embedded Tailscale node running.
		// Remote servers always use the embedded node for sharing; clients only need it when a remote uses `embedded` mode
		// (i.e. local system Tailscale isn't used) or the user explicitly started it.
		const wantTsShare = shareRelay === "tailscale" || this.#pendingSwitch?.relay === "tailscale";
		const wantTsEmbeddedRemote = remotes.some((r) => r.relay === "tailscale" && r.tsMode !== "system");
		const wantTs = wantTsShare || wantTsEmbeddedRemote || this.#tsWantedExplicit;

		if (wantTs) {
			try {
				const node = await this.#ensureTsNode();
				if (wantTsShare) {
					const tsPeers = [
						...(shareRelay === "tailscale" ? clients.map((c) => c.key) : []),
						...(this.#pendingSwitch?.relay === "tailscale" ? [this.#pendingSwitch.key] : []),
					];
					const wantHttps = wanted.tailscaleHttps && node.state.magicDns && node.state.certDomains.length > 0;
					node.serve({
						page: await this.#port(),
						gate: this.#gate?.path ?? "",
						agent: this.#agentSocket ?? "",
						https: wantHttps,
						allowedPeers: tsPeers,
					});
					this.#syncTsShown(this.#tsHostname || tsNodeHostname(ownName()), node.state, node.serveStatus);
				} else {
					node.unserve();
					this.#show({ httpsHost: null });
					this.#syncTsShown(this.#tsHostname || tsNodeHostname(ownName()), node.state, node.serveStatus);
				}
			} catch (error) {
				log("tailscale", `failed: ${(error as Error).message}`);
			}
		} else if (this.#tsNode !== undefined) {
			const node = this.#tsNode;
			this.#tsNode = undefined;
			this.#tsStarting = undefined;
			await node.close();
			this.#show({ tailscale: { kind: "off" }, httpsHost: null });
		}
		void this.#writeStatusFile();

		// Reconcile outbound remotes.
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
			const pairing = await this.#options.pairing(remote);
			const relay = relayOf(pairing);
			let transport: RemoteTransport;
			let clientKey: string;
			if (relay === "tailscale") {
				if (remote.tsMode === "system") {
					const sys = this.#systemTs ?? (await this.#refreshSystemTailscale());
					if (sys === null) {
						changed({ kind: "failed", problem: "Local Tailscale isn't running on this computer." });
						return;
					}
					transport = { kind: "tailscale-direct" };
					clientKey = sys.nodeKey;
				} else {
					const node = await this.#ensureTsNode();
					const st = node.state;
					if (st.state !== "Running" || st.nodeKey === null) {
						changed({
							kind: "failed",
							problem:
								st.state === "NeedsLogin" || st.state === "NeedsMachineAuth"
									? "Sign in this computer's embedded Tailscale node to connect."
									: "Waiting for this computer's embedded Tailscale node…",
						});
						return;
					}
					transport = { kind: "tailscale", node, forwardId: id };
					clientKey = st.nodeKey;
				}
			} else {
				const { tailcat, key, keyFile } = await this.#ready();
				transport = { kind: "tailcat", tailcat, key: keyFile };
				clientKey = key;
			}
			const pisDir = dirname(this.#options.dataDir);
			const say = (line: string) => log(name, line);
			const opened = await Remote.open({
				name,
				pisDir,
				pairing,
				port,
				transport,
				clientKey,
				computerName: ownName(),
				shareMachine,
				daemon: this.#options.daemon(),
				log: say,
				changed,
				machineChanged,
				versionChanged,
			});
			this.#remotes.set(id, {
				made: remoteIdentity(remote),
				relay,
				tsMode: relay === "tailscale" ? (remote.tsMode ?? "embedded") : undefined,
				clientKey,
				name,
				setShareMachine: (share) => opened.setShareMachine(share),
				updatePlugin: () => opened.updatePlugin(),
				ask: (ask, args, ms) => opened.ask(ask, args, ms),
				close: () => opened.close(),
			});
		} catch (error) {
			changed({ kind: "failed", problem: (error as Error).message });
			log(name, `failed: ${(error as Error).message}`);
		}
	}

	// --- Local system Tailscale detection (client side) ---

	async #refreshSystemTailscale(): Promise<SystemTailscaleInfo | null> {
		if (this.#closed) return null;
		const prevKey = this.#systemTs?.nodeKey ?? null;
		const info = await detectSystemTailscale();
		if (this.#closed) return null;
		this.#systemTs = info;
		const nextShown: SystemTailscale =
			info === null
				? { kind: "unavailable" }
				: {
						kind: "running",
						hostname: info.hostname,
						dnsName: info.dnsName,
						ipv4: info.ipv4,
						tailnet: info.tailnet,
						nodeKey: info.nodeKey,
						command: `curl -fsSL ${SCRIPT} | sh -s -- --relay tailscale --allow ${info.nodeKey} --name '${ownName()}'`,
					};
		if (JSON.stringify(this.#shown.systemTailscale) !== JSON.stringify(nextShown)) {
			this.#show({ systemTailscale: nextShown });
		}
		if (info !== null && info.nodeKey !== prevKey) {
			if (this.#wanted.remotes.some((r) => r.relay === "tailscale" && r.tsMode === "system")) {
				void this.apply(this.#wanted);
			}
		}
		return info;
	}

	// --- Embedded Tailscale node management ---

	#ensureTsNode(): Promise<TsNode> {
		if (this.#tsNode !== undefined) return Promise.resolve(this.#tsNode);
		this.#tsStarting ??= this.#openTsNode().catch((error: Error) => {
			this.#tsStarting = undefined;
			this.#show({ tailscale: { kind: "failed", problem: error.message } });
			throw error;
		});
		return this.#tsStarting;
	}

	async #openTsNode(): Promise<TsNode> {
		this.#show({ tailscale: { kind: "starting" } });
		const binary = await ensureTsHelper(this.#dir, (line) => log("tailscale", line), this.#closing.signal);
		if (this.#closed) throw new Error("closed");
		const stateDir = join(this.#dir, "tsnet");
		await mkdir(stateDir, { recursive: true, mode: 0o700 });
		const host = this.#tsHostname || this.#wanted.tailscaleHostname || tsNodeHostname(ownName());
		this.#tsHostname = host;
		let wasRunning = false;
		let hadHttpsCerts = false;
		const node = new TsNode({
			binary,
			stateDir,
			hostname: host,
			log: (line) => log("tailscale", line),
			onState: (state) => {
				this.#syncTsShown(host, state, node.serveStatus);
				void this.#writeStatusFile();
				const nowRunning = state.state === "Running" && state.nodeKey !== null;
				const nowHttpsCerts = state.magicDns && state.certDomains.length > 0;
				if (
					(nowRunning && !wasRunning) ||
					(nowRunning && this.#wanted.tailscaleHttps && nowHttpsCerts !== hadHttpsCerts)
				) {
					wasRunning = nowRunning;
					hadHttpsCerts = nowHttpsCerts;
					// Connect waiting Tailscale remotes and reconcile opt-in HTTPS serve state.
					void this.apply(this.#wanted);
				} else {
					wasRunning = nowRunning;
					hadHttpsCerts = nowHttpsCerts;
				}
			},
			onServe: (serve) => {
				this.#syncTsShown(host, node.state, serve);
			},
			onError: (message) => {
				log("tailscale", message);
			},
		});
		this.#tsNode = node;
		return node;
	}

	#syncTsShown(hostnameText: string, state: TsState, serve: TsServeStatus): void {
		if (this.#closed) return;
		const wantHttps = this.#wanted.shareRelay === "tailscale" && this.#wanted.tailscaleHttps;
		const canHttps = state.magicDns && state.certDomains.length > 0;
		const httpsUrl = wantHttps && canHttps ? serve.httpsUrl : null;
		const httpsNote =
			wantHttps && state.state === "Running"
				? canHttps
					? serve.httpsNote
					: "Enable MagicDNS and HTTPS in your Tailscale admin console for direct https:// access."
				: null;
		const httpsHost = httpsUrl?.startsWith("https://") ? httpsUrl.slice("https://".length) : null;
		if (state.state === "Running") {
			const command =
				state.nodeKey === null
					? ""
					: `curl -fsSL ${SCRIPT} | sh -s -- --relay tailscale --allow ${state.nodeKey} --name '${ownName()}'`;
			this.#show({
				httpsHost,
				tailscale: {
					kind: "running",
					hostname: hostnameText,
					dnsName: state.dnsName,
					ipv4: state.ipv4,
					httpsUrl,
					httpsNote,
					tailnet: state.tailnet,
					nodeKey: state.nodeKey,
					command,
				},
			});
			return;
		}
		if (state.state === "NeedsLogin" || state.state === "NeedsMachineAuth") {
			this.#show({
				httpsHost: null,
				tailscale: { kind: "needsLogin", hostname: hostnameText, authUrl: state.authUrl },
			});
			return;
		}
		this.#show({ httpsHost: null, tailscale: { kind: "starting" } });
	}

	/** Writes a small non-secret status snapshot (`status.json`) for `setup.sh --list` to detect this running node. */
	async #writeStatusFile(): Promise<void> {
		if (this.#closed) return;
		const tsState = this.#tsNode?.state;
		const payload: Record<string, string> = {
			version: PLUGIN_VERSION,
			relay: this.#wanted.shareRelay,
			...(tsState === undefined ? {} : { tailscaleState: tsState.state }),
			...(this.#tsHostname !== "" ? { tailscaleHost: this.#tsHostname } : {}),
			...(tsState?.ipv4 ? { tailscaleIp: tsState.ipv4 } : {}),
		};
		const to = join(this.#dir, "status.json");
		try {
			await writeFile(`${to}.new`, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
			await rename(`${to}.new`, to);
		} catch {
			// Best-effort status file; ignore transient errors during shutdown.
		}
	}

	// --- Server-side gate hooks for live relay switching ---

	#effectiveHashes(): string[] {
		const hashes = this.#wanted.clients.map(({ hash }) => hash);
		if (this.#pendingSwitch !== undefined) hashes.push(this.#pendingSwitch.hash);
		return hashes;
	}

	#clearPendingSwitch(): void {
		if (this.#pendingSwitch === undefined) return;
		clearTimeout(this.#pendingSwitch.timer);
		this.#pendingSwitch = undefined;
		this.#show({ extraHashes: [] });
	}

	async #gateRelayStatus(): Promise<unknown> {
		return { relay: this.#wanted.shareRelay, tailscale: this.#shown.tailscale };
	}

	async #gateRelayPrepare(args: Record<string, unknown>): Promise<unknown> {
		const relay = args.relay;
		const key = args.key;
		const name = typeof args.name === "string" && args.name !== "" ? args.name.slice(0, 60) : "Computer";
		if (relay !== "tailcat" && relay !== "tailscale") throw new Error("relay must be tailcat or tailscale");
		if (typeof key !== "string" || !/^nodekey:[0-9a-f]{64}$/.test(key)) throw new Error("invalid client key");

		if (relay === "tailscale") {
			const node = await this.#ensureTsNode();
			if (node.state.state !== "Running") {
				// Wait briefly for initial state / login URL so the first poll returns immediately with authUrl.
				await node
					.waitFor(
						(st) =>
							st.state === "Running" ||
							((st.state === "NeedsLogin" || st.state === "NeedsMachineAuth") && st.authUrl !== null),
						this.#closing.signal,
						6_000,
					)
					.catch(() => node.state);
			}
			const st = node.state;
			if (st.state !== "Running" || (st.ipv4 === null && st.ipv6 === null && st.dnsName === null)) {
				return { status: "needs-login", authUrl: st.authUrl };
			}
			const pending = this.#ensurePendingSwitch("tailscale", key, name);
			await this.apply(this.#wanted);
			const port = await this.#port();
			const address = st.ipv4 ?? st.ipv6 ?? st.dnsName ?? "";
			const certDomain =
				this.#wanted.tailscaleHttps && st.magicDns ? st.certDomains[0]?.replace(/\.$/, "") : undefined;
			const httpsUrl = certDomain === undefined ? null : (node.serveStatus.httpsUrl ?? `https://${certDomain}`);
			return {
				status: "ready",
				code: pairingCode({
					relay: "tailscale",
					address,
					...(certDomain ? { dnsName: certDomain } : {}),
					token: pending.token,
					port,
					name: ownName(),
				}),
				httpsUrl,
			};
		}

		// Target is tailcat.
		const { tailcat } = await this.#ready();
		const address = await addressIn(this.#dir, tailcat);
		const pending = this.#ensurePendingSwitch("tailcat", key, name);
		await this.apply(this.#wanted);
		const port = await this.#port();
		return {
			status: "ready",
			code: pairingCode({ relay: "tailcat", address, token: pending.token, port, name: ownName() }),
			httpsUrl: null,
		};
	}

	#ensurePendingSwitch(relay: RelayKind, key: string, name: string): PendingServerSwitch {
		if (this.#pendingSwitch !== undefined && this.#pendingSwitch.relay === relay && this.#pendingSwitch.key === key) {
			return this.#pendingSwitch;
		}
		this.#clearPendingSwitch();
		const token = randomBytes(32).toString("base64url");
		const hash = hashOf(token);
		const timer = setTimeout(() => {
			this.#clearPendingSwitch();
			void this.apply(this.#wanted);
		}, SWITCH_TTL_MS);
		this.#pendingSwitch = { relay, key, name, token, hash, timer };
		this.#show({ extraHashes: [hash] });
		return this.#pendingSwitch;
	}

	async #gateRelayCommit(args: Record<string, unknown>): Promise<unknown> {
		const pending = this.#pendingSwitch;
		if (pending === undefined) throw new Error("no pending relay switch");
		if (args.relay !== pending.relay || args.keepKey !== pending.key) {
			throw new Error("relay switch mismatch");
		}
		const oldKey = typeof args.oldKey === "string" && args.oldKey !== pending.key ? args.oldKey : undefined;
		await this.#options.commitServerSwitch({
			relay: pending.relay,
			key: pending.key,
			name: pending.name,
			hash: pending.hash,
			...(oldKey === undefined ? {} : { oldKey }),
		});
		this.#clearPendingSwitch();
		return { ok: true };
	}

	async #gateRelayAbort(): Promise<unknown> {
		this.#clearPendingSwitch();
		await this.apply(this.#wanted);
		return { ok: true };
	}

	// --- Client-side live relay switch orchestrator ---

	switchRemoteRelay(id: string, target: RelayKind): void {
		const remote = this.#remotes.get(id);
		if (remote === undefined) throw new Error("remote must be connected to switch its relay");
		// Allow tailcat <-> tailscale, AND allow migrating an embedded Tailscale remote to local system Tailscale.
		if (remote.relay === target && !(target === "tailscale" && remote.tsMode === "embedded")) return;

		this.#switchAbort?.abort();
		const abort = new AbortController();
		this.#switchAbort = abort;
		const { signal } = abort;
		const remoteName = remote.name;
		const oldClientKey = remote.clientKey;

		const showSwitch = (phase: Extract<RelaySwitch, { kind: "working" }>["phase"], authUrl: string | null = null) => {
			if (!signal.aborted) {
				this.#show({ relaySwitch: { kind: "working", remoteId: id, remoteName, target, phase, authUrl } });
			}
		};

		void (async () => {
			let remotePrepared = false;
			let probeClose: (() => Promise<void>) | undefined;
			try {
				// 1. Prepare local relay on this computer: automatically prefer local system Tailscale when running,
				// falling back to the embedded node if no local Tailscale client is running.
				showSwitch("preparing-local");
				let newClientKey: string;
				let tsMode: TailscaleClientMode | undefined;
				let tsNode: TsNode | undefined;
				let tailcatTools: Tools | undefined;

				if (target === "tailscale") {
					const sys = await this.#refreshSystemTailscale();
					if (sys !== null) {
						newClientKey = sys.nodeKey;
						tsMode = "system";
					} else if (remote.relay === "tailscale" && remote.tsMode === "embedded") {
						throw new Error("Local Tailscale isn't running on this computer.");
					} else {
						this.#tsWantedExplicit = true;
						tsNode = await this.#ensureTsNode();
						if (tsNode.state.state !== "Running" || tsNode.state.nodeKey === null) {
							showSwitch("needs-local-login", tsNode.state.authUrl);
							const started = Date.now();
							while (tsNode.state.state !== "Running" || tsNode.state.nodeKey === null) {
								if (signal.aborted) throw new Error("cancelled");
								if (Date.now() - started > 5 * 60_000) {
									throw new Error("timed out waiting for this computer to sign in to Tailscale");
								}
								showSwitch("needs-local-login", tsNode.state.authUrl);
								await tsNode
									.waitFor(
										(st) =>
											(st.state === "Running" && st.nodeKey !== null) ||
											(st.authUrl !== null &&
												st.authUrl !==
													(this.#shown.relaySwitch.kind === "working"
														? this.#shown.relaySwitch.authUrl
														: null)),
										signal,
										5_000,
									)
									.catch(() => tsNode?.state);
							}
						}
						newClientKey = tsNode.state.nodeKey;
						tsMode = "embedded";
					}
				} else {
					tailcatTools = await this.#ready();
					newClientKey = tailcatTools.key;
				}

				// 2. Ask remote Pi over the existing gate to prepare the target relay.
				showSwitch("preparing-remote");
				let newPairing: Pairing | undefined;
				let httpsUrl: string | null = null;
				const prepStart = Date.now();
				while (newPairing === undefined) {
					if (signal.aborted) throw new Error("cancelled");
					if (Date.now() - prepStart > 5 * 60_000) {
						throw new Error(`timed out waiting for ${remoteName} to finish Tailscale sign-in`);
					}
					const res = fields(
						await remote.ask("relay-prepare", { relay: target, key: newClientKey, name: ownName() }, 30_000),
					);
					remotePrepared = true;
					if (res.status === "needs-login") {
						const authUrl = typeof res.authUrl === "string" && res.authUrl !== "" ? res.authUrl : null;
						showSwitch("needs-remote-login", authUrl);
						await sleep(2000, signal);
						continue;
					}
					if (res.status === "ready" && typeof res.code === "string") {
						newPairing = pairingOf(res.code);
						httpsUrl = typeof res.httpsUrl === "string" && res.httpsUrl !== "" ? res.httpsUrl : null;
						break;
					}
					throw new Error("remote returned an unexpected response during relay preparation");
				}

				// 3. Verify connectivity over the NEW relay's gate BEFORE committing.
				showSwitch("verifying");
				let probeTarget: { readonly host: string; readonly port: number };
				if (target === "tailscale" && tsMode === "system") {
					probeTarget = { host: newPairing.address, port: GATE_PORT };
				} else if (target === "tailscale") {
					if (tsNode === undefined) throw new Error("Tailscale node missing");
					const probePort = await freePort(0);
					const probeId = `probe:${id}`;
					await tsNode.forward(probeId, newPairing.address, [{ local: probePort, remote: GATE_PORT }]);
					probeClose = async () => tsNode?.unforward(probeId);
					probeTarget = { host: "127.0.0.1", port: probePort };
				} else {
					if (tailcatTools === undefined) throw new Error("tailcat missing");
					const probePort = await freePort(0);
					const proc = new Tailcat(
						tailcatTools.tailcat,
						["forward", `--key=${tailcatTools.keyFile}`, newPairing.address, `${probePort}:${GATE_PORT}`],
						(line) => log(`${remoteName}-switch`, line),
					);
					probeClose = () => proc.close();
					probeTarget = { host: "127.0.0.1", port: probePort };
				}

				let verified = false;
				let lastErr = "no answer";
				for (let attempt = 0; attempt < 20 && !signal.aborted; attempt++) {
					try {
						const st = fields(await askLine(probeTarget, { token: newPairing.token, ask: "status" }, 4_000));
						if (st.kind === "running" || st.kind === "starting") {
							verified = true;
							break;
						}
					} catch (error) {
						lastErr = (error as Error).message;
					}
					await sleep(1000, signal);
				}
				if (!verified) throw new Error(`could not reach ${remoteName} over ${target}: ${lastErr}`);

				// 4. Commit on the remote over the verified NEW relay, then replace local remote in-place.
				showSwitch("committing");
				await askLine(
					probeTarget,
					{
						token: newPairing.token,
						ask: "relay-commit",
						args: { relay: target, keepKey: newClientKey, oldKey: oldClientKey },
					},
					15_000,
				);
				if (probeClose !== undefined) {
					await probeClose();
					probeClose = undefined;
				}
				if (tsMode === "system") this.#tsWantedExplicit = false;

				await this.#options.replaceRemote(id, newPairing, httpsUrl, tsMode);
				if (!signal.aborted) this.#show({ relaySwitch: { kind: "idle" } });
			} catch (error) {
				if (probeClose !== undefined) await probeClose().catch(() => {});
				if (remotePrepared) {
					await remote.ask("relay-abort", undefined, 5_000).catch(() => {});
				}
				if (signal.aborted) {
					this.#show({ relaySwitch: { kind: "idle" } });
				} else {
					this.#show({
						relaySwitch: { kind: "failed", remoteId: id, target, problem: (error as Error).message },
					});
				}
			}
		})();
	}

	cancelSwitch(): void {
		this.#switchAbort?.abort();
		this.#switchAbort = undefined;
		this.#show({ relaySwitch: { kind: "idle" } });
	}

	// --- State helpers ---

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
		const { id, relay: rawRelay, key, name, hostname: reqHost } = fields(JSON.parse(await readFile(taken, "utf8")));
		await rm(taken, { force: true });
		if (typeof id !== "string" || !/^[\w-]{1,60}$/.test(id)) throw new Error("a request without an id");
		const authFile = join(this.#dir, `pair-auth-${id}`);
		let answer: string;
		try {
			if (typeof key !== "string" || !/^nodekey:[0-9a-f]{64}$/.test(key)) throw new Error("not a client key");
			const targetRelay: RelayKind = rawRelay === "tailscale" ? "tailscale" : "tailcat";
			const clientName = typeof name === "string" && name !== "" ? name : "Computer";
			if (targetRelay === "tailscale") {
				if (typeof reqHost === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(reqHost)) {
					this.#tsHostname = reqHost;
				}
				const node = await this.#ensureTsNode();
				const started = Date.now();
				let lastWrittenUrl = "";
				while (
					node.state.state !== "Running" ||
					(node.state.ipv4 === null && node.state.ipv6 === null && node.state.dnsName === null)
				) {
					if (this.#closed) throw new Error("server closing");
					if (Date.now() - started > 280_000) throw new Error("timed out waiting for Tailscale sign-in");
					if (node.state.authUrl !== null && node.state.authUrl !== lastWrittenUrl) {
						lastWrittenUrl = node.state.authUrl;
						await writeFile(`${authFile}.new`, `${lastWrittenUrl}\n`, { mode: 0o600 });
						await rename(`${authFile}.new`, authFile);
					}
					await node
						.waitFor(
							(st) =>
								(st.state === "Running" && (st.ipv4 !== null || st.ipv6 !== null || st.dnsName !== null)) ||
								(st.authUrl !== null && st.authUrl !== lastWrittenUrl),
							this.#closing.signal,
							5_000,
						)
						.catch(() => node.state);
				}
				const address = node.state.ipv4 ?? node.state.ipv6 ?? node.state.dnsName ?? "";
				const certDomain =
					this.#wanted.tailscaleHttps && node.state.magicDns
						? node.state.certDomains[0]?.replace(/\.$/, "")
						: undefined;
				const port = await this.#port();
				await this.#options.setShareRelay("tailscale");
				const token = await this.#options.letIn({ key, name: clientName });
				answer = `ok ${pairingCode({
					relay: "tailscale",
					address,
					...(certDomain ? { dnsName: certDomain } : {}),
					token,
					port,
					name: ownName(),
				})}`;
			} else {
				const { tailcat } = await this.#ready();
				const address = await addressIn(this.#dir, tailcat);
				const port = await this.#port();
				await this.#options.setShareRelay("tailcat");
				const token = await this.#options.letIn({ key, name: clientName });
				answer = `ok ${pairingCode({ address, token, port, name: ownName() })}`;
			}
		} catch (error) {
			answer = `error ${(error as Error).message}`;
		} finally {
			await rm(authFile, { force: true }).catch(() => {});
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

	install(pi: string | undefined, relay: RelayKind = "tailcat"): void {
		const { setup } = this.#shown;
		const target = this.#target;
		if (setup.kind !== "choose" || target === undefined) throw new Error("look for the computer's Pis first");
		if (pi !== undefined && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(pi)) throw new Error("not a Pi's name");
		const { target: text } = setup;
		this.#step(text, async (signal) => {
			let lines: string[] = [];
			let authUrl: string | undefined;
			const show = () =>
				this.#show({
					setup: { kind: "running", target: text, lines, ...(authUrl === undefined ? {} : { authUrl }) },
				});
			show();
			let key: string;
			let tsMode: TailscaleClientMode | undefined;
			if (relay === "tailscale") {
				const sys = await this.#refreshSystemTailscale();
				if (sys !== null) {
					key = sys.nodeKey;
					tsMode = "system";
				} else {
					const node = await this.#ensureTsNode();
					if (node.state.state !== "Running" || node.state.nodeKey === null) {
						throw new Error("Sign in this computer's embedded Tailscale node first.");
					}
					key = node.state.nodeKey;
					tsMode = "embedded";
				}
			} else {
				key = (await this.#ready()).key;
			}
			const args = [
				"--relay",
				relay,
				"--allow",
				key,
				"--name",
				ownName(),
				...(pi === undefined ? [] : ["--pi", pi]),
			];
			const line = (each: string) => {
				if (signal.aborted) return;
				const match = /^tailscale-auth-url (https:\/\/\S+)$/.exec(each);
				if (match?.[1] !== undefined) {
					authUrl = match[1];
					show();
					return;
				}
				lines = [...lines, each].slice(-LINES);
				show();
			};
			const out = await runScript(target, args, line, signal, INSTALL_MS);
			const code = /^pairing-code (\S+)$/m.exec(out)?.[1];
			if (code === undefined) throw new Error("the setup gave no pairing code");
			const name = await this.#options.add(pairingOf(code), tsMode);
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
function remoteIdentity({ id, name, port, secret, relay, tsMode }: WantedRemote): string {
	return JSON.stringify({ id, name, port, secret, relay, tsMode });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(new Error("cancelled"));
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("cancelled"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/** The Pis `setup.sh --list` printed, enriched with any `pi-plugin` lines for running Pis. */
export function pisIn(out: string): RemotePi[] {
	const pluginByPi = new Map<
		string,
		{
			readonly pluginVersion: string;
			readonly pluginRelay?: RelayKind;
			readonly tailscaleProvisioned?: boolean;
			readonly tailscaleHost?: string;
		}
	>();
	for (const match of out.matchAll(/^pi-plugin ([a-z0-9][a-z0-9-]*) (\S+) (tailcat|tailscale|-) (\S+) (\S+)$/gm)) {
		const [, name = "", ver = "", relay = "-", tsState = "-", tsHost = "-"] = match;
		const tsProvisioned =
			tsState === "Running" || tsState === "Starting" || tsState === "provisioned" ? true : undefined;
		pluginByPi.set(name, {
			pluginVersion: ver,
			...(relay === "tailcat" || relay === "tailscale" ? { pluginRelay: relay } : {}),
			...(tsProvisioned === undefined ? {} : { tailscaleProvisioned: tsProvisioned }),
			...(tsHost !== "-" ? { tailscaleHost: tsHost } : {}),
		});
	}
	return [...out.matchAll(/^pi ([a-z0-9][a-z0-9-]*) (\S+) (\d+|-)$/gm)].map(([, name = "", state, port]) => {
		const info = pluginByPi.get(name);
		return {
			name,
			running: state === "running",
			port: port === "-" ? null : Number(port),
			...(info === undefined ? {} : info),
		};
	});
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
