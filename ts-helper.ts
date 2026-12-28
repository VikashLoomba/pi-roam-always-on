// The embedded Tailscale (`tsnet`) helper process: found or downloaded once, kept running,
// and controlled with newline-delimited JSON over stdin/stdout. Exits automatically when stdin closes.

import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, constants, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { fields } from "./lines.ts";

const run = promisify(execFile);

export const TS_HELPER_VERSION = "0.1.0";
const RELEASES = "https://github.com/VikashLoomba/pi-roam-always-on/releases/download";

/** Standard folders checked besides PATH (macOS Dock apps have a minimal PATH). */
const FOLDERS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

/**
 * Release archives by platform, with pinned SHA-256 checksums.
 * Empty `sha256` refuses unverified downloads until the corresponding GitHub Release is published.
 */
const ARCHIVES: Readonly<Record<string, { readonly file: string; readonly sha256: string }>> = {
	"darwin-arm64": {
		file: "darwin_arm64",
		sha256: "72cc47778af39423c779f4c21ed8fd461f7118f0289544b6decf42810e1dca0e",
	},
	"darwin-x64": {
		file: "darwin_amd64",
		sha256: "73179d99bd9e5e5a3471df42940f544bf55106934d5e1ffaf8de042e5eadb3a9",
	},
	"linux-x64": {
		file: "linux_amd64",
		sha256: "0c76e2c0e018be85081c0636edad873fb42705a92337d9b0d2102b4392d0e99e",
	},
	"linux-arm64": {
		file: "linux_arm64",
		sha256: "be6c4a273d05b79e08c85f876a0311f76d97e6d58e102fafc86cab6812eaf91d",
	},
};

export type TsState = {
	readonly state: string;
	readonly authUrl: string | null;
	readonly dnsName: string | null;
	readonly ipv4: string | null;
	readonly ipv6: string | null;
	readonly certDomains: readonly string[];
	readonly tailnet: string | null;
	readonly nodeKey: string | null;
	readonly magicDns: boolean;
};

export const INITIAL_TS_STATE: TsState = {
	state: "Starting",
	authUrl: null,
	dnsName: null,
	ipv4: null,
	ipv6: null,
	certDomains: [],
	tailnet: null,
	nodeKey: null,
	magicDns: false,
};

export type TsServeStatus = {
	readonly httpsUrl: string | null;
	readonly httpsNote: string | null;
	readonly ports: readonly number[];
	readonly error: string | null;
};

export const INITIAL_TS_SERVE: TsServeStatus = {
	httpsUrl: null,
	httpsNote: null,
	ports: [],
	error: null,
};

export type TsServeSpec = {
	readonly page: number;
	readonly gate: string;
	readonly agent: string;
	readonly https: boolean;
	readonly allowedPeers: readonly string[];
};

export type TsPortMapping = { readonly local: number; readonly remote: number };

export type TsNodeOptions = {
	readonly binary: string;
	readonly stateDir: string;
	readonly hostname: string;
	readonly controlUrl?: string;
	readonly authKey?: string;
	readonly ephemeral?: boolean;
	readonly log: (line: string) => void;
	readonly onState?: (state: TsState) => void;
	readonly onServe?: (serve: TsServeStatus) => void;
	readonly onError?: (message: string) => void;
};

/** `always-on-ts`'s path: env override, cached binary, installed on PATH, or downloaded from GitHub Releases. */
export async function ensureTsHelper(dir: string, log: (line: string) => void, signal?: AbortSignal): Promise<string> {
	const kept = join(dir, `always-on-ts-${TS_HELPER_VERSION}`);
	const envBin = process.env.ALWAYS_ON_TS_BIN?.trim();
	const localBin = join(homedir(), ".local", "bin");
	const searchPath = [...(process.env.PATH ?? "").split(delimiter), localBin, ...FOLDERS].filter(Boolean);
	const candidates = [...(envBin ? [envBin] : []), kept, ...searchPath.map((folder) => join(folder, "always-on-ts"))];
	for (const each of candidates) {
		const found = await access(each, constants.X_OK).then(
			() => true,
			() => false,
		);
		if (found) return each;
	}
	const key = `${process.platform}-${process.arch}`;
	const archive = ARCHIVES[key];
	if (archive === undefined) {
		throw new Error(
			`always-on-ts isn't installed, and has no release binary for ${process.platform} ${process.arch}`,
		);
	}
	if (archive.sha256 === "") {
		throw new Error(
			`always-on-ts isn't installed on this computer (${key}). Build tshelper/ and install always-on-ts into ~/.local/bin (or set ALWAYS_ON_TS_BIN).`,
		);
	}
	const url = `${RELEASES}/ts-helper-v${TS_HELPER_VERSION}/always-on-ts_${TS_HELPER_VERSION}_${archive.file}.tar.gz`;
	log(`downloading ${url}`);
	const timeout = AbortSignal.timeout(120_000);
	const answer = await fetch(url, { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) });
	if (!answer.ok) throw new Error(`always-on-ts download failed: HTTP ${answer.status}`);
	const bytes = Buffer.from(await answer.arrayBuffer());
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	if (sha256 !== archive.sha256) throw new Error("always-on-ts download has the wrong checksum");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const work = await mkdtemp(join(dir, "ts-download-"));
	try {
		await writeFile(join(work, "always-on-ts.tar.gz"), bytes);
		await run("tar", ["-xzf", join(work, "always-on-ts.tar.gz"), "-C", work, "always-on-ts"], { timeout: 60_000 });
		await chmod(join(work, "always-on-ts"), 0o700);
		await rename(join(work, "always-on-ts"), kept);
	} finally {
		await rm(work, { recursive: true, force: true });
	}
	return kept;
}

type PendingForward = {
	readonly resolve: () => void;
	readonly reject: (error: Error) => void;
	readonly timer: NodeJS.Timeout;
};

type Waiter = {
	readonly predicate: (state: TsState) => boolean;
	readonly resolve: (state: TsState) => void;
	readonly reject: (error: Error) => void;
	readonly cleanup: () => void;
};

/** One embedded Tailscale node running via `always-on-ts`; restarts on crash and replays serve/forward state. */
export class TsNode {
	readonly #options: TsNodeOptions;
	#child: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
	#timer: NodeJS.Timeout | undefined;
	#closed = false;
	#pause = 1000;
	#state: TsState = INITIAL_TS_STATE;
	#serveStatus: TsServeStatus = INITIAL_TS_SERVE;
	#serveSpec: TsServeSpec | undefined;
	readonly #forwards = new Map<string, { readonly target: string; readonly ports: readonly TsPortMapping[] }>();
	readonly #pendingForwards = new Map<string, PendingForward>();
	readonly #waiters = new Set<Waiter>();
	#logoutWaiter:
		| { readonly resolve: () => void; readonly reject: (error: Error) => void; readonly timer: NodeJS.Timeout }
		| undefined;

	constructor(options: TsNodeOptions) {
		this.#options = options;
		this.#start();
	}

	get pid(): number | undefined {
		return this.#child?.pid;
	}

	get state(): TsState {
		return this.#state;
	}

	get serveStatus(): TsServeStatus {
		return this.#serveStatus;
	}

	login(): void {
		this.#send({ cmd: "login" });
	}

	async logout(): Promise<void> {
		this.#serveSpec = undefined;
		this.#forwards.clear();
		if (this.#closed) return;
		const prior = this.#logoutWaiter;
		if (prior !== undefined) {
			clearTimeout(prior.timer);
			prior.reject(new Error("superseded"));
		}
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#logoutWaiter = undefined;
				reject(new Error("logout timed out"));
			}, 12_000);
			this.#logoutWaiter = { resolve, reject, timer };
			this.#send({ cmd: "logout" });
		});
	}

	serve(spec: TsServeSpec): void {
		this.#serveSpec = spec;
		this.#send({
			cmd: "serve",
			page: spec.page,
			gate: spec.gate,
			agent: spec.agent,
			https: spec.https,
			allowedPeers: [...spec.allowedPeers],
		});
	}

	unserve(): void {
		this.#serveSpec = undefined;
		this.#serveStatus = INITIAL_TS_SERVE;
		this.#send({ cmd: "unserve" });
	}

	forward(id: string, target: string, ports: readonly TsPortMapping[]): Promise<void> {
		if (this.#closed) return Promise.reject(new Error("Tailscale node is closed"));
		this.#forwards.set(id, { target, ports: [...ports] });
		const prev = this.#pendingForwards.get(id);
		if (prev !== undefined) {
			clearTimeout(prev.timer);
			prev.reject(new Error("forward superseded"));
			this.#pendingForwards.delete(id);
		}
		return new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pendingForwards.delete(id);
				reject(new Error("Tailscale forward timed out"));
			}, 15_000);
			this.#pendingForwards.set(id, { resolve, reject, timer });
			this.#send({ cmd: "forward", id, target, ports });
		});
	}

	unforward(id: string): void {
		this.#forwards.delete(id);
		const prev = this.#pendingForwards.get(id);
		if (prev !== undefined) {
			clearTimeout(prev.timer);
			this.#pendingForwards.delete(id);
			prev.reject(new Error("forward closed"));
		}
		this.#send({ cmd: "unforward", id });
	}

	waitFor(predicate: (state: TsState) => boolean, signal?: AbortSignal, timeoutMs = 120_000): Promise<TsState> {
		if (predicate(this.#state)) return Promise.resolve(this.#state);
		if (this.#closed) return Promise.reject(new Error("Tailscale node is closed"));
		if (signal?.aborted) return Promise.reject(new Error("cancelled"));
		return new Promise<TsState>((resolve, reject) => {
			const timer = setTimeout(() => {
				waiter.cleanup();
				reject(new Error("timed out waiting for Tailscale"));
			}, timeoutMs);
			const onAbort = () => {
				waiter.cleanup();
				reject(new Error("cancelled"));
			};
			const waiter: Waiter = {
				predicate,
				resolve,
				reject,
				cleanup: () => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					this.#waiters.delete(waiter);
				},
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.#waiters.add(waiter);
		});
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		clearTimeout(this.#timer);
		for (const waiter of [...this.#waiters]) {
			waiter.cleanup();
			waiter.reject(new Error("Tailscale node closed"));
		}
		for (const [id, pending] of this.#pendingForwards) {
			clearTimeout(pending.timer);
			pending.reject(new Error("Tailscale node closed"));
			this.#pendingForwards.delete(id);
		}
		if (this.#logoutWaiter !== undefined) {
			clearTimeout(this.#logoutWaiter.timer);
			this.#logoutWaiter.reject(new Error("Tailscale node closed"));
			this.#logoutWaiter = undefined;
		}
		const child = this.#child;
		if (child === undefined) return;
		const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		this.#send({ cmd: "shutdown" });
		try {
			child.stdin.end();
		} catch {
			// Already closed.
		}
		const soft = setTimeout(() => {
			try {
				child.kill("SIGTERM");
			} catch {
				// Gone.
			}
		}, 1000);
		const hard = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// Gone.
			}
		}, 3000);
		await ended;
		clearTimeout(soft);
		clearTimeout(hard);
	}

	#start(): void {
		const { binary, stateDir, hostname, controlUrl, authKey, ephemeral } = this.#options;
		const args = [
			"--dir",
			stateDir,
			"--hostname",
			hostname,
			...(controlUrl ? ["--control-url", controlUrl] : []),
			...(ephemeral ? ["--ephemeral"] : []),
		];
		const env = authKey ? { ...process.env, ALWAYS_ON_TS_AUTHKEY: authKey } : process.env;
		const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"], env });
		const startedAt = Date.now();
		this.#child = child;
		child.stdin.on("error", () => {});

		let outBuf = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			outBuf += chunk;
			for (;;) {
				const nl = outBuf.indexOf("\n");
				if (nl < 0) break;
				const line = outBuf.slice(0, nl).trim();
				outBuf = outBuf.slice(nl + 1);
				if (line !== "") this.#onEvent(line);
			}
		});

		let errBuf = "";
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			errBuf += chunk;
			const lines = errBuf.split("\n");
			errBuf = lines.pop() ?? "";
			for (const line of lines) {
				if (line.trim() !== "") this.#options.log(line);
			}
		});

		child.once("error", (error) => {
			this.#options.log(`did not start: ${error.message}`);
			this.#options.onError?.(error.message);
			this.#again(child, startedAt);
		});
		child.once("exit", (code, signal) => {
			if (!this.#closed) {
				this.#options.log(`exited (${code ?? signal ?? "unknown"})`);
			}
			this.#again(child, startedAt);
		});

		// Replay desired serve & forwards after startup/restart.
		if (this.#serveSpec !== undefined) {
			const spec = this.#serveSpec;
			this.#send({
				cmd: "serve",
				page: spec.page,
				gate: spec.gate,
				agent: spec.agent,
				https: spec.https,
				allowedPeers: [...spec.allowedPeers],
			});
		}
		for (const [id, fwd] of this.#forwards) {
			this.#send({ cmd: "forward", id, target: fwd.target, ports: fwd.ports });
		}
	}

	#again(child: ChildProcessByStdio<Writable, Readable, Readable>, startedAt: number): void {
		if (this.#child !== child) return;
		this.#child = undefined;
		if (this.#closed) return;
		this.#pause = Date.now() - startedAt > 60_000 ? 1000 : Math.min(this.#pause * 2, 30_000);
		this.#timer = setTimeout(() => this.#start(), this.#pause);
	}

	#send(payload: Record<string, unknown>): void {
		const child = this.#child;
		if (child === undefined || child.stdin.destroyed) return;
		try {
			child.stdin.write(`${JSON.stringify(payload)}\n`);
		} catch {
			// Pipe closing; restart loop handles recovery.
		}
	}

	#onEvent(line: string): void {
		let parsed: Record<string, unknown>;
		try {
			parsed = fields(JSON.parse(line));
		} catch {
			return;
		}
		const event = parsed.event;
		if (event === "state") {
			const next: TsState = {
				state: typeof parsed.state === "string" ? parsed.state : "Starting",
				authUrl: typeof parsed.authUrl === "string" && parsed.authUrl !== "" ? parsed.authUrl : null,
				dnsName: typeof parsed.dnsName === "string" && parsed.dnsName !== "" ? parsed.dnsName : null,
				ipv4: typeof parsed.ipv4 === "string" && parsed.ipv4 !== "" ? parsed.ipv4 : null,
				ipv6: typeof parsed.ipv6 === "string" && parsed.ipv6 !== "" ? parsed.ipv6 : null,
				certDomains: Array.isArray(parsed.certDomains)
					? parsed.certDomains.filter((d): d is string => typeof d === "string")
					: [],
				tailnet: typeof parsed.tailnet === "string" && parsed.tailnet !== "" ? parsed.tailnet : null,
				nodeKey: typeof parsed.nodeKey === "string" && parsed.nodeKey !== "" ? parsed.nodeKey : null,
				magicDns: parsed.magicDns === true,
			};
			this.#state = next;
			this.#options.onState?.(next);
			for (const waiter of [...this.#waiters]) {
				if (waiter.predicate(next)) {
					waiter.cleanup();
					waiter.resolve(next);
				}
			}
			return;
		}
		if (event === "serve") {
			const next: TsServeStatus = {
				httpsUrl: typeof parsed.httpsUrl === "string" && parsed.httpsUrl !== "" ? parsed.httpsUrl : null,
				httpsNote: typeof parsed.httpsNote === "string" && parsed.httpsNote !== "" ? parsed.httpsNote : null,
				ports: Array.isArray(parsed.ports) ? parsed.ports.filter((p): p is number => typeof p === "number") : [],
				error: typeof parsed.error === "string" && parsed.error !== "" ? parsed.error : null,
			};
			this.#serveStatus = next;
			this.#options.onServe?.(next);
			return;
		}
		if (event === "forward") {
			const id = typeof parsed.id === "string" ? parsed.id : "";
			const pending = this.#pendingForwards.get(id);
			if (pending === undefined) return;
			clearTimeout(pending.timer);
			this.#pendingForwards.delete(id);
			if (parsed.ok === true) pending.resolve();
			else pending.reject(new Error(typeof parsed.error === "string" ? parsed.error : "forward failed"));
			return;
		}
		if (event === "logout") {
			const waiter = this.#logoutWaiter;
			if (waiter === undefined) return;
			clearTimeout(waiter.timer);
			this.#logoutWaiter = undefined;
			if (parsed.ok === true) waiter.resolve();
			else waiter.reject(new Error(typeof parsed.error === "string" ? parsed.error : "logout failed"));
			return;
		}
		if (event === "error") {
			const msg = typeof parsed.message === "string" ? parsed.message : "Tailscale error";
			this.#options.log(msg);
			this.#options.onError?.(msg);
		}
	}
}
