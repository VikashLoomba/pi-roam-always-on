// ssh as this computer's user runs it: its config, keys and agent. It never asks: a password or an unknown computer
// ends it.

import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { SETUP_SCRIPT } from "./script.ts";

const run = promisify(execFile);

/** ssh doesn't know the computer. */
export class UnknownHost extends Error {}

export type Target = { readonly host: string; readonly port: number | undefined };

/** `text` as `[user@]host[:port]`: never an option of ssh, nor anything a shell reads. */
export function targetOf(text: string): Target {
	const found = /^((?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9][\w.-]*)(?::(\d{1,5}))?$/.exec(text.trim());
	const port = found?.[2] === undefined ? undefined : Number(found[2]);
	if (found?.[1] === undefined || (port !== undefined && (port < 1 || port > 65535)))
		throw new Error("Name the computer as user@host, user@host:port, or a name in your SSH config.");
	return { host: found[1], port };
}

/** Runs the setup script there with `args` and gives its output; `line` gets each line it says meanwhile. */
export function runScript(
	{ host, port }: Target,
	args: readonly string[],
	line: (text: string) => void,
	signal: AbortSignal,
	ms: number,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"ssh",
			[
				...["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15"],
				...["-o", "ServerAliveInterval=15", "-o", "ClearAllForwardings=yes"],
				...(port === undefined ? [] : ["-p", String(port)]),
				...["--", host, ["sh", "-s", "--", ...args.map(quoted)].join(" ")],
			],
			{ stdio: ["pipe", "pipe", "pipe"], signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]) },
		);
		let out = "";
		let last = "";
		let rest = "";
		let unknown = false;
		child.stdin.on("error", () => {});
		child.stdin.end(SETUP_SCRIPT);
		child.stdout.setEncoding("utf8").on("data", (text: string) => {
			if (out.length < 256 * 1024) out += text;
		});
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			const lines = (rest + text).split(/[\r\n]+/);
			rest = (lines.pop() ?? "").slice(-2000);
			for (const each of lines) said(each);
		});
		const said = (text: string) => {
			const shown = shownLine(text);
			if (shown === "") return;
			if (/^No .* host key is known for /.test(shown)) unknown = true;
			last = shown;
			line(shown);
		};
		child.once("error", (error) =>
			reject(error.name === "AbortError" && !signal.aborted ? new Error("it took too long") : error),
		);
		child.once("close", (code) => {
			said(rest);
			if (code === 0) resolve(out);
			else if (unknown) reject(new UnknownHost("ssh doesn't know this computer"));
			else reject(new Error(last === "" ? `ssh ended with ${code}` : last.replace(/^always-on: /, "")));
		});
	});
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
