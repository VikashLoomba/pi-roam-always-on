// This computer's `pi-env agent` for one remote Pi, driven through the local daemon's command line, as the Radius
// plugin's `agent-cli.ts` drives its own: the same binary as `pi-env serve`, its state in a folder of its own
// (`--state`), so neither Radius's agent on this computer nor another remote's is touched. Radius's runs as a service;
// this one runs while this Pi does, as the tunnel to its gateway does.
//
// Each command runs as one process with a time limit; its last line of output is JSON, wire input checked here. A failed
// command's error carries the end of what it wrote to stderr (pi-env's own words, no secret: the code goes on stdin).

import { spawn } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkValue, int, nul, obj, opt, type Schema, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { open } from "./relay-protocol.ts";
import { stopStale } from "./stale.ts";

/** `pi-env status`'s answer (the fields read here): the relay state the running agent `pid` reported last. */
const StatusAnswer = open(obj({ relay: union([open(obj({ relay: str(), pid: opt(int()) })), nul()]) }));

/** The agent as `pi-env status` reports it (see `StatusAnswer`). */
export type AgentStatus = Static<typeof StatusAnswer>;

/** An enrollment: the code, the gateway that takes it (one on this computer's `localhost`), the agent's name there. */
export type AgentEnrollment = { readonly code: string; readonly gateway: string; readonly name: string };

/** The agent's commands. */
export type AgentCli = {
	/** The agent now. */
	status(signal: AbortSignal): Promise<AgentStatus>;
	/** Enrolls the agent with `enrollment`; its port forwards stay. */
	enroll(enrollment: AgentEnrollment, signal: AbortSignal): Promise<void>;
	/** Runs the agent until it ends, or `signal` aborts and ends it; `started` gets its pid. */
	run(started: (pid: number) => void, signal: AbortSignal): Promise<void>;
};

/** How long a command that only reads may take. */
const READ_MS = 15_000;

/** How long an enrollment may take: it asks the remote. */
const CHANGE_MS = 60_000;

/** How long an agent asked to stop may take: it ends its sessions' commands first. */
const STOP_MS = 5_000;

/** The agent commands of the daemon at `daemon`, for the agent whose state is in folder `state`. */
export function agentCli(daemon: string, state: string): AgentCli {
	/** The running agent's pid, for the next server to stop it should this one crash. */
	const pidFile = join(state, "agent.pid");
	return {
		status: async (signal) =>
			answerOf(StatusAnswer, await run(daemon, ["status", "--state", state], undefined, READ_MS, signal)),
		enroll: async ({ code, gateway, name }, signal) => {
			await stopStale(pidFile, "pi-env");
			// Its own report: pi-env enrolls nothing while the pid in it runs, though another program has it by now.
			await rm(join(state, "status.json"), { force: true });
			const args = ["enroll", "--code-stdin", "--gateway", gateway, "--name", name, "--state", state];
			await run(daemon, args, code, CHANGE_MS, signal);
		},
		run: (started, signal) =>
			new Promise((resolve, reject) => {
				signal.throwIfAborted();
				// It logs to `agent.log` in its folder.
				const child = spawn(daemon, ["agent", "--state", state], { stdio: "ignore", windowsHide: true });
				let late: NodeJS.Timeout | undefined;
				const stop = () => {
					child.kill("SIGTERM");
					late = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
				};
				signal.addEventListener("abort", stop, { once: true });
				const over = () => {
					clearTimeout(late);
					signal.removeEventListener("abort", stop);
				};
				child.once("spawn", () => {
					if (child.pid === undefined) return;
					void writeFile(pidFile, `${child.pid}\n`, { mode: 0o600 }).catch(() => {});
					started(child.pid);
				});
				child.once("error", (error) => {
					over();
					reject(new Error(`pi-env agent could not start: ${error.message}`));
				});
				child.once("exit", () => {
					over();
					void rm(pidFile, { force: true }).then(resolve, resolve);
				});
			}),
	};
}

/** Of a stream's output, at most the last this many characters are kept: its last line and the words before it. */
const KEPT = 64 * 1024;

/**
 * Runs `daemon` with `args`, `input` on its stdin, for at most `ms`: its stdout once it exited with 0. Another exit, the
 * time limit or a failed start rejects with the problem; `signal`'s abort kills it and rejects with the abort.
 */
function run(
	daemon: string,
	args: readonly string[],
	input: string | undefined,
	ms: number,
	signal: AbortSignal,
): Promise<string> {
	const timeout = AbortSignal.timeout(ms);
	const command = `pi-env ${args[0] ?? ""}`;
	return new Promise((resolve, reject) => {
		const child = spawn(daemon, args, {
			stdio: ["pipe", "pipe", "pipe"],
			signal: AbortSignal.any([timeout, signal]),
			windowsHide: true,
		});
		let out = "";
		let err = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			out = (out + chunk).slice(-KEPT);
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			err = (err + chunk).slice(-KEPT);
		});
		child.on("error", (error) => {
			if (signal.aborted) reject(error);
			else if (timeout.aborted) reject(new Error(`${command} took longer than ${ms / 1000} s`));
			else reject(new Error(`${command} could not start: ${error.message}`));
		});
		// After an `error` (killed for the time limit or an abort, or never started) the promise has settled already.
		child.on("close", (code, killed) => {
			if (code === 0) resolve(out);
			else reject(new Error(`${command} ended (${code ?? killed}): ${lastLines(err)}`));
		});
		// A command that exits before reading its input closes the pipe: its exit says what went wrong.
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

/** A command's answer: its last line of `out`, JSON checked against `schema`. */
function answerOf<T>(schema: Schema<T>, out: string): T {
	const line = out.trimEnd().split("\n").at(-1) ?? "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		throw new Error(`unexpected answer of pi-env, not JSON: "${line.slice(0, 200)}"`);
	}
	const wrong = checkValue(schema, parsed);
	if (wrong !== undefined) throw new Error(`unexpected answer of pi-env: ${wrong}`);
	// Checked against the schema just now.
	return parsed as T;
}

/** The last few lines of `text`, as a failure's details. */
function lastLines(text: string): string {
	return text.trimEnd().split("\n").slice(-5).join("\n");
}
