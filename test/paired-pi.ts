// A whole Pi with this plugin and the Radius and sign-in plugins, for tests that pair computers with it. Its `tailcat` does
// nothing: the tests reach its gate and its page as the tunnel would.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { owner, type PagePerson, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { askLine, fields } from "../lines.ts";
import { pairingOf } from "../pairing.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PLUGIN_FILE = /^(plugin\.json|[^.].*\.(tsx?|css))$/;
/** All but what `ports`, `radius`, `sign-in` and this plugin need. */
const LEAVE_OUT =
	"agent-to-agent backup canvas chrome coding commands context control debug docs files git home host-bridge html-widgets layout markdown-documents mentions model-tools onboarding preferences prompt public-address search shell-env ssh subagents terminals translations vcs".split(
		" ",
	);

/** Pairs a computer of `key` with the Pi in `dataDir`, by the plugin's commands as `setup.sh` does; its token. */
export async function pairWith(dataDir: string, key: string, name: string, signal: AbortSignal): Promise<string> {
	const attempt = randomUUID();
	const ask = async (command: string, args: unknown) => {
		const said = fields(
			await askLine({ path: join(dataDir, "server.sock") }, { kind: "command", name: command, args }, 5000),
		);
		assert.equal(said.kind, "answer", JSON.stringify(said));
		return fields(fields(said.value).attempt);
	};
	let now = await ask("always-on-pair", { attempt, relay: "tailcat", key, name });
	while (now.outcome === "waiting") {
		signal.throwIfAborted();
		await new Promise((resolve) => setTimeout(resolve, 20));
		now = await ask("always-on-status", { attempt });
	}
	assert.equal(now.outcome, "done", String(now.reason));
	return pairingOf(String(now.code)).token;
}

export type PairedPi = {
	readonly server: TestServer;
	readonly me: PagePerson;
	/** Pairs a computer of `key`; its token. */
	pair(key: string, signal: AbortSignal): Promise<string>;
	close(): Promise<void>;
};

export async function openPairedPi(): Promise<PairedPi> {
	const bin = await mkdtemp(join(tmpdir(), "aop-bin-"));
	const genkey = `if [ "$1" = "genkey" ]; then echo "tcfake1234567890abcdef"; exit 0; fi`;
	await writeFile(join(bin, "tailcat"), `#!/bin/sh\n${genkey}\nexec sleep 60\n`, { mode: 0o700 });
	const path = process.env.PATH ?? "";
	process.env.PATH = `${bin}${delimiter}${path}`;
	const staged = await mkdtemp(join(tmpdir(), "aop-plugin-"));
	for (const entry of await readdir(ROOT))
		if (PLUGIN_FILE.test(entry)) await cp(join(ROOT, entry), join(staged, entry));
	const server = await testServer({ plugins: [staged], leaveOut: LEAVE_OUT }, BACKGROUND_CONTEXT);
	return {
		server,
		me: await owner(server, BACKGROUND_CONTEXT),
		pair: (key, signal) => pairWith(server.dataDir, key, "Mac", signal),
		close: async () => {
			await server.close(BACKGROUND_CONTEXT);
			process.env.PATH = path;
			for (const each of [staged, bin]) await rm(each, { recursive: true, force: true });
		},
	};
}
