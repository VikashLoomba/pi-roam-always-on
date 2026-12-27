// tailcat's process: found, its keys made, kept running, and gone when this one is.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, constants, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Where Homebrew and Go put it: an app started from the Dock has a short PATH. */
const FOLDERS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

const VERSION = "0.8.0";
const RELEASES = "https://github.com/tailscale/tailcat/releases/download";

/** The release's archives by platform, with their SHA-256: a download that differs is refused. */
const ARCHIVES: Readonly<Record<string, { readonly file: string; readonly sha256: string }>> = {
	"linux-x64": {
		file: "linux_amd64",
		sha256: "46a243659c28249f42702ecad4af136a388d5c8f7a77a7eaaa77f98495d5ba61",
	},
	"linux-arm64": {
		file: "linux_arm64",
		sha256: "15146751ae42730c93fa13ebf609c462c8d167bcfda0b67f8f9c337eb4981e99",
	},
	"linux-arm": {
		file: "linux_armv7",
		sha256: "9800b51d054fca66aacf9d44ea48f42a7adb88707648fa2ace1260391f1bef26",
	},
};

/** tailcat's path: the installed one, else the release for this platform, downloaded once into `dir`. */
export async function ensureTailcat(dir: string, log: (line: string) => void, signal?: AbortSignal): Promise<string> {
	const kept = join(dir, `tailcat-${VERSION}`);
	const path = [...(process.env.PATH ?? "").split(delimiter), ...FOLDERS].filter(Boolean);
	for (const each of [...path.map((folder) => join(folder, "tailcat")), kept]) {
		const found = await access(each, constants.X_OK).then(
			() => true,
			() => false,
		);
		if (found) return each;
	}
	const archive = ARCHIVES[`${process.platform}-${process.arch}`];
	if (archive === undefined)
		throw new Error(
			process.platform === "darwin"
				? "tailcat isn't installed, and has no download for macOS. In Terminal: brew install tailcat"
				: `tailcat isn't installed, and has no download for ${process.platform} ${process.arch}`,
		);
	const url = `${RELEASES}/v${VERSION}/tailcat_${VERSION}_${archive.file}.tar.gz`;
	log(`downloading ${url}`);
	const timeout = AbortSignal.timeout(120_000);
	const answer = await fetch(url, { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) });
	if (!answer.ok) throw new Error(`tailcat's download failed: HTTP ${answer.status}`);
	const bytes = Buffer.from(await answer.arrayBuffer());
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	if (sha256 !== archive.sha256) throw new Error("tailcat's download has the wrong checksum");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const work = await mkdtemp(join(dir, "download-"));
	try {
		await writeFile(join(work, "tailcat.tar.gz"), bytes);
		await run("tar", ["-xzf", join(work, "tailcat.tar.gz"), "-C", work, "tailcat"], { timeout: 60_000 });
		await chmod(join(work, "tailcat"), 0o700);
		await rename(join(work, "tailcat"), kept);
	} finally {
		await rm(work, { recursive: true, force: true });
	}
	return kept;
}

/** Runs `tailcat genkey` and gives what it printed: a client's public key, or a server's address. */
export async function genkey(tailcat: string, args: readonly string[]): Promise<string> {
	const { stdout } = await run(tailcat, ["genkey", ...args], { timeout: 30_000 });
	return stdout.trim();
}

/**
 * Runs its arguments and ends the whole process group when they end or its stdin does, so tailcat never outlives a
 * killed Pi.
 */
const GUARD = `exec 3<&0; (cat <&3 >/dev/null; kill 0) & "$@" </dev/null; kill 0`;

/** A tailcat kept running: started again when it ends, with a growing pause. */
export class Tailcat {
	#child: ChildProcess | undefined;
	#timer: NodeJS.Timeout | undefined;
	#closed = false;
	#pause = 1000;
	readonly #path: string;
	readonly #args: readonly string[];
	readonly #log: (line: string) => void;

	constructor(path: string, args: readonly string[], log: (line: string) => void) {
		this.#path = path;
		this.#args = args;
		this.#log = log;
		this.#start();
	}

	/** Its process group's leader; never another program's. */
	get pid(): number | undefined {
		return this.#child?.pid;
	}

	/** Ends it now; it starts again. */
	restart(): void {
		this.#kill("SIGKILL");
	}

	async close(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#timer);
		const child = this.#child;
		if (child === undefined) return;
		const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		this.#kill("SIGTERM");
		const late = setTimeout(() => this.#kill("SIGKILL"), 2000);
		await ended;
		clearTimeout(late);
	}

	#start(): void {
		const child = spawn("/bin/sh", ["-c", GUARD, "sh", this.#path, ...this.#args], {
			detached: true,
			stdio: ["pipe", "ignore", "pipe"],
		});
		const startedAt = Date.now();
		this.#child = child;
		child.stdin.on("error", () => {});
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			// The address is a secret: it stays out of the log.
			for (const line of text.split("\n")) if (line.trim() !== "") this.#log(line.replace(/\btc[\w-]{20,}/g, "tc…"));
		});
		child.once("error", (error) => {
			this.#log(`did not start: ${error.message}`);
			this.#again(child, startedAt);
		});
		child.once("exit", () => this.#again(child, startedAt));
	}

	#again(child: ChildProcess, startedAt: number): void {
		if (this.#child !== child) return;
		this.#child = undefined;
		if (this.#closed) return;
		this.#pause = Date.now() - startedAt > 60_000 ? 1000 : Math.min(this.#pause * 2, 30_000);
		this.#timer = setTimeout(() => this.#start(), this.#pause);
	}

	#kill(signal: NodeJS.Signals): void {
		const pid = this.#child?.pid;
		if (pid === undefined) return;
		try {
			process.kill(-pid, signal);
		} catch {
			// Gone already.
		}
	}
}
