import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { answerLine } from "../lines.ts";
import { pisIn } from "../links.ts";
import { hashOf, pairingCode, pairingOf, relayOf, tsNodeHostname } from "../pairing.ts";
import { gateAnswer } from "../share.ts";
import { parseSystemTailscaleStatus } from "../system-tailscale.ts";
import { TsNode } from "../ts-helper.ts";

test("Tailscale pairing codes round-trip cleanly alongside backwards-compatible tailcat codes", () => {
	const token = "t".repeat(43);
	const tsPairing = {
		relay: "tailscale" as const,
		address: "100.64.12.34",
		dnsName: "pi-box.tail1234.ts.net",
		token,
		port: 8798,
		name: "Box",
	};
	const code = pairingCode(tsPairing);
	assert.deepEqual(pairingOf(code), tsPairing);
	assert.equal(relayOf(pairingOf(code)), "tailscale");

	// Trailing dot on dnsName is stripped cleanly.
	const dotted = pairingCode({ ...tsPairing, dnsName: "pi-box.tail1234.ts.net." });
	assert.equal(pairingOf(dotted).dnsName, "pi-box.tail1234.ts.net");

	// Tailcat codes still omit relay on wire and default to tailcat.
	const tcPairing = { address: "tcabc_-9", token, port: 8799, name: "Lab" };
	assert.equal(relayOf(pairingOf(pairingCode(tcPairing))), "tailcat");

	// Invalid relay or flag-like address is refused.
	assert.throws(
		() =>
			pairingOf(
				`aop1_${Buffer.from(JSON.stringify({ relay: "wireguard", address: "100.1.2.3", token, port: 80, name: "x" })).toString("base64url")}`,
			),
		/unknown relay/,
	);
	assert.throws(() => pairingOf(pairingCode({ ...tsPairing, address: "--bad" })), /no address/);
	assert.throws(() => pairingOf(pairingCode({ ...tsPairing, dnsName: "bad host name" })), /invalid hostname/);
});

test("parseSystemTailscaleStatus extracts Running local Tailscale identity and rejects stopped/logged-out states", () => {
	const key = `nodekey:${"a".repeat(64)}`;
	const running = parseSystemTailscaleStatus(
		JSON.stringify({
			BackendState: "Running",
			Self: {
				PublicKey: key,
				HostName: "MacBook Pro",
				DNSName: "macbook-pro.tail123.ts.net.",
				TailscaleIPs: ["100.96.1.2", "fd7a:115c:a1e0::1"],
			},
			CurrentTailnet: { Name: "example.github", MagicDNSEnabled: true },
		}),
	);
	assert.deepEqual(running, {
		nodeKey: key,
		hostname: "MacBook Pro",
		dnsName: "macbook-pro.tail123.ts.net",
		ipv4: "100.96.1.2",
		tailnet: "example.github",
	});

	// Without MagicDNS enabled, dnsName stays null while ipv4 and nodeKey still work.
	const noMagic = parseSystemTailscaleStatus(
		JSON.stringify({
			BackendState: "Running",
			Self: {
				PublicKey: key,
				HostName: "MacBook",
				DNSName: "macbook.",
				TailscaleIPs: ["100.96.1.2"],
			},
			CurrentTailnet: { Name: "example.github", MagicDNSEnabled: false },
		}),
	);
	assert.equal(noMagic?.dnsName, null);
	assert.equal(noMagic?.ipv4, "100.96.1.2");
	assert.equal(noMagic?.nodeKey, key);

	// Stopped or NeedsLogin returns null.
	assert.equal(
		parseSystemTailscaleStatus(JSON.stringify({ BackendState: "Stopped", Self: { PublicKey: key } })),
		null,
	);
	assert.equal(parseSystemTailscaleStatus("not json"), null);
});

test("pisIn enriches running Pis with detected plugin and provisioned Tailscale node info", () => {
	const out = [
		"roam installed",
		"pi default running 8798",
		"pi-plugin default 0.6.0 tailscale Running pi-vikash-system",
		"pi legacy running 8799",
		"pi-plugin legacy 0.4.0 - provisioned -",
		"pi other stopped -",
	].join("\n");
	assert.deepEqual(pisIn(out), [
		{
			name: "default",
			running: true,
			port: 8798,
			pluginVersion: "0.6.0",
			pluginRelay: "tailscale",
			tailscaleProvisioned: true,
			tailscaleHost: "pi-vikash-system",
		},
		{
			name: "legacy",
			running: true,
			port: 8799,
			pluginVersion: "0.4.0",
			tailscaleProvisioned: true,
		},
		{ name: "other", running: false, port: null },
	]);
});

test("tsNodeHostname prefixes pi- once and stays DNS-label safe", () => {
	assert.equal(tsNodeHostname("vikash-system"), "pi-vikash-system");
	assert.equal(tsNodeHostname("MacBook-Pro.local"), "pi-macbook-pro");
	assert.equal(tsNodeHostname("pi-server"), "pi-server");
	assert.equal(tsNodeHostname("---"), "pi-always-on");
});

test("gateAnswer handles relay-status, relay-prepare, relay-commit and relay-abort behind token auth", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gate-relay-"));
	const socket = join(dir, "server.sock");
	const server = createServer((client) => answerLine(client, async () => ({ kind: "running" })));
	await new Promise<void>((resolve) => server.listen(socket, resolve));
	const calls: string[] = [];
	const hooks = {
		relayStatus: async () => {
			calls.push("status");
			return { relay: "tailcat" };
		},
		relayPrepare: async (args: Record<string, unknown>) => {
			calls.push(`prepare:${String(args.relay)}`);
			return { status: "needs-login", authUrl: "https://login.tailscale.com/a/test" };
		},
		relayCommit: async (args: Record<string, unknown>) => {
			calls.push(`commit:${String(args.relay)}`);
			return { ok: true };
		},
		relayAbort: async () => {
			calls.push("abort");
			return { ok: true };
		},
	};
	try {
		const hashes = [hashOf("secret")];
		assert.deepEqual(await gateAnswer({ token: "secret", ask: "relay-status" }, hashes, socket, hooks), {
			relay: "tailcat",
		});
		assert.deepEqual(
			await gateAnswer(
				{ token: "secret", ask: "relay-prepare", args: { relay: "tailscale" } },
				hashes,
				socket,
				hooks,
			),
			{ status: "needs-login", authUrl: "https://login.tailscale.com/a/test" },
		);
		assert.deepEqual(
			await gateAnswer(
				{ token: "secret", ask: "relay-commit", args: { relay: "tailscale" } },
				hashes,
				socket,
				hooks,
			),
			{ ok: true },
		);
		assert.deepEqual(await gateAnswer({ token: "secret", ask: "relay-abort" }, hashes, socket, hooks), { ok: true });
		assert.deepEqual(calls, ["status", "prepare:tailscale", "commit:tailscale", "abort"]);

		// Unauthorized token is rejected even with hooks.
		await assert.rejects(
			gateAnswer({ token: "bad", ask: "relay-prepare", args: { relay: "tailscale" } }, hashes, socket, hooks),
			/wrong token/,
		);
		// Missing hooks refuses cleanly.
		await assert.rejects(gateAnswer({ token: "secret", ask: "relay-prepare" }, hashes, socket), /not supported/);
	} finally {
		server.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("TsNode speaks the helper JSON protocol for interactive login, serve, forward and logout", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tsnode-mock-"));
	const script = join(dir, "mock-ts.mjs");
	const mock = join(dir, "mock-ts.sh");
	await writeFile(
		script,
		`import readline from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({ event: "state", state: "NeedsLogin", authUrl: "https://login.tailscale.com/a/mock123" });
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const cmd = JSON.parse(line);
	if (cmd.cmd === "login") {
		send({
			event: "state",
			state: "Running",
			dnsName: "pi-mock.tail999.ts.net",
			ipv4: "100.64.9.9",
			certDomains: ["pi-mock.tail999.ts.net"],
			tailnet: "tail999.ts.net",
			nodeKey: "nodekey:" + "a".repeat(64),
			magicDns: true,
		});
	} else if (cmd.cmd === "serve") {
		send({
			event: "serve",
			httpsUrl: cmd.https ? "https://pi-mock.tail999.ts.net" : "",
			ports: cmd.allowedPeers?.length ? [80, 81, 82, 443] : [443],
		});
	} else if (cmd.cmd === "unserve") {
		send({ event: "serve", ports: [] });
	} else if (cmd.cmd === "forward") {
		send({ event: "forward", id: cmd.id, ok: true });
	} else if (cmd.cmd === "unforward") {
		send({ event: "forward", id: cmd.id, ok: true });
	} else if (cmd.cmd === "logout") {
		send({ event: "logout", ok: true });
	} else if (cmd.cmd === "shutdown") {
		process.exit(0);
	}
});
rl.on("close", () => process.exit(0));
`,
		{ mode: 0o600 },
	);
	await writeFile(mock, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o700 });
	await chmod(mock, 0o700);

	const states: string[] = [];
	const serves: string[] = [];
	const node = new TsNode({
		binary: mock,
		stateDir: join(dir, "state"),
		hostname: "pi-mock",
		log: () => {},
		onState: (st) => states.push(st.state),
		onServe: (sv) => serves.push(sv.httpsUrl ?? "none"),
	});

	try {
		const needs = await node.waitFor((st) => st.state === "NeedsLogin" && st.authUrl !== null, undefined, 5_000);
		assert.equal(needs.authUrl, "https://login.tailscale.com/a/mock123");

		node.login();
		const running = await node.waitFor((st) => st.state === "Running", undefined, 5_000);
		assert.equal(running.ipv4, "100.64.9.9");
		assert.equal(running.dnsName, "pi-mock.tail999.ts.net");
		assert.equal(running.nodeKey, `nodekey:${"a".repeat(64)}`);

		node.serve({
			page: 8799,
			gate: "/tmp/gate.sock",
			agent: "/tmp/agent.sock",
			https: true,
			allowedPeers: [`nodekey:${"b".repeat(64)}`],
		});
		await new Promise((r) => setTimeout(r, 150));
		assert.equal(node.serveStatus.httpsUrl, "https://pi-mock.tail999.ts.net");
		assert.deepEqual(node.serveStatus.ports, [80, 81, 82, 443]);

		await node.forward("rem-1", "100.64.1.2", [{ local: 50001, remote: 80 }]);
		node.unforward("rem-1");

		await node.logout();
		assert.ok(states.includes("NeedsLogin"));
		assert.ok(states.includes("Running"));
		assert.ok(serves.includes("https://pi-mock.tail999.ts.net"));
	} finally {
		await node.close();
		await rm(dir, { recursive: true, force: true });
	}
});
