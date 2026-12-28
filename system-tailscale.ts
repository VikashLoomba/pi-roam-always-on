// Detects and watches a locally running system Tailscale client (Tailscale.app on macOS or tailscaled on Linux)
// so this computer can connect to remote Tailscale Pis directly over the system tailnet without spinning up a
// second embedded Tailscale node on the client.
//
// Prefers Tailscale's direct LocalAPI (5ms HTTP + event-driven `/localapi/v0/watch-ipn-bus` push stream, zero
// subprocesses and zero polling loop), with a one-shot CLI fallback (setting TERM/SHLVL so macOS Tailscale.app
// never tries to launch a duplicate GUI instance when spawned from a Dock/Finder app like Pi.app).

import { execFile } from "node:child_process";
import { type FSWatcher, watch } from "node:fs";
import { access, constants, readFile, readlink } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { fields } from "./lines.ts";

const run = promisify(execFile);

const CANDIDATES = [
	"/usr/local/bin/tailscale",
	"/opt/homebrew/bin/tailscale",
	"/usr/bin/tailscale",
	"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

const MAC_TAILSCALE_DIR = "/Library/Tailscale";
const LINUX_TAILSCALE_SOCKETS = ["/var/run/tailscale/tailscaled.sock", "/run/tailscale/tailscaled.sock"];

const NODE_KEY = /^nodekey:[0-9a-f]{64}$/;
const LOCALAPI_TIMEOUT_MS = 3_000;
const CLI_TIMEOUT_MS = 4_000;
/** Tailscale `ipn.State` enum values from `watch-ipn-bus`. */
const IPN_STATE_STARTING = 5;
const IPN_STATE_RUNNING = 6;

export type SystemTailscaleInfo = {
	readonly nodeKey: string;
	readonly hostname: string;
	readonly dnsName: string | null;
	readonly ipv4: string | null;
	readonly tailnet: string | null;
};

export type LocalApiEndpoint =
	| { readonly kind: "tcp"; readonly host: string; readonly port: number; readonly token: string }
	| { readonly kind: "unix"; readonly socketPath: string };

/** Discovers the local Tailscale daemon's direct LocalAPI endpoint (macOS `/Library/Tailscale/ipnport` or Linux Unix socket). */
export async function discoverLocalApi(): Promise<LocalApiEndpoint | null> {
	// macOS standalone Tailscale.app exposes its loopback LocalAPI port via `/Library/Tailscale/ipnport`
	// and a read-only auth token in `/Library/Tailscale/sameuserproof-ro-<port>`.
	try {
		const target = (await readlink(join(MAC_TAILSCALE_DIR, "ipnport"))).trim();
		const port = Number(target);
		if (Number.isInteger(port) && port > 0 && port <= 65535) {
			const token = await readFirstFile([
				join(MAC_TAILSCALE_DIR, `sameuserproof-ro-${port}`),
				join(MAC_TAILSCALE_DIR, `sameuserproof-${port}`),
			]);
			if (token !== null && token !== "") {
				return { kind: "tcp", host: "127.0.0.1", port, token };
			}
		}
	} catch {
		// Not present (Linux, Windows, or macOS App Store sandboxed Tailscale).
	}

	// Linux tailscaled Unix socket.
	for (const socketPath of LINUX_TAILSCALE_SOCKETS) {
		const ok = await access(socketPath, constants.R_OK).then(
			() => true,
			() => false,
		);
		if (ok) return { kind: "unix", socketPath };
	}

	return null;
}

async function readFirstFile(paths: readonly string[]): Promise<string | null> {
	for (const path of paths) {
		try {
			return (await readFile(path, "utf8")).trim();
		} catch {
			// Try next candidate.
		}
	}
	return null;
}

function localApiRequestOptions(endpoint: LocalApiEndpoint, path: string): RequestOptions {
	if (endpoint.kind === "tcp") {
		return {
			host: endpoint.host,
			port: endpoint.port,
			path,
			method: "GET",
			headers: {
				"Sec-Tailscale": "localapi",
				Authorization: `Basic ${Buffer.from(`:${endpoint.token}`).toString("base64")}`,
			},
		};
	}
	return {
		socketPath: endpoint.socketPath,
		path,
		method: "GET",
		headers: {
			Host: "local-tailscaled.sock",
			"Sec-Tailscale": "localapi",
		},
	};
}

/**
 * Fetches `/localapi/v0/status?peers=false` directly over LocalAPI.
 * Returns `{ ok: true, info }` when LocalAPI responded with valid status JSON (so `info: null` is authoritative:
 * e.g. Tailscale is installed but stopped or signed out), or `{ ok: false }` if the endpoint could not be reached.
 */
export function fetchLocalApiStatus(
	endpoint: LocalApiEndpoint,
	signal?: AbortSignal,
	timeoutMs = LOCALAPI_TIMEOUT_MS,
): Promise<{ readonly ok: true; readonly info: SystemTailscaleInfo | null } | { readonly ok: false }> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve({ ok: false });
		let settled = false;
		const finish = (
			result: { readonly ok: true; readonly info: SystemTailscaleInfo | null } | { readonly ok: false },
		) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};
		const req = httpRequest(localApiRequestOptions(endpoint, "/localapi/v0/status?peers=false"), (res) => {
			if (res.statusCode !== 200) {
				res.resume();
				return finish({ ok: false });
			}
			let body = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => {
				if (body.length < 1024 * 1024) body += chunk;
			});
			res.on("end", () => finish({ ok: true, info: parseSystemTailscaleStatus(body) }));
			res.on("error", () => finish({ ok: false }));
		});
		const onAbort = () => {
			req.destroy();
			finish({ ok: false });
		};
		const timer = setTimeout(onAbort, timeoutMs);
		timer.unref();
		signal?.addEventListener("abort", onAbort, { once: true });
		req.on("error", () => finish({ ok: false }));
		req.end();
	});
}

/** Finds an executable `tailscale` CLI on PATH or standard install locations (including macOS Tailscale.app). */
export async function findSystemTailscaleCli(): Promise<string | undefined> {
	const fromPath = (process.env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((folder) => join(folder, "tailscale"));
	for (const candidate of [...fromPath, ...CANDIDATES]) {
		const ok = await access(candidate, constants.X_OK).then(
			() => true,
			() => false,
		);
		if (ok) return candidate;
	}
	return undefined;
}

/** Environment for invoking the `tailscale` CLI so macOS `Tailscale.app` always enters CLI mode instead of GUI mode. */
export function cliEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return {
		...base,
		TERM: base.TERM && base.TERM !== "" ? base.TERM : "dumb",
		SHLVL: base.SHLVL && base.SHLVL !== "" ? base.SHLVL : "1",
	};
}

/** Parses `tailscale status --json [--peers=false]` / LocalAPI status JSON; returns `null` unless `Running`. */
export function parseSystemTailscaleStatus(raw: string): SystemTailscaleInfo | null {
	let parsed: Record<string, unknown>;
	try {
		parsed = fields(JSON.parse(raw));
	} catch {
		return null;
	}
	if (parsed.BackendState !== "Running") return null;
	const self = fields(parsed.Self);
	const nodeKey = typeof self.PublicKey === "string" ? self.PublicKey : "";
	if (!NODE_KEY.test(nodeKey)) return null;
	const tailnetObj = fields(parsed.CurrentTailnet);
	const tailnet = typeof tailnetObj.Name === "string" && tailnetObj.Name !== "" ? tailnetObj.Name : null;
	const magicDns = tailnetObj.MagicDNSEnabled === true;
	const rawDns = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : "";
	const dnsName = magicDns && rawDns !== "" ? rawDns : null;
	const hostname =
		typeof self.HostName === "string" && self.HostName !== "" ? self.HostName : (dnsName ?? "tailscale");
	const ips = Array.isArray(self.TailscaleIPs)
		? self.TailscaleIPs.filter((each): each is string => typeof each === "string")
		: [];
	const ipv4 = ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) ?? null;
	return { nodeKey, hostname, dnsName, ipv4, tailnet };
}

/** Queries the local Tailscale client; returns `null` if Tailscale is not installed, stopped, or signed out. */
export async function detectSystemTailscale(cliOverride?: string): Promise<SystemTailscaleInfo | null> {
	// 1. Direct LocalAPI (5ms, zero subprocesses) unless a specific CLI override was requested.
	if (cliOverride === undefined) {
		const endpoint = await discoverLocalApi();
		if (endpoint !== null) {
			const res = await fetchLocalApiStatus(endpoint);
			if (res.ok) return res.info;
		}
	}

	// 2. One-shot CLI fallback (e.g. macOS App Store Tailscale or custom install), with TERM/SHLVL set so
	// `/Applications/Tailscale.app/Contents/MacOS/Tailscale` never tries to spawn a duplicate GUI instance.
	const cli = cliOverride ?? (await findSystemTailscaleCli());
	if (cli === undefined) return null;
	try {
		const { stdout } = await run(cli, ["status", "--json", "--peers=false"], {
			timeout: CLI_TIMEOUT_MS,
			maxBuffer: 1024 * 1024,
			env: cliEnv(),
		});
		return parseSystemTailscaleStatus(stdout);
	} catch {
		return null;
	}
}

export type WatchSystemTailscaleOptions = {
	readonly discover?: () => Promise<LocalApiEndpoint | null>;
	readonly watchDirs?: readonly string[];
};

/**
 * Watches the local Tailscale daemon for live state changes via LocalAPI's `/localapi/v0/watch-ipn-bus` push stream
 * (zero polling loop, zero subprocess spawning). Calls `onChange` whenever the running identity changes or stops.
 * Runs until `signal` aborts.
 */
export function watchSystemTailscale(
	onChange: (info: SystemTailscaleInfo | null) => void,
	signal: AbortSignal,
	options: WatchSystemTailscaleOptions = {},
): Promise<void> {
	const discover = options.discover ?? discoverLocalApi;
	const watchDirs = options.watchDirs ?? [MAC_TAILSCALE_DIR, "/var/run/tailscale", "/run/tailscale"];
	return runWatchLoop(discover, watchDirs, onChange, signal);
}

async function runWatchLoop(
	discover: () => Promise<LocalApiEndpoint | null>,
	watchDirs: readonly string[],
	onChange: (info: SystemTailscaleInfo | null) => void,
	signal: AbortSignal,
): Promise<void> {
	let backoffMs = 1_000;
	let hadRunning = false;

	const emit = (info: SystemTailscaleInfo | null) => {
		hadRunning = info !== null;
		onChange(info);
	};

	while (!signal.aborted) {
		const endpoint = await discover().catch(() => null);
		if (signal.aborted) break;

		if (endpoint === null) {
			if (hadRunning) emit(null);
			// No LocalAPI endpoint present: wait passively for directory changes (e.g. Tailscale starting later)
			// instead of running any polling loop.
			const woke = await waitForDirChange(watchDirs, signal);
			if (!woke || signal.aborted) break;
			await delay(300, signal).catch(() => {});
			backoffMs = 1_000;
			continue;
		}

		const startedAt = Date.now();
		const connected = await streamIpnBus(endpoint, emit, signal);
		if (signal.aborted) break;

		if (connected && Date.now() - startedAt > 5_000) backoffMs = 1_000;

		// Brief pause before re-probing so a Tailscale.app restart or Mac sleep/wake never flickers `unavailable`.
		await delay(backoffMs, signal).catch(() => {});
		if (signal.aborted) break;

		const recheckEndpoint = await discover().catch(() => null);
		const probe =
			recheckEndpoint === null ? { ok: false as const } : await fetchLocalApiStatus(recheckEndpoint, signal);
		if (signal.aborted) break;
		if (probe.ok) {
			emit(probe.info);
		} else if (hadRunning) {
			emit(null);
		}
		backoffMs = Math.min(backoffMs * 2, 15_000);
	}
}

function streamIpnBus(
	endpoint: LocalApiEndpoint,
	emit: (info: SystemTailscaleInfo | null) => void,
	signal: AbortSignal,
): Promise<boolean> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve(false);
		let settled = false;
		let connected = false;
		let lastState: number | undefined;
		let startingTimer: NodeJS.Timeout | undefined;
		let response: IncomingMessage | undefined;

		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(startingTimer);
			signal.removeEventListener("abort", onAbort);
			response?.destroy();
			resolve(connected);
		};

		const refresh = () => {
			void fetchLocalApiStatus(endpoint, signal).then((res) => {
				if (!signal.aborted && res.ok) emit(res.info);
			});
		};

		const req = httpRequest(localApiRequestOptions(endpoint, "/localapi/v0/watch-ipn-bus?mask=2"), (res) => {
			response = res;
			if (res.statusCode !== 200) {
				res.resume();
				return finish();
			}
			connected = true;
			let buffer = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => {
				buffer += chunk;
				for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
					const line = buffer.slice(0, nl).trim();
					buffer = buffer.slice(nl + 1);
					if (line === "") continue;
					let notify: Record<string, unknown>;
					try {
						notify = fields(JSON.parse(line));
					} catch {
						continue;
					}
					const state = typeof notify.State === "number" ? notify.State : undefined;
					const loginFinished = notify.LoginFinished !== undefined && notify.LoginFinished !== null;
					if (state === IPN_STATE_STARTING) {
						// Transient during wake-from-sleep or reconnect; wait briefly before marking unavailable.
						clearTimeout(startingTimer);
						startingTimer = setTimeout(() => {
							if (!signal.aborted && lastState === IPN_STATE_STARTING) refresh();
						}, 2_500);
						startingTimer.unref();
						lastState = state;
						continue;
					}
					if (state !== undefined) {
						clearTimeout(startingTimer);
						const changed = state !== lastState;
						lastState = state;
						if (changed || state === IPN_STATE_RUNNING) refresh();
					} else if (loginFinished) {
						refresh();
					}
				}
			});
			res.on("end", finish);
			res.on("close", finish);
			res.on("error", finish);
		});

		const onAbort = () => {
			req.destroy();
			finish();
		};
		signal.addEventListener("abort", onAbort, { once: true });
		req.on("error", finish);
		req.end();
	});
}

/** Waits passively via `fs.watch` until any existing directory in `dirs` changes, or `signal` aborts. */
function waitForDirChange(dirs: readonly string[], signal: AbortSignal): Promise<boolean> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve(false);
		const watchers: FSWatcher[] = [];
		let done = false;
		const finish = (woke: boolean) => {
			if (done) return;
			done = true;
			signal.removeEventListener("abort", onAbort);
			for (const w of watchers) {
				try {
					w.close();
				} catch {
					// ignore
				}
			}
			resolve(woke);
		};
		const onAbort = () => finish(false);
		signal.addEventListener("abort", onAbort, { once: true });
		for (const dir of dirs) {
			try {
				const watcher = watch(dir, () => finish(true));
				watcher.on("error", () => {});
				watchers.push(watcher);
			} catch {
				// Directory doesn't exist on this OS / installation.
			}
		}
		if (watchers.length === 0) {
			// Nothing to watch on this machine (e.g. Tailscale not installed); remain idle until aborted.
		}
	});
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(new Error("aborted"));
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref();
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
