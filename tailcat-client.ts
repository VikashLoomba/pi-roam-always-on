// This computer's end of tailcat (`TailcatClient`): the program, found or downloaded once, and this computer's key, made
// once. Tried again after a failure. Server code of this plugin only.

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type Context,
	type FacetHost,
	method,
	obj,
	type PiRoamPrincipal,
	type Static,
	str,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { Computer } from "./contract.ts";
import { messages } from "./messages.ts";
import { log, ownName } from "./own-name.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError, problemOf } from "./problems.ts";
import { ensureTailcat, genkey } from "./tailcat.ts";

/** The program's path, and this computer's key with the file that holds its secret half. */
export const TailcatTools = obj({ tailcat: str(), key: str(), keyFile: str() });

/** The program's path and this computer's key (see `TailcatTools`). */
export type TailcatTools = Static<typeof TailcatTools>;

/** tailcat on this computer: how it stands, and `ready`, once it is there. */
export const TailcatClient = alwaysOnPlugin.local("tailcat-client", {
	version: 2,
	params: {},
	members: { computer: Computer, ready: method(obj({}), TailcatTools) },
});

/** The command that sets another computer up with the key `key` of this one. */
export function setupCommand(key: string, relay: "tailcat" | "tailscale"): string {
	const over = relay === "tailscale" ? "--relay tailscale " : "";
	return `curl -fsSL ${SCRIPT} | sh -s -- ${over}--allow ${key} --name '${ownName()}'`;
}

const SCRIPT = "https://raw.githubusercontent.com/VikashLoomba/pi-roam-always-on/main/setup.sh";

/** The plugin's folder in the Pi's data directory `dataDir`, made private. */
export async function ownDir(dataDir: string): Promise<string> {
	const dir = join(dataDir, "always-on");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
	return dir;
}

/** Serves `TailcatClient` on `host`. */
export function serveTailcatClient(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(TailcatClient, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		const computer = self.writable<Computer>({ kind: "starting" });
		const live = Promise.withResolvers<Context>();
		const prepare = async (): Promise<TailcatTools> => {
			const { abortSignal } = await live.promise;
			const dir = await ownDir(runtime.value.dataDir);
			const tailcat = await ensureTailcat(dir, (line) => log("tailcat", line), abortSignal);
			const keyFile = join(dir, "client.private.json");
			const shown = join(dir, "client.public");
			const kept = await readFile(shown, "utf8").catch(() => undefined);
			if (kept !== undefined) return { tailcat, key: kept.trim(), keyFile };
			const key = await genkey(tailcat, ["--client", `--key=${keyFile}`, "--force"]);
			await writeFile(shown, `${key}\n`, { mode: 0o600 });
			return { tailcat, key, keyFile };
		};
		let tools: Promise<TailcatTools> | undefined;
		const ready = () => {
			tools ??= prepare().then(
				(made) => {
					computer.set({ kind: "ready", key: made.key, command: setupCommand(made.key, "tailcat") });
					return made;
				},
				(error: unknown) => {
					tools = undefined;
					const problem = problemOf(error, messages.message("tailcatFailed"));
					computer.set({ kind: "failed", problem });
					throw alwaysOnError(problem.message, problem.details);
				},
			);
			return tools;
		};
		self.onLive(async (ctx) => {
			live.resolve(ctx);
			// Its failure shows as `computer`; the next ask tries again.
			await ready().catch(() => {});
			await untilAborted(ctx);
		});
		return { computer: self.derive([computer], ([now]) => now), ready: () => ready() };
	});
}
