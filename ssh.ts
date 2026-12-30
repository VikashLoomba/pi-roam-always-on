// Setting another computer up over SSH, through pi-env's own connection (`sshConnection`) as the SSH plugin reaches its
// hosts (`connector.ts`, `tester.ts`): by this computer's own SSH setup (its keys, agent and config, the plugin's `system`
// sign-in), never asking for a password. Which keys are trusted is Pi's own list, never this user's `known_hosts`: a
// computer's key is shown at first contact, and nothing runs there before the owner trusts it.
//
// On the computer it looks for Pis and takes only the steps that are missing: Pi Roam installed, a Pi started, the plugin
// installed or updated, this computer let in with the plugin's commands (`commands.ts`), and, for a Pi it started, the
// start at boot.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { type MessageData, PluginError, type Problem } from "@earendil-works/pi-roam/v1";
import {
	acceptHostKey,
	type Connection,
	forgetHostKey,
	openProcess,
	piEnvDaemons,
	type SshTarget,
	scanHostKey,
	sshConnection,
} from "@earendil-works/pi-roam/v1/server";
import type { RelayKind, RemotePi } from "./contract.ts";
import { fingerprintOf } from "./fingerprint.ts";
import { fields } from "./lines.ts";
import { messages } from "./messages.ts";
import { type Pairing, pairingOf } from "./pairing.ts";
import { alwaysOnError, isAlwaysOnError, problemOf } from "./problems.ts";

const DEFAULT_SOURCE = "git:github.com/VikashLoomba/pi-roam-always-on";
const INSTALLER_URL = "https://pi.dev/roam/install.sh";
const PLUGIN_NAME = "vikash.always-on";

/** A computer to set up, as the owner names it. */
export type Target = { readonly host: string; readonly user: string | undefined; readonly port: number | undefined };

export type RemoteInspection = {
	readonly installed: boolean;
	readonly pis: RemotePi[];
};

export type ProvisionOptions = {
	readonly pi: string | undefined;
	readonly relay: RelayKind;
	readonly clientKey: string;
	readonly clientName: string;
	readonly tsHostname?: string;
	readonly source?: string;
	readonly onLine: (line: string) => void;
	readonly onAuthUrl: (url: string) => void;
	readonly signal: AbortSignal;
};

/** `text` as `[user@]host[:port]`: never an option of ssh, nor anything a shell reads. */
export function targetOf(text: string): Target {
	const found = /^(?:([A-Za-z0-9_][\w.-]*)@)?([A-Za-z0-9][\w.-]*)(?::(\d{1,5}))?$/.exec(text.trim());
	const port = found?.[3] === undefined ? undefined : Number(found[3]);
	if (found?.[2] === undefined || (port !== undefined && (port < 1 || port > 65535)))
		throw alwaysOnError(messages.message("badTarget"), "");
	return { host: found[2], user: found[1], port };
}

/** `target` as pi-env reaches it by this computer's own SSH setup, its keys trusted in `knownHostsFile`. */
export function addressOf({ host, user, port }: Target, knownHostsFile: string): SshTarget {
	return {
		host,
		...(user === undefined ? {} : { user }),
		...(port === undefined ? {} : { port }),
		knownHostsFile,
		hostKeyAlias: `always-on-${host}${port === undefined ? "" : `-${port}`}`,
	};
}

/** Where ssh goes for an address by this user's configuration. */
type Route = {
	readonly hostname: string;
	readonly port: number;
	/** Whether the configuration goes through a jump host or a proxy command. */
	readonly proxy: boolean;
};

/** `address`'s route by this user's configuration, as the SSH plugin reads it (`route.ts`). */
async function routeOf(address: SshTarget): Promise<Route> {
	const args = [
		"-G",
		...(address.user === undefined ? [] : ["-l", address.user]),
		...(address.port === undefined ? [] : ["-p", String(address.port)]),
		"--",
		address.host,
	];
	const printed = await new Promise<string>((resolve, reject) => {
		execFile("ssh", args, (error, stdout, stderr) =>
			error === null ? resolve(stdout) : reject(new Error(`ssh: no route to ${address.host}: ${stderr.trim()}`)),
		);
	});
	const option = (name: string) => {
		const line = printed.split("\n").find((one) => one.startsWith(`${name} `));
		return line?.slice(name.length + 1).trim();
	};
	const through = (value: string | undefined) => value !== undefined && value !== "" && value !== "none";
	return {
		hostname: option("hostname") ?? address.host,
		port: Number(option("port") ?? address.port ?? 22),
		proxy: through(option("proxyjump")) || through(option("proxycommand")),
	};
}

/** How long reaching a computer may take. */
const REACH_MS = 10_000;

/**
 * Reaches the computer at `address`, its name and then its port, as the SSH plugin's test does first (`tester.ts`): what
 * is wrong with either is said before its keys are asked for. One behind a proxy is left to the connection.
 */
async function reach(address: SshTarget): Promise<void> {
	const route = await routeOf(address);
	if (route.proxy) return;
	let ip: string;
	try {
		ip = (await lookup(route.hostname)).address;
	} catch (error) {
		throw alwaysOnError(messages.message("noSuchHost"), String(error));
	}
	await new Promise<void>((resolve, reject) => {
		const socket = new Socket();
		socket.setTimeout(REACH_MS);
		socket.once("connect", () => {
			socket.destroy();
			resolve();
		});
		socket.once("timeout", () => {
			socket.destroy();
			reject(alwaysOnError(messages.message("sshTimedOut"), `no answer from ${ip} port ${route.port}`));
		});
		socket.once("error", (error: NodeJS.ErrnoException) =>
			reject(
				alwaysOnError(
					error.code === "ECONNREFUSED"
						? messages.message("sshRefused")
						: error.code === "ETIMEDOUT"
							? messages.message("sshTimedOut")
							: messages.message("sshUnreachable"),
					error.message,
				),
			),
		);
		socket.connect(route.port, ip);
	});
}

/** The keys a computer presents: their `known_hosts` lines and fingerprints, and how they stand. */
export type HostKeys = {
	/** `trusted` in Pi's own list, or `changed` from it; without one there, `known` to this user's `known_hosts` or `new`. */
	readonly match: "trusted" | "changed" | "known" | "new";
	readonly lines: readonly string[];
	readonly fingerprints: readonly string[];
	/** The fingerprints of the keys Pi trusts for it. */
	readonly trusted: readonly string[];
};

/** The keys the computer at `address` presents now, against the trusted ones. */
export async function hostKeysOf(address: SshTarget): Promise<HostKeys> {
	await reach(address);
	const { lines } = await scanHostKey(address);
	const presented = lines.map((line) => line.trim().split(/\s+/).slice(1, 3).join(" "));
	const trusted = (await readFile(address.knownHostsFile, "utf8").catch(() => ""))
		.split("\n")
		.filter((line) => line.startsWith(`${address.hostKeyAlias} `))
		.map((line) => line.trim().split(/\s+/).slice(1, 3).join(" "));
	const found = (match: HostKeys["match"]): HostKeys => ({
		match,
		lines,
		fingerprints: presented.map(shownKey),
		trusted: trusted.map(shownKey),
	});
	if (presented.some((key) => trusted.includes(key))) return found("trusted");
	if (trusted.length > 0) return found("changed");
	const known = await knownToUser(address);
	return found(presented.some((key) => known.includes(key)) ? "known" : "new");
}

/** `key` (`<type> <key>`) as the owner compares it: its type and fingerprint. */
function shownKey(key: string): string {
	const { type, fingerprint } = fingerprintOf(key);
	return `${type} ${fingerprint}`;
}

/** Trusts `keys` for the computer at `address`, in place of the ones it had. */
export async function trust(address: SshTarget, keys: HostKeys): Promise<void> {
	if (keys.match === "changed") await forgetHostKey(address);
	await acceptHostKey(address, keys.lines);
}

/** The keys this user's `~/.ssh/known_hosts` holds for `address` (`ssh-keygen -F`), as `<type> <key>`. */
async function knownToUser(address: SshTarget): Promise<readonly string[]> {
	const name = address.port === undefined || address.port === 22 ? address.host : `[${address.host}]:${address.port}`;
	const printed = await new Promise<string>((resolve) =>
		execFile("ssh-keygen", ["-F", name, "-f", join(homedir(), ".ssh", "known_hosts")], (error, stdout) =>
			resolve(error === null ? stdout : ""),
		),
	);
	return printed
		.split("\n")
		.filter((line) => line !== "" && !line.startsWith("#"))
		.map((line) => line.trim().split(/\s+/).slice(1, 3).join(" "));
}

/** Does `work` over a connection to the computer at `address`, ended after it. */
export async function overSsh<T>(address: SshTarget, work: (connection: Connection) => Promise<T>): Promise<T> {
	const { connection } = sshConnection({
		...address,
		binary: (remote) => {
			const daemon = piEnvDaemons().for(remote);
			if (daemon === undefined) throw new Error(`ssh: no pi-env daemon for ${remote.platform}-${remote.arch} here`);
			return daemon;
		},
	});
	try {
		return await work(connection);
	} finally {
		// Awaited: a detection or deployment under way stops, and its ssh and the daemon's are gone before this ends.
		await connection.close();
	}
}

/** The problem `error` is, a failure of an `ssh` connection as the SSH plugin says it (`problems.ts`). */
export function sshProblemOf(error: unknown): Problem {
	if (isAlwaysOnError(error) || error instanceof PluginError) return problemOf(error, messages.message("setupFailed"));
	const text = error instanceof Error ? error.message : String(error);
	return { message: messageOf(text), details: text.trim() };
}

/** The plain words for a failure whose own words are `text`. */
function messageOf(text: string): MessageData {
	const denied = /Permission denied \(([^)]*)\)/.exec(text);
	if (denied !== null) return messages.message("sshSignInRefused", denied[1]!.split(",").join(", "));
	if (/Could not resolve hostname|nodename nor servname|Name or service not known/i.test(text))
		return messages.message("noSuchHost");
	if (/Connection refused/i.test(text)) return messages.message("sshRefused");
	if (/timed out/i.test(text)) return messages.message("sshTimedOut");
	const daemon = /no pi-env daemon for (\S+)/.exec(text);
	if (daemon !== null) return messages.message("noDaemon", daemon[1]!);
	return messages.message("sshFailed");
}

/**
 * Small POSIX preamble that ensures `pi-roam` is on `PATH` even over non-interactive SSH (where nvm/fnm/asdf startup
 * scripts don't run): checks `~/.local/bin`, beside any running `supervisor.js`, then the user's login shell.
 */
const ROAM_PATH_PREAMBLE = [
	'PATH="$HOME/.local/bin:$PATH"; export PATH',
	"if ! command -v pi-roam >/dev/null 2>&1; then",
	"  _b=$(ps -u \"$(id -u)\" -o args= 2>/dev/null | sed -n 's#^\\(/[^ ]*\\)/node /[^ ]*/pi-roam/dist/supervisor\\.js .*#\\1#p' | head -n 1)",
	'  if [ -z "$_b" ] || [ ! -x "$_b/pi-roam" ]; then',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion.
	"    _b=$(\"${SHELL:-/bin/sh}\" -lic 'command -v pi-roam' </dev/null 2>/dev/null | sed -n 's#^\\(/.*\\)/pi-roam$#\\1#p' | tail -n 1)",
	"  fi",
	'  if [ -n "$_b" ] && [ -x "$_b/pi-roam" ]; then PATH="$_b:$PATH"; export PATH; fi',
	"fi",
].join("\n");

/**
 * Puts Node, which every Pi Roam comes with, in `$node`: beside `pi-roam`, or in the build its installer's link names.
 */
const FIND_NODE = [
	"node=$(command -v node || true)",
	'[ -n "$node" ] || node="$(dirname "$(dirname "$(readlink -f "$(command -v pi-roam)")")")/node/bin/node"',
].join("\n");

/**
 * Runs the plugin's command named first, with the JSON after it, over `server.sock` in the working folder (a Pi's data
 * directory; its whole path may be too long for a socket), as `pi-roam` runs its own. `setup.sh` has the same.
 */
const ASK = [
	"const ask = (name, args) => new Promise((resolve, reject) => {",
	'	const socket = require("node:net").connect("server.sock");',
	'	let text = "";',
	'	socket.setTimeout(30000, () => socket.destroy(new Error("the Pi there did not answer")));',
	'	socket.on("connect", () => socket.write(JSON.stringify({ kind: "command", name, args }) + "\\n"));',
	'	socket.on("data", (data) => { text += data; });',
	'	socket.on("error", reject);',
	'	socket.on("close", () => {',
	"		let said = {};",
	"		try { said = JSON.parse(text); } catch {}",
	'		if (said.kind === "answer") resolve(said.value);',
	'		else if (said.kind === "unknown") reject(new Error("the always-on plugin there is too old: update it"));',
	'		else reject(new Error(said.error || "the Pi there did not answer"));',
	"	});",
	"});",
].join("\n");

/** Prints the answer of `always-on-status`. */
const STATUS_PROGRAM = `${ASK}\nask("always-on-status", {}).then((said) => console.log(JSON.stringify(said)), () => {});`;

/** Pairs as its argument says and follows the pairing by its id, as `pi-roam login` does its sign-in; prints its code. */
const PAIR_PROGRAM = [
	ASK,
	"(async () => {",
	"	const start = JSON.parse(process.argv[1]);",
	"	const until = Date.now() + Number(process.argv[2]) * 1000;",
	'	let said = await ask("always-on-pair", start);',
	"	for (let shown; ; ) {",
	"		const { attempt } = said;",
	'		if (attempt?.id !== start.attempt) throw new Error("another pairing took this one\'s place, or the Pi there restarted");',
	"		if (attempt.authUrl && attempt.authUrl !== shown) {",
	"			shown = attempt.authUrl;",
	'			console.error("AUTH " + shown);',
	"		}",
	'		if (attempt.outcome === "done") return console.log(attempt.code);',
	'		if (attempt.outcome === "failed") throw new Error("the remote plugin refused: " + attempt.reason);',
	'		if (Date.now() > until) throw new Error("the remote plugin didn\'t answer in time");',
	"		await new Promise((resolve) => setTimeout(resolve, 1000));",
	'		said = await ask("always-on-status", { attempt: start.attempt });',
	"	}",
	"})().catch((error) => { console.error(error.message); process.exit(1); });",
].join("\n");

type RunOptions = {
	readonly onLine?: (line: string) => void;
	readonly signal: AbortSignal;
	readonly timeoutMs: number;
};

/** Runs POSIX shell script `script` on the computer behind `connection`; its output. Its last words say why it failed. */
async function runThere(connection: Connection, script: string, options: RunOptions): Promise<string> {
	const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
	const { home } = await connection.info(signal);
	const [out, err] = [new TextDecoder(), new TextDecoder()];
	let output = "";
	let last = "";
	let rest = "";
	const said = (text: string) => {
		const shown = shownLine(text);
		if (shown === "") return;
		last = shown;
		options.onLine?.(shown);
	};
	const running = await openProcess(connection, {
		cwd: home,
		argv: ["sh", "-eu", "-c", script],
		onStdout: (bytes) => {
			if (output.length < 256 * 1024) output += out.decode(bytes, { stream: true });
		},
		onStderr: (bytes) => {
			const lines = (rest + err.decode(bytes, { stream: true })).split(/[\r\n]+/);
			rest = (lines.pop() ?? "").slice(-2000);
			for (const each of lines) said(each);
		},
	});
	running.closeStdin();
	const stop = () => running.close();
	signal.addEventListener("abort", stop, { once: true });
	try {
		signal.throwIfAborted();
		const code = await running.exited;
		said(rest);
		if (code === 0) return output;
		throw alwaysOnError(
			messages.message("setupFailed"),
			last === "" ? `it ended with ${code}` : last.replace(/^always-on: /, ""),
		);
	} catch (error) {
		options.signal.throwIfAborted();
		if (signal.aborted) throw alwaysOnError(messages.message("sshTimedOut"), last);
		throw error;
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

/** Looks at the computer behind `connection`: Pi Roam, its Pis, and each plugin's version and status. */
export async function inspectRemote(
	connection: Connection,
	signal: AbortSignal,
	timeoutMs = 60_000,
): Promise<RemoteInspection> {
	const script = [
		ROAM_PATH_PREAMBLE,
		"if ! command -v pi-roam >/dev/null 2>&1; then",
		"  echo 'ROAM missing'",
		"  exit 0",
		"fi",
		"echo 'ROAM installed'",
		FIND_NODE,
		"pi-roam list </dev/null 2>/dev/null | awk '$1 ~ /^[a-z0-9][a-z0-9-]*$/ && NF >= 3 { print $1, $2, ($3 ~ /^[0-9]+$/ ? $3 : \"-\") }' | while read -r n st p; do",
		'  printf \'PI %s %s %s\\n\' "$n" "$st" "$p"',
		'  if [ "$st" = running ]; then',
		`    pl=$(pi-roam plugin list --pi "$n" </dev/null 2>/dev/null | awk '$2 == "${PLUGIN_NAME}" && $3 == "on" { print; exit }')`,
		'    if [ -n "$pl" ]; then',
		"      ver=$(printf '%s\\n' \"$pl\" | grep -Eo '[0-9]+\\.[0-9]+\\.[0-9]+' | head -n 1 || true)",
		'      [ -n "$ver" ] || ver=unknown',
		'      printf \'PLUGIN %s %s\\n\' "$n" "$ver"',
		"      d=$(pi-roam paths --pi \"$n\" </dev/null 2>/dev/null | sed -n 's/^data  *//p')",
		`      raw=$(cd "$d" && "$node" -e ${quoted(STATUS_PROGRAM)} </dev/null 2>/dev/null || true)`,
		'      if [ -n "$raw" ]; then',
		'        printf \'STATUS %s %s\\n\' "$n" "$raw"',
		'      elif [ -n "$d" ] && [ -f "$d/always-on/tsnet/tailscaled.state" ]; then',
		"        printf 'TSSTATE %s 1\\n' \"$n\"",
		"      fi",
		"    fi",
		"  fi",
		"done",
	].join("\n");
	const stdout = await runThere(connection, script, { signal, timeoutMs });
	return parseRemoteInspection(stdout);
}

/** Parses `inspectRemote`'s structured stdout, each status as the JSON its command answered. */
export function parseRemoteInspection(stdout: string): RemoteInspection {
	const installed = /^ROAM installed$/m.test(stdout);
	const pluginByPi = new Map<string, string>();
	const statusByPi = new Map<string, Record<string, unknown>>();
	const tsStateByPi = new Set<string>();

	for (const line of stdout.split("\n")) {
		const pluginMatch = /^PLUGIN ([a-z0-9][a-z0-9-]*) (\S+)$/.exec(line);
		if (pluginMatch?.[1] !== undefined && pluginMatch[2] !== undefined) {
			pluginByPi.set(pluginMatch[1], pluginMatch[2]);
			continue;
		}
		const tsMatch = /^TSSTATE ([a-z0-9][a-z0-9-]*) 1$/.exec(line);
		if (tsMatch?.[1] !== undefined) {
			tsStateByPi.add(tsMatch[1]);
			continue;
		}
		const statusMatch = /^STATUS ([a-z0-9][a-z0-9-]*) (\{.*\})$/.exec(line);
		if (statusMatch?.[1] !== undefined && statusMatch[2] !== undefined) {
			try {
				statusByPi.set(statusMatch[1], fields(JSON.parse(statusMatch[2])));
			} catch {
				// No status: an answer cut short.
			}
		}
	}

	const pis: RemotePi[] = [];
	for (const match of stdout.matchAll(/^PI ([a-z0-9][a-z0-9-]*) (\S+) (\d+|-)$/gm)) {
		const [, name = "", state, port] = match;
		const pluginVersion = pluginByPi.get(name);
		const status = statusByPi.get(name);
		const rawRelay = status?.relay;
		const pluginRelay: RelayKind | undefined =
			rawRelay === "tailcat" || rawRelay === "tailscale" ? rawRelay : undefined;
		const tsState = typeof status?.tailscaleState === "string" ? status.tailscaleState : undefined;
		const tailscaleProvisioned =
			tsState === "Running" || tsState === "Starting" || tsStateByPi.has(name) ? true : undefined;
		const tailscaleHost =
			typeof status?.tailscaleHost === "string" && status.tailscaleHost !== "" ? status.tailscaleHost : undefined;
		pis.push({
			name,
			running: state === "running",
			port: port === "-" ? null : Number(port),
			...(pluginVersion === undefined ? {} : { pluginVersion }),
			...(pluginRelay === undefined ? {} : { pluginRelay }),
			...(tailscaleProvisioned === undefined ? {} : { tailscaleProvisioned }),
			...(tailscaleHost === undefined ? {} : { tailscaleHost }),
		});
	}
	return { installed, pis };
}

/** Whether an installed remote plugin at `version` has no command to let a computer in with: older than 0.8.0. */
export function needsPluginUpdate(version: string | undefined): boolean {
	if (version === undefined) return false;
	const match = /^(\d+)\.(\d+)\./.exec(version);
	return match === null || (Number(match[1]) === 0 && Number(match[2]) < 8);
}

/**
 * Sets the computer behind `connection` up and pairs with it, step by step, reusing a Pi that runs, a plugin that can
 * pair and a Tailscale node that is there, so no server reloads needlessly.
 */
export async function provisionRemote(connection: Connection, options: ProvisionOptions): Promise<Pairing> {
	const { relay, clientKey, clientName, tsHostname, onLine, onAuthUrl, signal } = options;
	const source = options.source ?? process.env.ALWAYS_ON_SOURCE ?? DEFAULT_SOURCE;
	if (!/^nodekey:[0-9a-f]{64}$/.test(clientKey)) throw new Error("invalid client key");
	if (options.pi !== undefined && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(options.pi)) throw new Error("not a Pi's name");
	const safeLabel = clientName.replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 60) || "Computer";

	// 1. Inspect current state so we only run missing steps.
	let inspection = await inspectRemote(connection, signal);

	if (!inspection.installed) {
		onLine(`installing Pi Roam from ${INSTALLER_URL}`);
		const installRoamScript = [
			ROAM_PATH_PREAMBLE,
			"command -v curl >/dev/null 2>&1 || { echo 'curl is needed to install Pi Roam' >&2; exit 1; }",
			"inst=$(mktemp)",
			`curl -fsSL ${quoted(INSTALLER_URL)} -o "$inst"`,
			'sh "$inst" --yes </dev/null >&2',
			'rm -f "$inst"',
			'PATH="$HOME/.local/bin:$PATH"; hash -r',
			"command -v pi-roam >/dev/null 2>&1 || { echo 'Pi Roam installed, but pi-roam is not on PATH' >&2; exit 1; }",
		].join("\n");
		await runThere(connection, installRoamScript, { onLine, signal, timeoutMs: 10 * 60_000 });
		inspection = await inspectRemote(connection, signal);
	}

	// 2. Choose the target Pi and start it only if not already running.
	let piName = options.pi;
	if (piName === undefined) {
		const running = inspection.pis.filter((p) => p.running);
		if (running.length === 0) piName = "default";
		else if (running.length === 1) piName = running[0]!.name;
		else throw alwaysOnError(messages.message("chooseOne", running.map((p) => p.name).join(", ")), "");
	}
	const existingPi = inspection.pis.find((p) => p.name === piName);
	let startedByUs = false;
	if (existingPi?.running) {
		onLine(`using the running Pi ${piName}`);
	} else {
		onLine(`starting the Pi ${piName}`);
		const startScript = [
			ROAM_PATH_PREAMBLE,
			`pi-roam start --pi ${quoted(piName)} </dev/null >/dev/null`,
			"tries=0",
			`while [ "$(pi-roam list </dev/null 2>/dev/null | awk -v pi=${quoted(piName)} '$1 == pi { print $2 }')" != running ]; do`,
			"  tries=$((tries + 1))",
			`  [ "$tries" -lt 60 ] || { echo ${quoted(`the Pi ${piName} didn't start in a minute`)} >&2; exit 1; }`,
			"  sleep 1",
			"done",
		].join("\n");
		await runThere(connection, startScript, { onLine, signal, timeoutMs: 90_000 });
		startedByUs = true;
	}

	// 3. Ensure `vikash.always-on` is installed and can let this computer in; avoid reloading one that can.
	const pluginVersion = existingPi?.pluginVersion;
	if (pluginVersion === undefined) {
		const installPluginScript = [
			ROAM_PATH_PREAMBLE,
			`if pi-roam plugin list --pi ${quoted(piName)} </dev/null 2>/dev/null | awk '$2 == "${PLUGIN_NAME}" && $3 == "on" { found=1 } END { exit !found }'; then`,
			"  exit 0",
			"fi",
			source.startsWith("git:")
				? "command -v git >/dev/null 2>&1 || { echo 'git is needed to install the plugin' >&2; exit 1; }"
				: ":",
			`pi-roam plugin install ${quoted(source)} --yes --pi ${quoted(piName)} </dev/null >&2`,
		].join("\n");
		onLine(`installing the plugin from ${source}`);
		await runThere(connection, installPluginScript, { onLine, signal, timeoutMs: 5 * 60_000 });
	} else if (needsPluginUpdate(pluginVersion)) {
		onLine(`updating the always-on plugin (${pluginVersion})`);
		const updateScript = [
			ROAM_PATH_PREAMBLE,
			`pi-roam plugin update ${quoted(source)} --pi ${quoted(piName)} </dev/null >&2`,
		].join("\n");
		await runThere(connection, updateScript, { onLine, signal, timeoutMs: 5 * 60_000 });
	} else {
		onLine(`using the running always-on plugin (${pluginVersion})`);
	}

	// 4. Let this computer in with the plugin's command there, streaming the sign-in address it may wait for.
	const start = JSON.stringify({
		attempt: randomUUID(),
		relay,
		key: clientKey,
		name: safeLabel,
		...(tsHostname ? { hostname: tsHostname } : {}),
	});
	const limitSec = relay === "tailscale" ? 300 : 180;
	onLine(
		relay === "tailscale"
			? existingPi?.tailscaleProvisioned
				? "connecting to the existing Tailscale node"
				: "waiting for the remote embedded Tailscale node"
			: "waiting for the remote plugin",
	);
	const pairScript = [
		ROAM_PATH_PREAMBLE,
		`data=$(pi-roam paths --pi ${quoted(piName)} </dev/null | sed -n 's/^data  *//p')`,
		'[ -n "$data" ] || { echo "the Pi\'s data folder isn\'t known" >&2; exit 1; }',
		FIND_NODE,
		`cd "$data" && "$node" -e ${quoted(PAIR_PROGRAM)} ${quoted(start)} ${limitSec}`,
	].join("\n");

	const code = (
		await runThere(connection, pairScript, {
			onLine: (line) => {
				const authMatch = /^AUTH (https:\/\/\S+)$/.exec(line);
				if (authMatch?.[1] !== undefined) onAuthUrl(authMatch[1]);
				else onLine(line);
			},
			signal,
			timeoutMs: (limitSec + 30) * 1000,
		})
	).trim();

	const pairing = pairingOf(code);

	// 5. Best-effort start-at-boot ONLY when setup started a new Pi (a Pi already running keeps its startup).
	if (startedByUs) {
		const bootScript = [
			ROAM_PATH_PREAMBLE,
			"if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then exit 0; fi",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion.
			'units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"',
			`unit="pi-roam-${piName}.service"`,
			'mkdir -p "$units"',
			'if [ ! -f "$units/$unit" ]; then',
			'  cat >"$units/$unit" <<EOF',
			"[Unit]",
			`Description=Pi Roam (${piName})`,
			"After=network-online.target",
			"",
			"[Service]",
			"Type=oneshot",
			"RemainAfterExit=yes",
			'Environment="PATH=$PATH"',
			`ExecStart="$(command -v pi-roam)" start --pi ${piName}`,
			`ExecStop="$(command -v pi-roam)" stop --pi ${piName}`,
			"StandardOutput=null",
			"",
			"[Install]",
			"WantedBy=default.target",
			"EOF",
			"fi",
			'systemctl --user daemon-reload && systemctl --user enable "$unit" >/dev/null 2>&1 && loginctl enable-linger >/dev/null 2>&1 || true',
		].join("\n");
		await runThere(connection, bootScript, { onLine, signal, timeoutMs: 20_000 }).catch(() => {});
	}

	return pairing;
}

/** A line as the page may show it: no colours, no secret (an owner link, a pairing code). */
export function shownLine(text: string): string {
	return (
		text
			// biome-ignore lint/suspicious/noControlCharactersInRegex: a terminal's own.
			.replace(/\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b-\x1f]/g, "")
			.replace(/https?:\/\/(127\.0\.0\.1|localhost|\[::1\])\S*/g, "(link)")
			.replace(/aop1_[\w-]+/g, "(code)")
			.trim()
			.slice(0, 300)
	);
}

function quoted(arg: string): string {
	return `'${arg.replaceAll("'", `'\\''`)}'`;
}
