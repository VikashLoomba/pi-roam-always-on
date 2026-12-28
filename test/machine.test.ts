// Server + worker integration tests (`testServer` + `testHarness`, one shared server):
// proves automatic client registration into Pi Roam's `Machines` list, access rules (owner-only toggle, Viewer/Outsider
// machine rights, live Work revocation on relayed channels), and real coding tools executing on the client via `worker.ts`.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, type Context, type FolderPath, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import {
	Connection,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	Http,
	OneThing,
	piEnvDaemons,
} from "@earendil-works/pi-roam/v1/server";
import { machineHome } from "@earendil-works/pi-roam/v1/server/environments";
import {
	builtInPlugin,
	ids,
	owner,
	type PagePerson,
	person,
	refused,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { AgentClient } from "../agent-tunnel.ts";
import { AlwaysOnKind, AlwaysOnMachine, type AlwaysOnMachineId } from "../contract.ts";
import { AlwaysOnTargets } from "../own.ts";
import { pairingOf } from "../pairing.ts";
import { relayed } from "../relayed.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PLUGIN_FILE = /^(plugin\.json|[^.].*\.tsx?)$/;
const LEAVE_OUT = [
	"agent-to-agent",
	"auth",
	"backup",
	"canvas",
	"chrome",
	"coding",
	"commands",
	"context",
	"control",
	"debug",
	"docs",
	"files",
	"git",
	"home",
	"host-bridge",
	"html-widgets",
	"layout",
	"markdown-documents",
	"mcp",
	"mentions",
	"model-tools",
	"onboarding",
	"ports",
	"preferences",
	"public-address",
	"radius",
	"search",
	"shell-env",
	"sign-in",
	"ssh",
	"subagents",
	"terminals",
	"translations",
	"vcs",
];

async function pairClient(server: TestServer, key: string, name: string, signal: AbortSignal): Promise<string> {
	const dir = join(server.dataDir, "always-on");
	const id = randomBytes(8).toString("hex");
	const answerPath = join(dir, `pair-answer-${id}`);
	await writeFile(join(dir, "pair-request.json"), JSON.stringify({ id, key, name }));
	while (!signal.aborted) {
		try {
			const text = (await readFile(answerPath, "utf8")).trim();
			assert.ok(text.startsWith("ok "), `pair request failed: ${text}`);
			return pairingOf(text.slice(3)).token;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}
	throw new Error("aborted waiting for pair answer");
}

describe("Always-on client machines in Pi Roam", () => {
	let stagedDir: string;
	let fakeBinDir: string;
	let prevPath: string;
	let server: TestServer;
	let me: PagePerson;

	before(async () => {
		// Stub `tailcat` on PATH so `Links` never downloads from GitHub while real `AgentHub`/`pi-env` run locally.
		fakeBinDir = await mkdtemp(join(tmpdir(), "aop-bin-"));
		const bin = join(fakeBinDir, "tailcat");
		await writeFile(
			bin,
			`#!/bin/sh\nif [ "$1" = "genkey" ]; then echo "tcfake1234567890abcdef"; exit 0; fi\nexec sleep 60\n`,
			{ mode: 0o700 },
		);
		await chmod(bin, 0o700);
		prevPath = process.env.PATH ?? "";
		process.env.PATH = `${fakeBinDir}${delimiter}${prevPath}`;

		// Stage plugin source outside `node_modules` for `testServer`.
		stagedDir = await mkdtemp(join(tmpdir(), "aop-plugin-"));
		for (const entry of await readdir(ROOT)) {
			if (PLUGIN_FILE.test(entry)) await cp(join(ROOT, entry), join(stagedDir, entry));
		}

		server = await testServer({ plugins: [stagedDir, TEST_MODEL_PROVIDER], leaveOut: LEAVE_OUT }, BACKGROUND_CONTEXT);
		me = await owner(server, BACKGROUND_CONTEXT);
	});

	after(async () => {
		await server?.close(BACKGROUND_CONTEXT);
		if (prevPath !== undefined) process.env.PATH = prevPath;
		if (stagedDir) await rm(stagedDir, { recursive: true, force: true });
		if (fakeBinDir) await rm(fakeBinDir, { recursive: true, force: true });
	});

	async function connectMac(key: string, name: string, ctx: Context, signal: AbortSignal) {
		const daemon = piEnvDaemons().local;
		assert.ok(daemon !== undefined, "local pi-env daemon is required");
		const token = await pairClient(server, key, name, signal);
		const agent = new AgentClient({
			target: { path: join(server.dataDir, "always-on", "agent.sock") },
			token,
			key,
			name,
			daemon,
		});
		const store = await thingsStore(server.host, ctx);
		const client = await server.client(me, ctx);
		let machineId!: AlwaysOnMachineId;
		await client.root(async (cctx) => {
			const machines = await cctx.get(Machines, { workspace: store.pi });
			const list = await until(
				machines.machines,
				({ rows }) => rows.some((each) => each.name === name),
				within(`${name} listed in Machines`, cctx),
			);
			machineId = list.rows.find((each) => each.name === name)!.machine as AlwaysOnMachineId;
		}, ctx);
		return { agent, machineId, pi: store.pi, store, ownerClient: client };
	}

	it("adds a paired client to Machines on connect, reaches it via pi-env, and removes it on revoke", async (t) => {
		const ctx = withAbortSignal(t.signal, BACKGROUND_CONTEXT);
		const key = `nodekey:${"1".repeat(64)}`;
		const { agent, machineId, pi, ownerClient } = await connectMac(key, "Vikash Mac", ctx, t.signal);
		t.after(() => agent.close());

		const home = await server.host.root((sctx) => machineHome(pi, machineId, sctx), ctx);
		assert.ok(home?.startsWith("/"), `expected home path, got ${String(home)}`);

		const alwaysOnId = await server.host.root(
			async (sctx) => (await sctx.get(OneThing, { kind: AlwaysOnKind.name })).thing.value,
			ctx,
		);
		await ownerClient.root(async (cctx) => {
			const alwaysOn = await cctx.get(AlwaysOnKind.contract, { workspace: pi, thing: alwaysOnId as never });
			await alwaysOn.revoke!({ key }, cctx);
			const machines = await cctx.get(Machines, { workspace: pi });
			await until(
				machines.machines,
				({ rows }) => rows.every((each) => each.machine !== machineId),
				within("removed from Machines on revoke", cctx),
			);
		}, ctx);
	});

	it("enforces role access and closes active worker channels live when Work is revoked", async (t) => {
		const ctx = withAbortSignal(t.signal, BACKGROUND_CONTEXT);
		const key = `nodekey:${"2".repeat(64)}`;
		const { agent, machineId, pi, store, ownerClient } = await connectMac(key, "Access Mac", ctx, t.signal);
		t.after(() => agent.close());

		const alwaysOnId = await server.host.root(
			async (sctx) => (await sctx.get(OneThing, { kind: AlwaysOnKind.name })).thing.value,
			ctx,
		);
		t.after(async () => {
			await ownerClient.root(async (cctx) => {
				const alwaysOn = await cctx.get(AlwaysOnKind.contract, { workspace: pi, thing: alwaysOnId as never });
				await alwaysOn.revoke!({ key }, cctx);
			}, BACKGROUND_CONTEXT);
		});

		// Non-owner Admin cannot toggle `setShareMachine`.
		const nonOwner = await person(server, { name: "Ada", in: [pi], role: "admin" }, ctx);
		await (await server.client(nonOwner, ctx)).root(async (cctx) => {
			const alwaysOn = await cctx.get(AlwaysOnKind.contract, { workspace: pi, thing: alwaysOnId as never });
			await refused(alwaysOn.setShareMachine!({ id: "missing", share: true }, cctx), "forbidden", "ownerOnly");
		}, ctx);

		// Viewer reads status without Edit fields; Outsider is denied.
		const viewerPerson = await person(server, { name: "Bea", in: [pi], role: "viewer" }, ctx);
		await (await server.client(viewerPerson, ctx)).root(async (cctx) => {
			const ref = await cctx.get(AlwaysOnMachine.contract, { workspace: pi, thing: machineId });
			assert.equal(ref.status.value, "ready");
			assert.equal(ref.key, undefined);
		}, ctx);
		const outsider = await person(server, { name: "Cy" }, ctx);
		await (await server.client(outsider, ctx)).root(async (cctx) => {
			await refused(cctx.get(AlwaysOnMachine.contract, { workspace: pi, thing: machineId }), "forbidden");
		}, ctx);

		// Agent gets relay target; revoking Work closes its open channel immediately.
		const session = ids.session("s-revoke");
		await store.setRole(
			{
				workspace: pi,
				party: { kind: "agent", session },
				role: "viewer",
				source: { kind: "person", person: me.person },
				by: { kind: "person", person: me.person },
			},
			ctx,
		);
		const target = await (await server.client({ kind: "worker", session }, ctx)).root(
			async (cctx) => (await cctx.get(AlwaysOnTargets, { workspace: pi, machine: machineId })).target(cctx),
			ctx,
		);
		const closed = Promise.withResolvers<void>();
		const conn = new Connection({
			transport: (token, events) =>
				relayed(target, token, {
					data: (d) => events.data(d),
					log: (l) => events.log(l),
					end: (r) => {
						closed.resolve();
						events.end(r);
					},
				}),
		});
		t.after(() => conn.close());
		assert.ok((await conn.info(t.signal)).home.length > 0);

		await store.setRole(
			{
				workspace: pi,
				thing: machineId,
				party: { kind: "agent", session },
				role: "none",
				source: { kind: "person", person: me.person },
				by: { kind: "person", person: me.person },
			},
			ctx,
		);
		await closed.promise;
	});

	it("runs coding tools on the paired client computer from a session worker", async (t) => {
		const ctx = withAbortSignal(t.signal, BACKGROUND_CONTEXT);
		const workDir = await mkdtemp(join(tmpdir(), "aop-work-"));
		t.after(() => rm(workDir, { recursive: true, force: true }));

		const key = `nodekey:${"3".repeat(64)}`;
		const { agent, machineId, pi, ownerClient } = await connectMac(key, "Worker Mac", ctx, t.signal);
		t.after(() => agent.close());
		const alwaysOnId = await server.host.root(
			async (sctx) => (await sctx.get(OneThing, { kind: AlwaysOnKind.name })).thing.value,
			ctx,
		);
		t.after(async () => {
			await ownerClient.root(async (cctx) => {
				const alwaysOn = await cctx.get(AlwaysOnKind.contract, { workspace: pi, thing: alwaysOnId as never });
				await alwaysOn.revoke!({ key }, cctx);
			}, BACKGROUND_CONTEXT);
		});

		const h = await testHarness(
			server,
			{
				plugins: [stagedDir, builtInPlugin("environments"), builtInPlugin("tools")],
				location: { machine: machineId, folder: workDir as FolderPath },
			},
			ctx,
		);
		t.after(() => h.close(BACKGROUND_CONTEXT));

		h.respond([
			fauxAssistantMessage([fauxToolCall("write", { path: "note.txt", content: "from-server\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("bash", { command: "cat note.txt" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Done.")]),
		]);

		const run = await h.ask("Write note.txt and print it.", ctx);
		assert.equal(run.status, "done");
		assert.equal(await readFile(join(workDir, "note.txt"), "utf8"), "from-server\n");
		assert.match(h.results().find((each) => each.tool === "bash")?.text ?? "", /from-server/);
		assert.match(h.sections().get("machine") ?? "", /Worker Mac/);
	});

	it("registers Http relay and exposes Tailscale relay state cleanly", async () => {
		const ctx = withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
		const router = await server.host.registry(Http, ctx);
		await until(router, (r) => r.relays.some((each) => each.name === "vikash.always-on"), ctx);
		assert.ok(router.value.relays.some((each) => each.name === "vikash.always-on"));

		const store = await thingsStore(server.host, ctx);
		const alwaysOnId = await server.host.root(async (sctx) => {
			const one = await sctx.get(OneThing, { kind: AlwaysOnKind.name });
			return (await until(one.thing, (v) => v !== "", sctx)) as string;
		}, ctx);
		const client = await server.client(me, ctx);
		try {
			await client.root(async (cctx) => {
				const ao = await cctx.get(AlwaysOnKind.contract, { workspace: store.pi, thing: alwaysOnId as never });
				assert.equal(ao.shareRelay?.value, "tailcat");
				assert.equal(ao.tailscaleHttps?.value, false);
				assert.deepEqual(ao.tailscale?.value, { kind: "off" });
				assert.deepEqual(ao.relaySwitch?.value, { kind: "idle" });
			}, ctx);
		} finally {
			await client.close(BACKGROUND_CONTEXT);
		}
	});
});
