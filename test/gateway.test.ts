// A paired computer's real `pi-env agent` at a whole Pi's gateway, through the computer's own end of the page as its desktop
// app has it: who may enroll, what a restart and a revoke do, Pi Roam's contract for a machine's connector over it, and
// the agent's port forwards opened from another computer, a request and a WebSocket each.

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT, type Context, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import { OneThing, WebSocket } from "@earendil-works/pi-roam/v1/server";
import { MachineHosts } from "@earendil-works/pi-roam/v1/server/environments";
import { ForwardCarriers } from "@earendil-works/pi-roam/v1/server/ports";
import { machineConnectorCases, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import { WebSocketServer } from "ws";
import { AlwaysOnKind, AlwaysOnMachine, type AlwaysOnMachineId } from "../contract.ts";
import { openForwardPort } from "../forward-port.ts";
import { freePort } from "../remote.ts";
import { agentAt, endOf, openPairedPi, type PairedPi } from "./paired-pi.ts";

const keyOf = (digit: string) => `nodekey:${digit.repeat(64)}`;

/** The machine named `name` once the Pi has it. */
async function machineOf(pi: PairedPi, name: string, ctx: Context): Promise<AlwaysOnMachineId> {
	const { pi: workspace } = await thingsStore(pi.server.host, ctx);
	let found: string | undefined;
	await (await pi.server.client(pi.me, ctx)).root(async (cctx) => {
		const machines = await cctx.get(Machines, { workspace });
		const at = (rows: readonly { readonly name: string; readonly machine: string }[]) =>
			rows.find((each) => each.name === name)?.machine;
		found = at((await until(machines.machines, ({ rows }) => at(rows) !== undefined, within(name, cctx))).rows);
	}, ctx);
	return found as AlwaysOnMachineId;
}

/** Waits until the computers connected as machines are `names`. */
async function connected(pi: PairedPi, names: readonly string[], ctx: Context): Promise<void> {
	const { pi: workspace } = await thingsStore(pi.server.host, ctx);
	const thing = await pi.server.host.root(
		async (sctx) => (await sctx.get(OneThing, { kind: AlwaysOnKind.name })).thing.value,
		ctx,
	);
	await (await pi.server.client(pi.me, ctx)).root(async (cctx) => {
		const alwaysOn = await cctx.get(AlwaysOnKind.contract, { workspace, thing: thing as never });
		await until(
			alwaysOn.clients!,
			(rows) => rows.filter(({ online }) => online).length === names.length,
			within(`connected: ${names.join(", ")}`, cctx),
		);
	}, ctx);
}

describe("the gateway", () => {
	let pi: PairedPi;
	before(async () => {
		pi = await openPairedPi();
	});
	after(() => pi?.close());

	it("takes a computer's own token only", async (t) => {
		const ctx = withAbortSignal(t.signal, BACKGROUND_CONTEXT);
		const token = await pi.pair(keyOf("1"), t.signal);
		const end = await endOf(() => pi.server.port, token);
		t.after(() => end.close());
		const refused = Promise.withResolvers<void>();
		const other = await agentAt(end.gateway, "b".repeat(43), "Imposter", (state) => {
			if (state === "failed") refused.resolve();
		});
		t.after(() => other.close());
		await refused.promise;
		await connected(pi, [], ctx);
	});

	it("lets a computer's agent back at once after the Pi restarts", async (t) => {
		const ctx = withAbortSignal(t.signal, BACKGROUND_CONTEXT);
		const token = await pi.pair(keyOf("2"), t.signal);
		const end = await endOf(() => pi.server.port, token);
		t.after(() => end.close());
		const agent = await agentAt(end.gateway, token, "Laptop");
		t.after(() => agent.close());
		await connected(pi, ["Laptop"], ctx);
		await pi.restart(ctx);
		// One told it was removed would wait five minutes before it tried again.
		await connected(pi, ["Laptop"], withAbortSignal(AbortSignal.timeout(20_000), ctx));
	});
});

machineConnectorCases("vikash.always-on", async (t) => {
	const pi = await openPairedPi();
	t.after(() => pi.close());
	const ctx = withAbortSignal((t as TestContext).signal, BACKGROUND_CONTEXT);
	const token = await pi.pair(keyOf("3"), (t as TestContext).signal);
	const end = await endOf(() => pi.server.port, token);
	t.after(() => end.close());
	const agent = await agentAt(end.gateway, token, "Laptop");
	t.after(() => agent.close());
	const machine = await machineOf(pi, "Laptop", ctx);
	const connector = (await pi.server.host.registry(MachineHosts, ctx)).value.get(AlwaysOnMachine.name);
	assert.ok(connector !== undefined);
	return { connector, machine };
});

describe("a paired computer's port forward", () => {
	let pi: PairedPi;
	const ends: (() => unknown)[] = [];
	/** The program on the computer: it answers a request, and each WebSocket message, with what it got. */
	let program: Server;
	let port: number;
	/** Where another computer opens the forward. */
	let here: number;

	before(async () => {
		pi = await openPairedPi();
		const ctx = withAbortSignal(AbortSignal.timeout(30_000), BACKGROUND_CONTEXT);
		const token = await pi.pair(keyOf("4"), ctx.abortSignal!);
		const other = await pi.pair(keyOf("5"), ctx.abortSignal!);
		const end = await endOf(() => pi.server.port, token);
		ends.unshift(() => end.close());
		const agent = await agentAt(end.gateway, token, "Laptop");
		ends.unshift(() => agent.close());

		program = createServer((asked, response) => {
			let size = 0;
			asked.on("data", (part: Buffer) => {
				size += part.length;
			});
			asked.on("end", () => {
				response.setHeader("set-cookie", ["a=1", "b=2"]);
				response.end(`${asked.method} ${asked.url} ${asked.headers.host} ${size}`);
			});
		});
		const sockets = new WebSocketServer({ server: program });
		sockets.on("connection", (socket, asked) =>
			socket.on("message", (data: Buffer, binary: boolean) =>
				socket.send(binary ? data : `${socket.protocol} ${asked.headers.origin} ${data}`),
			),
		);
		await new Promise<void>((resolve) => program.listen(0, "127.0.0.1", resolve));
		ends.unshift(() => {
			program.closeAllConnections();
			program.close();
		});
		port = (program.address() as AddressInfo).port;

		const machine = await machineOf(pi, "Laptop", ctx);
		const carrier = (await pi.server.host.registry(ForwardCarriers, ctx)).value.get(AlwaysOnMachine.name)!.value;
		const { forward } = await carrier.open(machine, { port, opened: { kind: "person", person: pi.me.person } }, ctx);
		here = await freePort(0);
		const gate = { path: join(pi.server.dataDir, "always-on", "gate.sock") };
		const listener = await openForwardPort({ gate, token: other, forward, port: here });
		ends.unshift(() => listener.close());
	});
	after(async () => {
		for (const end of ends) await end();
		await pi?.close();
	});

	it("carries a request and its answer, a body larger than the window too", async () => {
		const body = Buffer.alloc(1024 * 1024, 7);
		const answer = await fetch(`http://127.0.0.1:${here}/x?y=1`, { method: "POST", body });
		assert.equal(answer.status, 200);
		assert.deepEqual(answer.headers.getSetCookie(), ["a=1", "b=2"]);
		assert.equal(await answer.text(), `POST /x?y=1 localhost:${port} ${body.length}`);
	});

	it("carries a WebSocket of the forward's own page, its subprotocol and large messages too", async (t) => {
		const origin = `http://localhost:${port}`;
		const socket = new WebSocket(`ws://127.0.0.1:${here}/hmr`, "vite-hmr", { origin });
		t.after(() => socket.close());
		await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
		const answered = (message: string | Buffer) =>
			new Promise<Buffer>((resolve) => {
				socket.once("message", (data: Buffer) => resolve(data));
				socket.send(message);
			});
		assert.equal(String(await answered("hello")), `vite-hmr ${origin} hello`);
		const large = Buffer.alloc(8 * 1024 * 1024, 5);
		assert.ok(large.equals(await answered(large)));
	});

	it("refuses another page's WebSocket, and an address nobody was given", async () => {
		const other = new WebSocket(`ws://127.0.0.1:${here}/hmr`, { origin: "http://elsewhere.example" });
		other.on("error", () => {});
		const status = await new Promise((resolve) =>
			other.once("unexpected-response", (_asked: unknown, got: { readonly statusCode?: number }) =>
				resolve(got.statusCode),
			),
		);
		assert.equal(status, 403);
		other.terminate();
		const guessed = new WebSocket(`ws://127.0.0.1:${pi.server.port}/x/vikash.always-on/forward/guess`);
		assert.equal(await new Promise((resolve) => guessed.once("close", resolve)), 1008);
	});
});
