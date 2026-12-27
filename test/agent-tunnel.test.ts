// Pure/protocol tests for the reverse `pi-env` tunnel: client key+token auth, offline/revoke teardown, and Pi Roam's
// `machineConnectorCases` contract kit against `connectorWith` over a real `AgentHub` ↔ `AgentClient` ↔ `pi-env`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { piEnvDaemons } from "@earendil-works/pi-roam/v1/server";
import { ids, machineConnectorCases } from "@earendil-works/pi-roam/v1/testing";
import { AgentClient, AgentHub, type AgentPresence } from "../agent-tunnel.ts";
import { AlwaysOnMachine } from "../contract.ts";
import { connectorWith } from "../machine.ts";
import { hashOf } from "../pairing.ts";

const KEY_A = `nodekey:${"a".repeat(64)}`;
const KEY_B = `nodekey:${"b".repeat(64)}`;
const TOKEN_A = "a".repeat(43);
const TOKEN_B = "b".repeat(43);

describe("AgentHub and AgentClient", () => {
	it("binds tokens per client key and tears down on revoke", async (t) => {
		const online = Promise.withResolvers<AgentPresence>();
		const offline = Promise.withResolvers<AgentPresence>();
		const hub = await AgentHub.open({
			listen: { host: "127.0.0.1", port: 0 },
			clients: [
				{ key: KEY_A, hash: hashOf(TOKEN_A) },
				{ key: KEY_B, hash: hashOf(TOKEN_B) },
			],
			onPresence: (key, presence) => {
				if (key === KEY_A && presence.online) online.resolve(presence);
				if (key === KEY_A && !presence.online) offline.resolve(presence);
			},
		});
		t.after(() => hub.close());

		await assert.rejects(
			hub.openStream(KEY_A, "deadbeef", { data: () => {}, log: () => {}, end: () => {} }),
			/offline/,
		);

		// Client A's token cannot authenticate as client B.
		const rejected = Promise.withResolvers<void>();
		const bad = new AgentClient({
			target: hub.address(),
			token: TOKEN_A,
			key: KEY_B,
			name: "Imposter",
			daemon: piEnvDaemons().local,
			changed: (state) => {
				if (state === "failed") rejected.resolve();
			},
		});
		t.after(() => bad.close());
		await rejected.promise;
		assert.equal(hub.isOnline(KEY_B), false);

		const good = new AgentClient({
			target: hub.address(),
			token: TOKEN_A,
			key: KEY_A,
			name: "MacBook",
			daemon: piEnvDaemons().local,
		});
		t.after(() => good.close());
		assert.deepEqual(await online.promise, { online: true, name: "MacBook" });

		hub.setClients([]);
		assert.deepEqual(await offline.promise, { online: false });
		assert.equal(hub.isOnline(KEY_A), false);
	});
});

machineConnectorCases("vikash.always-on", async (t) => {
	const daemon = piEnvDaemons().local;
	assert.ok(daemon !== undefined, "local pi-env daemon is required");
	const online = Promise.withResolvers<void>();
	const hub = await AgentHub.open({
		listen: { host: "127.0.0.1", port: 0 },
		clients: [{ key: KEY_A, hash: hashOf(TOKEN_A) }],
		onPresence: (key, presence) => {
			if (key === KEY_A && presence.online) online.resolve();
		},
	});
	t.after(() => hub.close());
	const client = new AgentClient({ target: hub.address(), token: TOKEN_A, key: KEY_A, name: "MacBook", daemon });
	t.after(() => client.close());
	await online.promise;
	return {
		connector: connectorWith((_machine, token, events, signal) => hub.openStream(KEY_A, token, events, signal)),
		machine: ids.thing("m1", AlwaysOnMachine),
	};
});
