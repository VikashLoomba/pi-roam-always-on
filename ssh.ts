// First-class SSH provisioning in TypeScript: uses this computer's own SSH setup (keys, agent, config) in BatchMode,
// never asking for a password. Inspects remote Pis with structured parsing in TypeScript and runs focused, typed steps
// (install Pi Roam if missing, reuse or start a Pi, install/upgrade the plugin only when needed, pair directly via
// `pair-request.json`, and configure start-at-boot only for newly started Pis).

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RelayKind, RemotePi } from "./contract.ts";
import { fields } from "./lines.ts";
import { type Pairing, pairingOf } from "./pairing.ts";

const run = promisify(execFile);

const DEFAULT_SOURCE = "git:github.com/VikashLoomba/pi-roam-always-on";
const INSTALLER_URL = "https://pi.dev/roam/install.sh";
const PLUGIN_NAME = "vikash.always-on";

/** ssh doesn't know the computer. */
export class UnknownHost extends Error {}

export type Target = { readonly host: string; readonly port: number | undefined };

export type RemoteInspection = {
	readonly installed: boolean;
	readonly pis: RemotePi[];
};

export type ProvisionOptions = {
	readonly target: Target;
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
	const found = /^((?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9][\w.-]*)(?::(\d{1,5}))?$/.exec(text.trim());
	const port = found?.[2] === undefined ? undefined : Number(found[2]);
	if (found?.[1] === undefined || (port !== undefined && (port < 1 || port > 65535)))
		throw new Error("Name the computer as user@host, user@host:port, or a name in your SSH config.");
	return { host: found[1], port };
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

type SshRunOptions = {
	readonly stdin?: string;
	readonly onStderr?: (line: string) => void;
	readonly signal: AbortSignal;
	readonly timeoutMs: number;
};

/** Runs a POSIX shell snippet on `target` over BatchMode SSH, returning stdout or throwing on non-zero exit. */
function runSsh(target: Target, script: string, options: SshRunOptions): Promise<string> {
	const { host, port } = target;
	return new Promise((resolve, reject) => {
		const child = spawn(
			"ssh",
			[
				"-T",
				"-o",
				"BatchMode=yes",
				"-o",
				"StrictHostKeyChecking=yes",
				"-o",
				"ConnectTimeout=15",
				"-o",
				"ServerAliveInterval=15",
				"-o",
				"ClearAllForwardings=yes",
				...(port === undefined ? [] : ["-p", String(port)]),
				"--",
				host,
				`sh -eu -c ${quoted(script)}`,
			],
			{
				stdio: ["pipe", "pipe", "pipe"],
				signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]),
			},
		);
		let out = "";
		let last = "";
		let rest = "";
		let unknown = false;
		child.stdin.on("error", () => {});
		if (options.stdin !== undefined) child.stdin.end(options.stdin);
		else child.stdin.end();
		child.stdout.setEncoding("utf8").on("data", (text: string) => {
			if (out.length < 256 * 1024) out += text;
		});
		const said = (text: string) => {
			const shown = shownLine(text);
			if (shown === "") return;
			if (/^No .* host key is known for /.test(shown)) unknown = true;
			last = shown;
			options.onStderr?.(shown);
		};
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			const lines = (rest + text).split(/[\r\n]+/);
			rest = (lines.pop() ?? "").slice(-2000);
			for (const each of lines) said(each);
		});
		child.once("error", (error) =>
			reject(error.name === "AbortError" && !options.signal.aborted ? new Error("it took too long") : error),
		);
		child.once("close", (code) => {
			said(rest);
			if (code === 0) resolve(out);
			else if (unknown) reject(new UnknownHost("ssh doesn't know this computer"));
			else reject(new Error(last === "" ? `ssh ended with ${code}` : last.replace(/^always-on: /, "")));
		});
	});
}

/** Inspects `target` over SSH in one roundtrip: Pi Roam presence, Pis, installed plugin version, and `status.json`. */
export async function inspectRemote(
	target: Target,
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
		"pi-roam list </dev/null 2>/dev/null | awk '$1 ~ /^[a-z0-9][a-z0-9-]*$/ && NF >= 3 { print $1, $2, ($3 ~ /^[0-9]+$/ ? $3 : \"-\") }' | while read -r n st p; do",
		'  printf \'PI %s %s %s\\n\' "$n" "$st" "$p"',
		'  if [ "$st" = running ]; then',
		`    pl=$(pi-roam plugin list --pi "$n" </dev/null 2>/dev/null | awk '$2 == "${PLUGIN_NAME}" && $3 == "on" { print; exit }')`,
		'    if [ -n "$pl" ]; then',
		"      ver=$(printf '%s\\n' \"$pl\" | grep -Eo '[0-9]+\\.[0-9]+\\.[0-9]+' | head -n 1 || true)",
		'      [ -n "$ver" ] || ver=unknown',
		'      printf \'PLUGIN %s %s\\n\' "$n" "$ver"',
		"      d=$(pi-roam paths --pi \"$n\" </dev/null 2>/dev/null | sed -n 's/^data  *//p')",
		'      if [ -n "$d" ] && [ -f "$d/always-on/status.json" ]; then',
		"        raw=$(tr -d '\\r\\n' < \"$d/always-on/status.json\" 2>/dev/null || true)",
		'        [ -n "$raw" ] && printf \'STATUS %s %s\\n\' "$n" "$raw"',
		'      elif [ -n "$d" ] && [ -f "$d/always-on/tsnet/tailscaled.state" ]; then',
		"        printf 'TSSTATE %s 1\\n' \"$n\"",
		"      fi",
		"    fi",
		"  fi",
		"done",
	].join("\n");
	const stdout = await runSsh(target, script, { signal, timeoutMs });
	return parseRemoteInspection(stdout);
}

/** Parses `inspectRemote`'s structured stdout (including real JSON parsing of `status.json`) in TypeScript. */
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
				// Ignore malformed status file.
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

/** Whether an installed remote plugin at `version` must be updated before pairing over `relay`. */
export function needsPluginUpdateForRelay(version: string | undefined, relay: RelayKind): boolean {
	if (version === undefined) return false;
	if (relay !== "tailscale") return false;
	const match = /^(\d+)\.(\d+)\./.exec(version);
	if (match === null) return true;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return major === 0 && minor < 4;
}

/**
 * Provisions and pairs `target` over SSH in typed TypeScript steps, reusing any running Pi, compatible plugin, and
 * already-provisioned Tailscale node without unnecessarily reloading the server.
 */
export async function provisionRemote(options: ProvisionOptions): Promise<Pairing> {
	const { target, relay, clientKey, clientName, tsHostname, onLine, onAuthUrl, signal } = options;
	const source = options.source ?? process.env.ALWAYS_ON_SOURCE ?? DEFAULT_SOURCE;
	if (!/^nodekey:[0-9a-f]{64}$/.test(clientKey)) throw new Error("invalid client key");
	if (options.pi !== undefined && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(options.pi)) throw new Error("not a Pi's name");
	const safeLabel = clientName.replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 60) || "Computer";

	// 1. Inspect current state so we only run missing steps.
	let inspection = await inspectRemote(target, signal);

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
		await runSsh(target, installRoamScript, { onStderr: onLine, signal, timeoutMs: 10 * 60_000 });
		inspection = await inspectRemote(target, signal);
	}

	// 2. Choose the target Pi and start it only if not already running.
	let piName = options.pi;
	if (piName === undefined) {
		const running = inspection.pis.filter((p) => p.running);
		if (running.length === 0) piName = "default";
		else if (running.length === 1) piName = running[0]!.name;
		else throw new Error(`several Pis run there (${running.map((p) => p.name).join(", ")}); choose one`);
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
		await runSsh(target, startScript, { onStderr: onLine, signal, timeoutMs: 90_000 });
		startedByUs = true;
	}

	// 3. Ensure `vikash.always-on` is installed and supports `relay`; avoid reloading an already-compatible plugin.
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
		await runSsh(target, installPluginScript, { onStderr: onLine, signal, timeoutMs: 5 * 60_000 });
	} else if (needsPluginUpdateForRelay(pluginVersion, relay)) {
		onLine(`updating the always-on plugin (${pluginVersion}) for Tailscale support`);
		const updateScript = [
			ROAM_PATH_PREAMBLE,
			`pi-roam plugin update ${quoted(source)} --pi ${quoted(piName)} </dev/null >&2`,
		].join("\n");
		await runSsh(target, updateScript, { onStderr: onLine, signal, timeoutMs: 5 * 60_000 });
	} else {
		onLine(`using the running always-on plugin (${pluginVersion})`);
	}

	// 4. Write `pair-request.json` cleanly via stdin (TypeScript-serialized JSON) and stream auth URL / pairing answer.
	const reqId = `ssh-${randomBytes(8).toString("hex")}`;
	const requestPayload = JSON.stringify({
		id: reqId,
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
		'dir="$data/always-on"',
		"umask 077",
		'mkdir -p "$dir"',
		'cat >"$dir/pair-request.new"',
		'mv "$dir/pair-request.new" "$dir/pair-request.json"',
		"tries=0; shown=''",
		`while [ ! -f "$dir/pair-answer-${reqId}" ]; do`,
		`  if [ -f "$dir/pair-auth-${reqId}" ]; then`,
		`    u=$(cat "$dir/pair-auth-${reqId}" 2>/dev/null || true)`,
		'    if [ -n "$u" ] && [ "$u" != "$shown" ]; then',
		"      shown=$u",
		"      printf 'AUTH %s\\n' \"$u\" >&2",
		"    fi",
		"  fi",
		"  tries=$((tries + 1))",
		`  if [ "$tries" -ge ${limitSec} ]; then`,
		`    rm -f "$dir/pair-request.json" "$dir/pair-auth-${reqId}"`,
		'    echo "the remote plugin didn\'t answer in time" >&2',
		"    exit 1",
		"  fi",
		"  sleep 1",
		"done",
		`cat "$dir/pair-answer-${reqId}"`,
		`rm -f "$dir/pair-answer-${reqId}" "$dir/pair-auth-${reqId}"`,
	].join("\n");

	const answerRaw = (
		await runSsh(target, pairScript, {
			stdin: `${requestPayload}\n`,
			onStderr: (line) => {
				const authMatch = /^AUTH (https:\/\/\S+)$/.exec(line);
				if (authMatch?.[1] !== undefined) onAuthUrl(authMatch[1]);
				else onLine(line);
			},
			signal,
			timeoutMs: (limitSec + 30) * 1000,
		})
	).trim();

	if (!answerRaw.startsWith("ok ")) {
		throw new Error(`the remote plugin refused: ${answerRaw.replace(/^error /, "") || "no answer"}`);
	}
	const pairing = pairingOf(answerRaw.slice(3));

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
		await runSsh(target, bootScript, { onStderr: onLine, signal, timeoutMs: 20_000 }).catch(() => {});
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

export type HostKeys = { readonly lines: string; readonly fingerprints: string[] };

/** The keys the computer answers with now, as `known_hosts` lines, and their fingerprints. */
export async function hostKeys({ host, port }: Target): Promise<HostKeys> {
	const { stdout } = await run("ssh", ["-G", ...(port === undefined ? [] : ["-p", String(port)]), "--", host]);
	const config = new Map(stdout.split("\n").map((line) => [line.split(" ")[0], line.slice(line.indexOf(" ") + 1)]));
	const name = config.get("hostname");
	// Through a jump the keys can't be asked for directly.
	if (
		name === undefined ||
		(config.get("proxyjump") ?? "none") !== "none" ||
		(config.get("proxycommand") ?? "none") !== "none"
	)
		throw new Error(
			`This computer hasn't connected to ${host} before. Run "ssh ${host}" once in Terminal, then try again.`,
		);
	const scanned = await run("ssh-keyscan", ["-T", "10", "-p", config.get("port") ?? "22", "--", name]).catch(() => ({
		stdout: "",
	}));
	const lines = scanned.stdout
		.split("\n")
		.filter((line) => line !== "" && !line.startsWith("#"))
		.join("\n");
	if (lines === "") throw new Error(`${name} gave no SSH host key`);
	return { lines: `${lines}\n`, fingerprints: await fingerprintsOf(lines) };
}

function fingerprintsOf(lines: string): Promise<string[]> {
	return new Promise((resolve, reject) => {
		const child = execFile("ssh-keygen", ["-l", "-f", "-"], (error, stdout) => {
			if (error) return reject(error);
			// "256 SHA256:… host (ED25519)"
			const shown = stdout.split("\n").map((line) => line.split(" "));
			resolve(shown.filter((parts) => parts.length >= 4).map((parts) => `${parts.at(-1)} ${parts[1]}`));
		});
		child.stdin?.end(`${lines}\n`);
	});
}

/** Records `keys` in this user's known hosts. */
export async function trust({ lines }: HostKeys): Promise<void> {
	const dir = join(homedir(), ".ssh");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await appendFile(join(dir, "known_hosts"), `\n${lines}`, { mode: 0o600 });
}
