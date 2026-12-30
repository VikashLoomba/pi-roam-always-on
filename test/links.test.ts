import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttp } from "node:http";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gateAnswer } from "../gate.ts";
import { answerLine } from "../lines.ts";
import { closeProxy, openProxy, SignInGrants } from "../page-proxy.ts";
import { entryName, hashOf, known, pairingCode, pairingOf } from "../pairing.ts";
import { PLUGIN_VERSION } from "../plugin.ts";
import { localLink, localStatus } from "../remote.ts";
import { verified } from "../remote-mark.ts";
import { Share } from "../share.ts";
import { parseRemoteInspection, shownLine, sshProblemOf, targetOf } from "../ssh.ts";

test("the remote's pids never reach this computer", () => {
	const status = localStatus({ kind: "running", pid: 8, workers: [41, 42], port: 8799, host: "0.0.0.0" }, 999, 8899);
	assert.deepEqual(status, { kind: "running", pid: 999, workers: [], port: 8899, host: "127.0.0.1" });
	assert.throws(() => localStatus({ kind: "invalid" }, 999, 8899));
});

test("an owner link opens at the local port", () => {
	const answer = { kind: "answer", value: "http://127.0.0.1:8799/_pi-roam/sign-in/owner/#abc" };
	assert.deepEqual(localLink(answer, 8899), {
		kind: "answer",
		value: "http://127.0.0.1:8899/_pi-roam/sign-in/owner/#abc",
	});
});

test("the gate authenticates the client token, answers version, and forwards server.sock commands", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gate-"));
	const socket = join(dir, "server.sock");
	const asked: unknown[] = [];
	const server = createServer((client) =>
		answerLine(client, async (request) => {
			asked.push(request);
			return { kind: "running" };
		}),
	);
	await new Promise<void>((resolve) => server.listen(socket, resolve));
	try {
		assert.deepEqual(await gateAnswer({ token: "right", ask: "status" }, [hashOf("right")], socket), {
			kind: "running",
		});
		assert.deepEqual(await gateAnswer({ token: "right", ask: "version" }, [hashOf("right")], socket), {
			version: PLUGIN_VERSION,
		});
		assert.deepEqual(
			await gateAnswer(
				{ token: "right", ask: "plugin-update", args: { source: "git:x" } },
				[hashOf("right")],
				socket,
			),
			{ kind: "running" },
		);
		await assert.rejects(gateAnswer({ token: "wrong", ask: "owner-link" }, [hashOf("right")], socket), /wrong token/);
		await assert.rejects(gateAnswer({ ask: "status" }, [hashOf("right")], socket), /wrong token/);
		await assert.rejects(gateAnswer({ token: "right" }, [hashOf("right")], socket), /invalid request/);
		assert.deepEqual(asked, [
			{ kind: "status" },
			{ kind: "command", name: "plugin-update", args: { source: "git:x" } },
		]);
	} finally {
		server.close();
		await rm(dir, { recursive: true });
	}
});

test("PLUGIN_VERSION matches plugin.json", async () => {
	const manifest = JSON.parse(await readFile(new URL("../plugin.json", import.meta.url), "utf8"));
	assert.equal(PLUGIN_VERSION, manifest.version);
});

test("sharing with nobody named is refused: tailcat would let everyone in", async () => {
	const options = { dataDir: "/nonexistent", port: 1, clients: [], gateSocket: "", tailcat: "", log: () => {} };
	await assert.rejects(Share.open(options), /no client/);
});

test("a pairing code survives copying, and nothing else passes for one", () => {
	const pairing = { address: "tcabc_-9", token: "t".repeat(43), port: 8799, name: "Büro" };
	const code = pairingCode(pairing);
	assert.deepEqual(pairingOf(`pairing-code ${code.slice(0, 30)}\n  ${code.slice(30)}\n`), pairing);
	assert.throws(() => pairingOf("hello"), /not a pairing code/);
	assert.throws(() => pairingOf(code.slice(0, 40)), /cut short/);
	assert.throws(() => pairingOf(pairingCode({ ...pairing, address: "--key=/etc/passwd" })), /no address/);
});

test("a revoked token is not known", () => {
	assert.equal(known("a", [hashOf("b"), hashOf("a")]), true);
	assert.equal(known("a", [hashOf("b")]), false);
	assert.equal(known("a", []), false);
});

test("a computer's name becomes a Pi's", () => {
	assert.equal(entryName("Vik's Server.local"), "vik-s-server");
	assert.equal(entryName("---"), "always-on");
});

test("an ssh target is never an option or a shell's text", () => {
	assert.deepEqual(targetOf(" me@box.example.com:2222 "), { user: "me", host: "box.example.com", port: 2222 });
	assert.deepEqual(targetOf("box"), { user: undefined, host: "box", port: undefined });
	for (const bad of ["-oProxyCommand=x", "a b", "me@-x", "box;id", "box:99999", ""])
		assert.throws(() => targetOf(bad), /badTarget/, bad);
});

test("what ssh reports is said in plain words, its own as the details", () => {
	const said = (text: string) => sshProblemOf(new Error(text));
	const denied = "me@box: Permission denied (publickey,password).";
	assert.deepEqual(said(denied).message.params, ["publickey, password"]);
	assert.equal(said(denied).details, denied);
	for (const [text, key] of [
		["ssh: Could not resolve hostname box: Name or service not known", "noSuchHost"],
		["ssh: connect to host box port 22: Connection refused", "sshRefused"],
		["ssh: connect to host box port 22: Connection timed out", "sshTimedOut"],
		["ssh: no pi-env daemon for freebsd-x64 here", "noDaemon"],
		["something else", "sshFailed"],
	] as const)
		assert.equal(said(text).message.key, key, text);
});

test("what the setup says is shown without its secrets", () => {
	assert.equal(shownLine("\u001b[32mok\u001b[0m http://127.0.0.1:8799/x/#secret"), "ok (link)");
	assert.equal(shownLine("pairing-code aop1_abc"), "pairing-code (code)");
});

test("remote SSH inspection parses Pis cleanly", () => {
	assert.deepEqual(parseRemoteInspection("ROAM installed\nPI default running 8799\nPI old stopped -\nnoise\n"), {
		installed: true,
		pis: [
			{ name: "default", running: true, port: 8799 },
			{ name: "old", running: false, port: null },
		],
	});
	assert.deepEqual(parseRemoteInspection("ROAM missing\n"), { installed: false, pis: [] });
});

test("the proxy marks requests for the relay, and drops marks and hosts that aren't its own", async () => {
	const token = "t".repeat(43);
	const seen: Headers[] = [];
	const pi = createHttp((request, response) => {
		seen.push(new Headers(request.headers as Record<string, string>));
		response.end("page");
	});
	pi.on("upgrade", (request, socket) => {
		seen.push(new Headers(request.headers as Record<string, string>));
		socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\nhi");
	});
	await new Promise<void>((resolve) => pi.listen(0, "127.0.0.1", resolve));
	const tunnel = (pi.address() as AddressInfo).port;
	const spare = createServer();
	await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
	const { port } = spare.address() as AddressInfo;
	await new Promise((resolve) => spare.close(resolve));
	const proxy = await openProxy({ port, tunnel, token, remotePort: () => 8799, grants: new SignInGrants(port) });
	try {
		const send = (head: string) =>
			new Promise<string>((resolve, reject) => {
				let text = "";
				const socket = connect(port, "127.0.0.1", () => socket.write(head));
				socket.on("data", (data) => {
					text += data;
				});
				socket.once("error", reject);
				socket.once("close", () => resolve(text));
			});
		const answer = await fetch(`http://127.0.0.1:${port}/`, { headers: { "x-always-on-token": "forged" } });
		assert.equal(await answer.text(), "page");
		const upgrade = `Host: localhost:${port}\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n`;
		assert.match(await send(`GET /ws HTTP/1.1\r\n${upgrade}`), /101[\s\S]*hi$/);
		assert.match(await send("GET / HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n"), /403/);
		// An address that is none ends its own request only.
		assert.match(await send(`GET // HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`), /page/);
		assert.equal(seen.length, 3);
		for (const [at, name] of ["127.0.0.1", "localhost"].entries()) {
			const headers = seen[at] as Headers;
			assert.equal(headers.get("host"), "127.0.0.1:8799");
			assert.deepEqual(verified(headers, [hashOf(token)]), { origin: `http://${name}:${port}` });
			assert.equal(verified(headers, [hashOf("other")]), undefined);
		}
	} finally {
		closeProxy(proxy);
		pi.closeAllConnections();
		pi.close();
	}
});
