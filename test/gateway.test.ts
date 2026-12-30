// This Pi's gateway with a real `pi-env agent` enrolled at it, as pi-env's own tests run one against their fake gateway:
// who may enroll and what revoking ends, Pi Roam's contract for a machine's connector over it, and the agent's port
// forwards, a request and a WebSocket each through the forward proxy.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer, request } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { Connection, piEnvDaemons, WebSocket } from "@earendil-works/pi-roam/v1/server";
import { ids, machineConnectorCases } from "@earendil-works/pi-roam/v1/testing";
import { openChannel } from "../channel.ts";
import { alwaysOnConnector } from "../connector.ts";
import { AlwaysOnMachine, type MachineLinkState } from "../contract.ts";
import { ForwardProxy } from "../forward-proxy.ts";
import { Gateway, type GatewayHost } from "../gateway.ts";
import { MachineAgent } from "../machine-agent.ts";
import { hashOf } from "../pairing.ts";
import { Relay } from "../relay.ts";
import { acceptUpgrade } from "../upgrades.ts";

const KEY_A = `nodekey:${"a".repeat(64)}`;
const KEY_B = `nodekey:${"b".repeat(64)}`;
const TOKEN_A = "a".repeat(43);
const TOKEN_B = "b".repeat(43);

/** A gateway letting in the computers of `clients`, and `until`, once its connected computers pass `done`. */
async function gatewayFor(clients: readonly { readonly key: string; readonly hash: string }[]) {
	let hosts: readonly GatewayHost[] = [];
	const waiting = new Set<() => void>();
	const gateway = await Gateway.open({
		listen: { host: "127.0.0.1", port: 0 },
		connected: (now) => {
			hosts = now;
			for (const look of [...waiting]) look();
		},
	});
	gateway.setClients(clients);
	const until = (done: (now: readonly GatewayHost[]) => boolean) =>
		new Promise<readonly GatewayHost[]>((resolve) => {
			const look = () => {
				if (!done(hosts)) return;
				waiting.delete(look);
				resolve(hosts);
			};
			waiting.add(look);
			look();
		});
	return { gateway, until };
}

/** The agent of a computer of `token`, its folder gone after `t`; what it said of its connection goes to `changed`. */
async function agentOf(
	t: Pick<TestContext, "after">,
	gateway: Gateway,
	token: string,
	changed: (state: MachineLinkState) => void = () => {},
): Promise<MachineAgent> {
	const state = await mkdtemp(join(tmpdir(), "aop-agent-"));
	const daemon = piEnvDaemons().local;
	assert.ok(daemon !== undefined, "this computer's pi-env is required");
	const agent = new MachineAgent({
		gateway: gateway.address(),
		token,
		name: "Laptop",
		daemon,
		state,
		log: () => {},
		changed,
	});
	t.after(async () => {
		await agent.close();
		await rm(state, { recursive: true, force: true });
	});
	return agent;
}

describe("the gateway", () => {
	it("takes a computer's own token only, and lets go of a computer let in no longer", async (t) => {
		const { gateway, until } = await gatewayFor([{ key: KEY_A, hash: hashOf(TOKEN_A) }]);
		t.after(() => gateway.close());

		const refused = Promise.withResolvers<void>();
		await agentOf(t, gateway, TOKEN_B, (state) => {
			if (state === "failed") refused.resolve();
		});
		await refused.promise;
		assert.equal(gateway.isOnline(KEY_B), false);

		await agentOf(t, gateway, TOKEN_A);
		assert.deepEqual(await until((now) => now.length === 1), [{ key: KEY_A, name: "Laptop" }]);
		gateway.setClients([]);
		assert.deepEqual(await until((now) => now.length === 0), []);
	});

	it("tells an agent to try later while it doesn't know yet who is let in", async (t) => {
		const gateway = await Gateway.open({ listen: { host: "127.0.0.1", port: 0 }, connected: () => {} });
		t.after(() => gateway.close());
		const at = gateway.address() as { readonly host: string; readonly port: number };
		const asked = () =>
			fetch(`http://${at.host}:${at.port}/v1/oauth/token`, {
				method: "POST",
				body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "any" }),
			});
		assert.equal((await asked()).status, 503);
		gateway.setClients([]);
		assert.equal((await asked()).status, 400);
	});
});

machineConnectorCases("vikash.always-on", async (t) => {
	const { gateway, until } = await gatewayFor([{ key: KEY_A, hash: hashOf(TOKEN_A) }]);
	t.after(() => gateway.close());
	await agentOf(t, gateway, TOKEN_A);
	await until((now) => now.length === 1);
	const relay = await Relay.start(`gateway-test-${process.pid}`, (_ticketed, token, events) =>
		openChannel(gateway, KEY_A, token, events, BACKGROUND_CONTEXT),
	);
	t.after(() => relay.end());
	return {
		connector: alwaysOnConnector(
			{ target: async ({ machine }) => relay.issue({ key: "server", machine }) },
			new WeakMap(),
		),
		machine: ids.thing("m1", AlwaysOnMachine),
	};
});

describe("a paired computer's port forward", () => {
	const ends: (() => unknown)[] = [];
	/** The program on the computer: it answers each request with what it got, and each WebSocket message with itself. */
	let program: HttpServer;
	let port: number;
	/** Where the forward is opened from: as the gate hands its connections on. */
	let here: number;

	before(async () => {
		const t = { after: (end: () => unknown) => void ends.unshift(end) } as Pick<TestContext, "after">;
		const { gateway, until } = await gatewayFor([{ key: KEY_A, hash: hashOf(TOKEN_A) }]);
		t.after(() => gateway.close());
		await agentOf(t, gateway, TOKEN_A);
		await until((now) => now.length === 1);

		program = createHttpServer((asked, response) => {
			const parts: Buffer[] = [];
			asked.on("data", (part: Buffer) => parts.push(part));
			asked.on("end", () => {
				response.setHeader("set-cookie", ["a=1", "b=2"]);
				response.end(`${asked.method} ${asked.url} ${asked.headers.host} ${Buffer.concat(parts).length}`);
			});
		});
		program.on("upgrade", (asked, socket, head) => {
			const accepted = acceptUpgrade(asked, socket, head, undefined);
			accepted.on("message", (data: Buffer, binary: boolean) => accepted.send(data, { binary }));
		});
		await new Promise<void>((resolve) => program.listen(0, "127.0.0.1", resolve));
		t.after(() => {
			program.closeAllConnections();
			program.close();
		});
		port = (program.address() as AddressInfo).port;

		const connection = new Connection({
			transport: (token, events) => openChannel(gateway, KEY_A, token, events, BACKGROUND_CONTEXT),
		});
		const { json } = await connection.request("forwardSet", { port });
		connection.close();
		const { id } = (json as { readonly forward: { readonly id: string } }).forward;
		const proxy = new ForwardProxy({ gateway, ports: () => [port] });
		const gate = createServer((client) =>
			proxy.serve(client, { forward: id, port, computer: KEY_A }, Buffer.alloc(0)),
		);
		await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));
		t.after(() => gate.close());
		here = (gate.address() as AddressInfo).port;
	});
	after(async () => {
		for (const end of ends) await end();
	});

	it("carries a request and its answer, a body larger than the window too", async () => {
		const body = Buffer.alloc(1024 * 1024, 7);
		const answer = await new Promise<{ status: number; cookies: string[]; text: string }>((resolve, reject) => {
			const asked = request(
				{ host: "127.0.0.1", port: here, path: "/x?y=1", method: "POST", agent: false },
				(got) => {
					let text = "";
					got.setEncoding("utf8").on("data", (part: string) => {
						text += part;
					});
					got.on("end", () =>
						resolve({ status: got.statusCode ?? 0, cookies: got.headers["set-cookie"] ?? [], text }),
					);
				},
			);
			asked.on("error", reject);
			asked.end(body);
		});
		assert.deepEqual(answer, {
			status: 200,
			cookies: ["a=1", "b=2"],
			text: `POST /x?y=1 localhost:${port} ${body.length}`,
		});
	});

	it("carries a WebSocket of the forward's own page, and refuses another page's", async () => {
		const own = new WebSocket(`ws://127.0.0.1:${here}/socket`, { origin: `http://localhost:${port}` });
		await new Promise((resolve, reject) => own.once("open", resolve).once("error", reject));
		const echoed = new Promise<string>((resolve) => own.once("message", (data: Buffer) => resolve(String(data))));
		own.send("hello");
		assert.equal(await echoed, "hello");
		own.close();

		const other = new WebSocket(`ws://127.0.0.1:${here}/socket`, { origin: "http://elsewhere.example" });
		const status = await new Promise((resolve) =>
			other.once("unexpected-response", (_asked: unknown, got: { readonly statusCode?: number }) =>
				resolve(got.statusCode),
			),
		);
		assert.equal(status, 403);
		other.on("error", () => {});
		other.terminate();
	});
});
