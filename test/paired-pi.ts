// A whole Pi with this plugin and the Radius and sign-in plugins, for tests that pair computers with it. Its `tailcat` does
// nothing: the tests reach its gate and its page as the tunnel would.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/pi-roam/v1";
import { piEnvDaemons } from "@earendil-works/pi-roam/v1/server";
import { owner, type PagePerson, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import type { MachineLinkState } from "../contract.ts";
import { askLine, fields, joined } from "../lines.ts";
import { MachineAgent } from "../machine-agent.ts";
import { closeProxy, openProxy, SignInGrants } from "../page-proxy.ts";
import { pairingOf } from "../pairing.ts";
import { freePort } from "../remote.ts";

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

/** A paired computer's own end of a Pi: the page as its desktop app opens it, and its agent's gateway. */
export type ComputerEnd = { readonly gateway: string; close(): void };

/** Opens the end of the computer of `token`, over a tunnel to the port the Pi listens on now (`to`). */
export async function endOf(to: () => number, token: string): Promise<ComputerEnd> {
	const tunnel = createServer((client) => joined(client, connect(to(), "127.0.0.1")));
	await new Promise<void>((resolve) => tunnel.listen(0, "127.0.0.1", resolve));
	const port = await freePort(0);
	const proxy = await openProxy({
		port,
		tunnel: (tunnel.address() as AddressInfo).port,
		token,
		remotePort: to,
		grants: new SignInGrants(port),
	});
	return {
		gateway: `http://127.0.0.1:${port}`,
		close: () => {
			closeProxy(proxy);
			tunnel.close();
		},
	};
}

/** Runs the real `pi-env agent` of the computer of `token` at `gateway` until it is closed; what it says to `changed`. */
export async function agentAt(
	gateway: string,
	token: string,
	name: string,
	changed: (state: MachineLinkState) => void = () => {},
): Promise<{ close(): Promise<void> }> {
	const { local: daemon } = piEnvDaemons();
	assert.ok(daemon !== undefined, "this computer's pi-env is required");
	const state = await mkdtemp(join(tmpdir(), "aop-agent-"));
	const agent = new MachineAgent({ gateway, token, name, daemon, state, changed });
	return {
		close: async () => {
			await agent.close();
			await rm(state, { recursive: true, force: true });
		},
	};
}

export type PairedPi = {
	server: TestServer;
	readonly me: PagePerson;
	/** Pairs a computer of `key`; its token. */
	pair(key: string, signal: AbortSignal): Promise<string>;
	/** Restarts the Pi: `server` is the new one from then on, at the same port. */
	restart(context: Context): Promise<void>;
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
	const pi: PairedPi = {
		server,
		me: await owner(server, BACKGROUND_CONTEXT),
		pair: (key, signal) => pairWith(pi.server.dataDir, key, "Mac", signal),
		restart: async (context) => {
			pi.server = await pi.server.restart(context);
		},
		close: async () => {
			await pi.server.close(BACKGROUND_CONTEXT);
			process.env.PATH = path;
			for (const each of [staged, bin]) await rm(each, { recursive: true, force: true });
		},
	};
	return pi;
}
