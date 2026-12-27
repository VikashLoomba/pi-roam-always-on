// The plugin's store and what runs from it. The stored rows name a pairing by its token in the Pi's secrets, and a
// client's token by its hash.

import { randomBytes, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
	arr,
	BACKGROUND_CONTEXT,
	bool,
	type Context,
	EpochMs,
	epochNow,
	type FacetHost,
	int,
	method,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	str,
} from "@earendil-works/pi-roam/v1";
import { OneThing, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { AlwaysOnKind, ClientRow, Computer, RemoteRow, Setup } from "./contract.ts";
import { Links, NOTHING_SHOWN, type Shown } from "./links.ts";
import { entryName, hashOf, type Pairing, pairingCode, pairingOf } from "./pairing.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { freePort } from "./remote.ts";

const StoredRemote = obj({
	id: str(),
	name: str(),
	on: bool(),
	/** The port its page opens at here: kept, since a browser's sign-in belongs to it. */
	port: int(),
	/** Its tailcat address's hash: the same computer paired again renews its row. */
	computer: str(),
	secret: str(),
});
const StoredClient = obj({ key: str(), name: str(), hash: str(), addedAt: EpochMs });

const Stored = alwaysOnPlugin.document("links", {
	schema: obj({ remotes: arr(StoredRemote), clients: arr(StoredClient) }),
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ remotes: [], clients: [] }),
});

/** What the thing, the relay and the setup share. Server only; it checks no caller. */
export const Engine = alwaysOnPlugin.local("engine", {
	version: 1,
	params: {},
	members: {
		computer: Computer,
		remotes: arr(RemoteRow),
		clients: arr(ClientRow),
		setup: Setup,
		/** The hashes of the tokens let in. */
		hashes: arr(str()),
		pair: method(obj({ code: str() }), str()),
		setOn: method(obj({ id: str(), on: bool() }), nul()),
		remove: method(obj({ id: str() }), nul()),
		revoke: method(obj({ key: str() }), nul()),
		look: method(obj({ target: str() }), nul()),
		trustHost: method(obj({}), nul()),
		install: method(obj({ pi: opt(str()) }), nul()),
		cancelSetup: method(obj({}), nul()),
	},
});

export function serveEngine(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Engine, (_params, self) => {
		const stored = self.document(Stored);
		const secrets = self.get(Secrets, {});
		const one = self.get(OneThing, { kind: AlwaysOnKind.name });
		const runtime = self.registry(ServerRuntime);
		const shown = self.writable<Shown>(NOTHING_SHOWN);

		const add = async (pairing: Pairing, ctx: Context): Promise<string> => {
			const thing = one.thing.value;
			if (thing === "") throw new Error("the plugin is still starting; try again");
			const computer = hashOf(pairing.address);
			const value = new TextEncoder().encode(pairingCode(pairing));
			const secret = await secrets.put({ thing, value }, ctx);
			const before = stored.value.remotes.find((each) => each.computer === computer);
			// Its own port when it is free here, else any.
			const port = before?.port ?? (await freePort(pairing.port).catch(() => freePort(0)));
			// The app names a Pi by its folder: another Pi's here is never taken.
			const folders = await readdir(dirname(runtime.value.dataDir));
			let name = "";
			await stored.change((draft) => {
				const row = draft.remotes.find((each) => each.computer === computer);
				if (row !== undefined) {
					row.secret = secret;
					row.on = true;
					name = row.name;
					return;
				}
				const base = entryName(pairing.name);
				const taken = new Set(["default", ...folders, ...draft.remotes.map((each) => each.name)]);
				name = base;
				for (let count = 2; taken.has(name); count++) name = `${base}-${count}`;
				draft.remotes.push({ id: randomUUID(), name, on: true, port, computer, secret });
			}, ctx);
			if (before !== undefined) await secrets.remove({ thing, token: before.secret as typeof secret }, ctx);
			return name;
		};

		const letIn = async ({ key, name }: { key: string; name: string }, ctx: Context): Promise<string> => {
			const token = randomBytes(32).toString("base64url");
			await stored.change((draft) => {
				draft.clients = draft.clients.filter((each) => each.key !== key);
				draft.clients.push({ key, name: name.slice(0, 60), hash: hashOf(token), addedAt: epochNow() });
			}, ctx);
			return token;
		};

		const links = self.open(
			async () => {
				const opened = new Links({
					dataDir: runtime.value.dataDir,
					port: () => runtime.value.listening()?.port,
					show: (next) => shown.set(next),
					pairing: ({ secret }) =>
						withSecret(
							secrets,
							{ thing: one.thing.value as Exclude<typeof one.thing.value, "">, token: secret },
							(value) => pairingOf(new TextDecoder().decode(value)),
							BACKGROUND_CONTEXT,
						),
					letIn: (client) => letIn(client, BACKGROUND_CONTEXT),
					add: (pairing) => add(pairing, BACKGROUND_CONTEXT),
				});
				await opened.open();
				return opened;
			},
			(opened) => opened.close(),
		);
		self.on(
			self.derive([stored, one.thing], ([links, thing]) => ({ links, thing })),
			({ value }) => {
				// Without its thing there is no secret to read yet.
				if (value.thing === "") return;
				const remotes = value.links.remotes.filter(({ on }) => on);
				void links.value.apply({
					remotes: remotes.map(({ id, name, port, secret }) => ({ id, name, port, secret })),
					clients: value.links.clients.map(({ key, hash }) => ({ key, hash })),
				});
			},
		);

		return {
			computer: self.derive([shown], ([{ computer }]) => computer),
			setup: self.derive([shown], ([{ setup }]) => setup),
			remotes: self.derive([stored, shown], ([{ remotes }, { links: states }]) =>
				remotes.map(({ id, name, on }) => ({
					id,
					name,
					on,
					link: on ? (states[id] ?? { kind: "connecting" as const }) : { kind: "off" as const },
				})),
			),
			clients: self.derive([stored], ([{ clients }]) =>
				clients.map(({ key, name, addedAt }) => ({ key, name, addedAt })),
			),
			hashes: self.derive([stored], ([{ clients }]) => clients.map(({ hash }) => hash)),
			pair: ({ code }, ctx) => add(pairingOf(code), ctx),
			setOn: async ({ id, on }, ctx) => {
				await stored.change((draft) => {
					const row = draft.remotes.find((each) => each.id === id);
					if (row !== undefined) row.on = on;
				}, ctx);
				return null;
			},
			remove: async ({ id }, ctx) => {
				const row = stored.value.remotes.find((each) => each.id === id);
				await stored.change((draft) => {
					draft.remotes = draft.remotes.filter((each) => each.id !== id);
				}, ctx);
				const thing = one.thing.value;
				if (row !== undefined && thing !== "") await secrets.remove({ thing, token: row.secret as never }, ctx);
				return null;
			},
			revoke: async ({ key }, ctx) => {
				await stored.change((draft) => {
					draft.clients = draft.clients.filter((each) => each.key !== key);
				}, ctx);
				return null;
			},
			look: async ({ target }) => {
				links.value.look(target);
				return null;
			},
			trustHost: async () => {
				await links.value.trustHost();
				return null;
			},
			install: async ({ pi }) => {
				links.value.install(pi);
				return null;
			},
			cancelSetup: async () => {
				links.value.cancelSetup();
				return null;
			},
		};
	});
}
