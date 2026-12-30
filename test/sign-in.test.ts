// Signing in as a paired computer, through its own proxy to a whole Pi: who gets in, and whose sign-in counts where.

import assert from "node:assert/strict";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { AlwaysOnKind } from "../contract.ts";
import { closeProxy, openProxy, SignInGrants } from "../page-proxy.ts";
import { freePort } from "../remote.ts";
import { SIGN_IN_PATH } from "../remote-identities.ts";
import { openPairedPi, type PairedPi } from "./paired-pi.ts";

type Computer = { readonly key: string; readonly origin: string; readonly grants: SignInGrants };

describe("signing in as a paired computer", () => {
	let pi: PairedPi;
	const proxies: Server[] = [];

	before(async () => {
		pi = await openPairedPi();
	});
	after(async () => {
		for (const proxy of proxies) closeProxy(proxy);
		await pi?.close();
	});

	async function computer(digit: string, signal: AbortSignal): Promise<Computer> {
		const key = `nodekey:${digit.repeat(64)}`;
		const token = await pi.pair(key, signal);
		const port = await freePort(0);
		const grants = new SignInGrants(port);
		const { port: tunnel } = pi.server;
		proxies.push(await openProxy({ port, tunnel, token, remotePort: () => tunnel, grants }));
		return { key, origin: `http://127.0.0.1:${port}`, grants };
	}

	/** Posts `token` to `path` as the desktop app posts an owner link's (`PageSignIn.swift`). */
	const post = (origin: string, path: string, token: string, headers: Record<string, string> = {}) =>
		fetch(`${origin}${path}`, {
			method: "POST",
			headers: { origin, "content-type": "application/json", ...headers },
			body: JSON.stringify({ token }),
		});

	/** Signs in as the desktop app does, which takes no link but an owner link's (`CommandChannel.swift`). */
	async function signIn({ origin, grants }: Computer): Promise<string> {
		const link = new URL(grants.link());
		assert.equal(link.origin, origin);
		assert.equal(link.pathname, "/_pi-roam/sign-in/owner/");
		const grant = link.hash.slice(1);
		const answer = await post(origin, link.pathname, grant);
		assert.equal(answer.status, 200);
		assert.equal((await post(origin, link.pathname, grant)).status, 403, "a grant is used once");
		return ((await answer.json()) as { token: string }).token;
	}

	/** Signs `token` out at `origin`: 200 where it counted, 401 where it is no one's. */
	const signOut = (origin: string, token: string) =>
		fetch(`${origin}/_pi-roam/sign-out`, { method: "POST", headers: { origin, authorization: `Bearer ${token}` } });

	it("signs in only what was given a grant", async (t) => {
		const { origin, grants } = await computer("4", t.signal);
		// Any other program that reaches the port, whatever way it spells the address or marks itself.
		const marks = { "x-always-on-identity": "granted", authorization: "Bearer none" };
		const spelled = [SIGN_IN_PATH, SIGN_IN_PATH.replace("_pi-roam", "_p4"), SIGN_IN_PATH.replace(".", "%2E")];
		for (const path of [...spelled, "/_pi-roam/sign-in/owner/"])
			assert.equal((await post(origin, path, "guess", marks)).status, 403, path);
		for (const path of spelled) assert.equal((await fetch(`${origin}${path}`)).status, 403, path);
		const dropped = new URL(grants.link());
		grants.link();
		const late = await post(origin, dropped.pathname, dropped.hash.slice(1));
		assert.equal(late.status, 403, "a fresh link drops the previous");
	});

	it("counts a sign-in only on its own computer, and ends it when that is revoked", async (t) => {
		const ctx = withAbortSignal(t.signal, BACKGROUND_CONTEXT);
		const one = await computer("5", t.signal);
		const two = await computer("6", t.signal);
		const direct = `http://127.0.0.1:${pi.server.port}`;

		const first = await signIn(one);
		assert.equal((await signOut(two.origin, first)).status, 401);
		const left = await signOut(one.origin, first);
		assert.equal(left.status, 200);
		assert.deepEqual(await left.json(), { leave: "/" });

		const second = await signIn(one);
		const { pi: workspace } = await thingsStore(pi.server.host, ctx);
		const thing = await pi.server.host.root(
			async (sctx) => (await sctx.get(OneThing, { kind: AlwaysOnKind.name })).thing.value,
			ctx,
		);
		await (await pi.server.client(pi.me, ctx)).root(async (cctx) => {
			const remotes = await cctx.get(AlwaysOnKind.contract, { workspace, thing: thing as never });
			await remotes.revoke!({ key: one.key }, cctx);
		}, ctx);
		// Ended on the Pi itself, not only behind the link.
		assert.equal((await signOut(direct, second)).status, 401);
	});
});
