// Port forwards: the gate and the desktop's listeners over real sockets, then the carrier as Pi Roam's own ports plugin
// uses it, on a whole Pi with the Radius plugin loaded beside it.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT, type Context, type KindName, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ForwardsOn, PortsKind } from "@earendil-works/pi-roam/v1/ports";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ForwardCarriers } from "@earendil-works/pi-roam/v1/server/ports";
import {
	ids,
	type PagePerson,
	refused,
	type TestServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { AlwaysOnKind } from "../contract.ts";
import { openForwardPort } from "../forward-port.ts";
import { type GateForward, GateServer } from "../gate.ts";
import { askLine, fields } from "../lines.ts";
import { hashOf } from "../pairing.ts";
import { PLUGIN_VERSION } from "../plugin.ts";
import { openPairedPi, type PairedPi } from "./paired-pi.ts";

const listening = async (server: Server): Promise<number> => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return (server.address() as AddressInfo).port;
};

/** A port free now. */
const spare = async (): Promise<number> => {
	const server = createServer();
	const port = await listening(server);
	await new Promise((resolve) => server.close(resolve));
	return port;
};

/** Everything `port` answers to `sent`, the sending side finished first (`half`) or left open. */
const exchange = (port: number, sent: Buffer | string, half = false): Promise<Buffer> =>
	new Promise((resolve, reject) => {
		const parts: Buffer[] = [];
		const socket: Socket = connect({ port, host: "127.0.0.1", allowHalfOpen: half }, () =>
			half ? socket.end(sent) : socket.write(sent),
		);
		socket.on("data", (part: Buffer) => parts.push(part));
		socket.once("error", reject);
		socket.once("close", () => resolve(Buffer.concat(parts)));
	});

describe("a forward's connections", () => {
	let dir: string;
	let gate: GateServer;
	let program: Server;
	let programPort: number;
	let forwards: GateForward[];
	const token = "t".repeat(43);

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "aof-"));
		// Answers with what it got, once its client finished sending.
		program = createServer({ allowHalfOpen: true }, (socket) => {
			const parts: Buffer[] = [];
			socket.on("data", (part: Buffer) => parts.push(part));
			socket.once("end", () => socket.end(Buffer.concat(parts)));
			socket.on("error", () => {});
		});
		programPort = await listening(program);
		forwards = [{ forward: "abc", port: programPort, computer: "" }];
		gate = await GateServer.open({
			dataDir: dir,
			hashes: () => [hashOf(token)],
			port: async () => 8799,
			forwards: () => forwards,
			serve: () => assert.fail("no paired computer's forward"),
		});
	});
	after(async () => {
		program.close();
		await gate.close();
		await rm(dir, { recursive: true, force: true });
	});

	it("reach the program byte for byte, both ways", async () => {
		const port = await spare();
		const open = await openForwardPort({ gate: { path: gate.path }, token, forward: "abc", port });
		try {
			// Binary, and more than any buffer on the way holds.
			const sent = randomBytes(5 * 1024 * 1024);
			const [one, two] = await Promise.all([exchange(port, sent, true), exchange(port, "second", true)]);
			assert.ok(one.equals(sent));
			assert.equal(two.toString(), "second");
		} finally {
			open.close();
		}
		await assert.rejects(exchange(port, "gone", true), /ECONNREFUSED/);
	});

	it("are refused for a forward not open, and for a wrong token", async () => {
		await assert.rejects(askLine({ path: gate.path }, { token: "wrong", ask: "link" }, 1000), /closed/);
		for (const [given, forward] of [
			[token, "other"],
			["wrong", "abc"],
		] as const) {
			const port = await spare();
			const open = await openForwardPort({ gate: { path: gate.path }, token: given, forward, port });
			assert.equal((await exchange(port, "hello")).length, 0);
			open.close();
		}
	});

	it("are told over a held link: at once, at each change, until the gate closes", async () => {
		const told: unknown[] = [];
		const link = connect(gate.path, () => link.write(`${JSON.stringify({ token, ask: "link" })}\n`));
		const closed = new Promise((resolve) => link.once("close", resolve));
		createInterface({ input: link }).on("line", (line) => told.push(JSON.parse(line)));
		const until = async (count: number) => {
			while (told.length < count) await new Promise((resolve) => setTimeout(resolve, 5));
		};
		const state = (open: GateForward[]) => ({
			version: PLUGIN_VERSION,
			port: 8799,
			forwards: open.map(({ forward, port }) => ({ forward, port })),
		});
		await until(1);
		const before = forwards;
		forwards = [];
		gate.changed();
		await until(2);
		forwards = before;
		assert.deepEqual(told, [state(before), state([])]);
		// A held link never keeps the gate from closing: a reload of the plugin waits for that.
		await gate.close();
		await closed;
		gate = await GateServer.open({
			dataDir: dir,
			hashes: () => [hashOf(token)],
			port: async () => 8799,
			forwards: () => forwards,
			serve: () => assert.fail("no paired computer's forward"),
		});
	});

	it("end when nothing listens on the port any more", async () => {
		forwards = [{ forward: "dead", port: await spare(), computer: "" }];
		const port = await spare();
		const open = await openForwardPort({ gate: { path: gate.path }, token, forward: "dead", port });
		assert.equal((await exchange(port, "hello")).length, 0);
		open.close();
	});
});

describe("Pi Roam's Port forwards", () => {
	let pi: PairedPi;
	let server: TestServer;
	let me: PagePerson;

	before(async () => {
		pi = await openPairedPi();
		({ server, me } = pi);
	});
	after(() => pi?.close());

	const one = (kind: KindName, ctx: Context) =>
		server.host.root(async (sctx) => (await sctx.get(OneThing, { kind })).thing.value, ctx);

	it("carries This device's while a computer is paired, beside Radius", async (t) => {
		const ctx = withAbortSignal(t.signal, BACKGROUND_CONTEXT);
		const carriers = await server.host.registry(ForwardCarriers, ctx);
		const carrier = () => carriers.value.get(ThisDevice.name)?.plugin;
		assert.equal(carrier(), "radius");

		const key = `nodekey:${"3".repeat(64)}`;
		const token = await pi.pair(key, t.signal);
		await until(carriers, () => carrier() !== "radius", within("the carrier once paired", ctx));

		const gate = { path: join(server.dataDir, "always-on", "gate.sock") };
		const listed = async () => fields(await askLine(gate, { token, ask: "link" }, 1000)).forwards;
		const store = await thingsStore(server.host, ctx);
		const workspace = store.pi;
		const thing = await one(PortsKind.name, ctx);
		const machine = (await one(ThisDevice.name, ctx)) as never;
		const alwaysOn = await one(AlwaysOnKind.name, ctx);

		const program = createServer((socket) => socket.end("hello from the remote"));
		const programPort = await listening(program);
		t.after(() => program.close());

		await (await server.client(me, ctx)).root(async (cctx) => {
			const ports = await cctx.get(PortsKind.contract, { workspace, thing: thing as never });
			const shown = await cctx.get(ForwardsOn, { workspace, forwards: thing as never, machine });
			const rows = (count: number) =>
				until(shown.forwards, (list) => list.rows.length === count, within(`${count} forwards shown`, cctx));
			assert.equal(shown.status.value.kind, "ready");

			const opened = await ports.open!({ machine, port: programPort, name: "Shop" }, cctx);
			assert.deepEqual(
				{ ...opened, forward: "", opened: null },
				{
					forward: "",
					port: programPort,
					name: "Shop",
					public: false,
					opened: null,
					url: `http://localhost:${programPort}`,
					publicUrl: null,
				},
			);
			await rows(1);
			// One forward per port: opened again, it keeps its id and takes the name.
			const again = await ports.open!({ machine, port: programPort, name: "Shop 2" }, cctx);
			assert.equal(again.forward, opened.forward);
			assert.equal(again.name, "Shop 2");
			assert.deepEqual(await listed(), [{ forward: opened.forward, port: programPort }]);

			// The paired computer reaches the program through the gate.
			const here = await spare();
			const listener = await openForwardPort({ gate, token, forward: opened.forward, port: here });
			t.after(() => listener.close());
			assert.equal((await exchange(here, "")).toString(), "hello from the remote");

			await refused(ports.open!({ machine, port: programPort, public: true }, cctx), "invalid", "notPublic");
			await refused(
				ports.setPublic!({ machine, forward: opened.forward, public: true }, cctx),
				"invalid",
				"notPublic",
			);
			await refused(ports.open!({ machine, port: server.port }, cctx), "invalid", "ownPort");

			await ports.close!({ machine, forward: opened.forward }, cctx);
			await rows(0);

			// A session's agents forward with their tools through the same carrier.
			const session = ids.session("s-forwards");
			const by = { kind: "person", person: me.person } as const;
			await store.setRole({ workspace, party: { kind: "agent", session }, role: "viewer", source: by, by }, ctx);
			await (await server.client({ kind: "worker", session }, ctx)).root(async (actx) => {
				const tools = await actx.get(PortsKind.contract, { workspace, thing: thing as never });
				const conversation = conversationKey(1 as never);
				const given = await tools.forwardPort!({ machine, conversation, port: programPort }, actx);
				assert.equal(given.url, `http://localhost:${programPort}`);
				assert.deepEqual(given.opened, { kind: "agent", session, conversation });
				await tools.closePort!({ machine, port: programPort }, actx);
			}, ctx);
			assert.deepEqual(await listed(), []);
			assert.equal((await exchange(here, "")).length, 0);

			// The last computer revoked, Radius carries This device again.
			const remotes = await cctx.get(AlwaysOnKind.contract, { workspace, thing: alwaysOn as never });
			await remotes.revoke!({ key }, cctx);
			await until(carriers, () => carrier() === "radius", within("Radius's carrier once revoked", ctx));
		}, ctx);
	});
});
