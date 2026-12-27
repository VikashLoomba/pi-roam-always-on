// The server side of `AlwaysOnMachine` (`pi.environments.machine`):
// - `AgentBridge` registry connecting `Engine`'s `AgentHub` to machine channels
// - `AlwaysOnMachine` (`thingServer`) with keyed persistence of each machine's client key
// - One local Unix relay socket (`AlwaysOnChannels` + `AlwaysOnTargets`) enforcing agent `Work` live
// - `MachineHosts` connector (`alwaysOnConnector` / `connectorWith`)

import { createHash, randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Admission,
	type AdmitSelf,
	allow,
	BACKGROUND_CONTEXT,
	bool,
	type Caller,
	type Context,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	type FolderPath,
	keyed,
	lit,
	method,
	obj,
	type PiRoamPrincipal,
	type Reference,
	SessionId,
	str,
	union,
	until,
	untilAborted,
	type Watchable,
	WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	Connection,
	callerOfPrincipal,
	connectionFetch,
	givesTo,
	placedFolder,
	RemoteExecutionEnv,
	remoteUploadsDir,
	ServerRuntime,
	type Transport,
	type TransportEvents,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	keptTerminals,
	type MachineConnection,
	type MachineConnector,
	type MachineHost,
	MachineHosts,
	type MachinePlatform,
	machineAvailable,
	machineGone,
	machineStatus,
} from "@earendil-works/pi-roam/v1/server/environments";
import { AlwaysOnMachine, type AlwaysOnMachineId, AlwaysOnMachineId as MachineIdSchema } from "./contract.ts";
import { messages } from "./messages.ts";
import { AlwaysOnTarget, AlwaysOnTargets, filesOf } from "./own.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { relayed } from "./relayed.ts";

/** Live bridge from `Engine`'s `AgentHub` to machine channels. */
export type AgentBridgeValue = {
	openStream(clientKey: string, piEnvToken: string, events: TransportEvents, signal?: AbortSignal): Promise<Transport>;
	isOnline(clientKey: string): boolean;
};

export const AgentBridge = alwaysOnPlugin.registry<AgentBridgeValue | undefined, AgentBridgeValue | undefined>(
	"agent-bridge",
	{ version: 1 },
);

/** Keyed store mapping each `AlwaysOnMachine` thing id to its client's tailcat key. */
const MachineFacts = obj({ key: str({ max: 120 }) });
const StoredMachines = alwaysOnPlugin.document("machines", {
	schema: MachineFacts,
	version: 1,
	keyed: true,
	persist: true,
	initial: () => ({ key: "" }),
	checkpointWhen: () => true,
});

const Holder = union([
	obj({ kind: lit("server") }),
	obj({ kind: lit("agent"), workspace: WorkspaceId, session: SessionId }),
]);

/** Server-internal machine store + relay channels. */
export const AlwaysOnChannels = alwaysOnPlugin.local("channels", {
	version: 1,
	params: {},
	members: {
		machines: keyed(MachineFacts),
		setKey: method(obj({ machine: MachineIdSchema, key: str() })),
		clearKey: method(obj({ machine: MachineIdSchema })),
		target: method(obj({ machine: MachineIdSchema, holder: Holder }), AlwaysOnTarget),
		closeMachine: method(obj({ machine: MachineIdSchema })),
		forget: method(obj({ machine: MachineIdSchema })),
	},
});

const AlwaysOnHolder = alwaysOnPlugin.local("holder", {
	version: 1,
	params: { workspace: WorkspaceId, machine: MachineIdSchema, session: SessionId },
	members: { works: bool() },
});

function works(answers: ReturnType<typeof givesTo>["value"], machine: string, caller: Caller): boolean {
	const answer = Object.hasOwn(answers, machine) ? answers[machine] : undefined;
	return answer?.kind === AlwaysOnMachine.name && machineAvailable(caller, answer);
}

const NOT_WORKING: Admission<never> = deny("always-on: not working on this machine", messages.message("notAgent"));
const WORKING: Admission<Record<string, never>> = allow({});

function admitWorking(
	{ workspace, machine }: { readonly workspace: WorkspaceId; readonly machine: AlwaysOnMachineId },
	principal: PiRoamPrincipal,
	self: AdmitSelf,
): Watchable<Admission<Record<string, never>>> {
	const caller = callerOfPrincipal(principal);
	if (caller.kind !== "agent") return constant(NOT_WORKING);
	const answers = givesTo(self, workspace, caller);
	return self.derive([answers], ([now]) => (works(now, machine, caller) ? WORKING : NOT_WORKING));
}

type Ticket = {
	readonly id: string;
	readonly key: string;
	readonly machine: AlwaysOnMachineId;
	readonly clientKey: string;
	readonly work: Reference<typeof AlwaysOnHolder> | undefined;
};

/** Serves `AlwaysOnMachine`, its `MachineHosts` connector, and its worker relay (`AlwaysOnTargets`). */
export function serveAlwaysOnMachine(
	host: FacetHost<PiRoamPrincipal>,
	onlineKeys: (self: Pick<import("@earendil-works/pi-roam/v1").Self, "get">) => Watchable<readonly string[]>,
): void {
	host.serve(AgentBridge, { compose: ([first]) => first?.value });

	host.serve(AlwaysOnHolder, ({ workspace, machine, session }, self) => {
		const caller = { kind: "agent", session } as const;
		const answers = givesTo(self, workspace, caller);
		return { works: self.derive([answers], ([now]) => works(now, machine, caller)) };
	});

	host.serve(AlwaysOnChannels, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		const bridge = self.registry(AgentBridge);
		const stored = self.document(StoredMachines);
		const live = Promise.withResolvers<Ctx<PiRoamPrincipal>>();
		const ticketsById = new Map<string, Ticket>();
		const ticketsByHolder = new Map<string, Ticket>();
		const openSockets = new Map<string, Set<Socket>>();
		const stops = new Map<string, AbortController>();

		const closeHolder = (holderKey: string) => {
			for (const sock of openSockets.get(holderKey) ?? []) sock.destroy();
		};
		const revokeTicket = (ticket: Ticket) => {
			ticketsById.delete(ticket.id);
			ticketsByHolder.delete(ticket.key);
			stops.get(ticket.key)?.abort();
			stops.delete(ticket.key);
			ticket.work?.release();
			closeHolder(ticket.key);
		};

		const relay = self.open(
			async () => {
				const tag = `pi-aop-${createHash("sha256").update(runtime.value.dataDir).digest("hex").slice(0, 8)}`;
				const dir = join(tmpdir(), tag);
				await rm(dir, { recursive: true, force: true });
				await mkdir(dir, { mode: 0o700 });
				const socketPath = join(dir, "relay.sock");
				const server = createServer((client) => serveRelaySocket(client));
				await new Promise<void>((resolve, reject) => {
					server.once("error", reject);
					server.listen(socketPath, () => resolve());
				});
				return { dir, socketPath, server };
			},
			async (opened: { readonly dir: string; readonly socketPath: string; readonly server: Server }) => {
				for (const ticket of [...ticketsByHolder.values()]) revokeTicket(ticket);
				await new Promise<void>((resolve) => opened.server.close(() => resolve()));
				await rm(opened.dir, { recursive: true, force: true });
			},
		);

		const serveRelaySocket = (client: Socket) => {
			let transport: Transport | undefined;
			const opening = new AbortController();
			let head = Buffer.alloc(0);
			const onHead = (chunk: Buffer) => {
				head = Buffer.concat([head, chunk]);
				const end = head.indexOf(0x0a);
				if (end < 0) {
					if (head.length > 200) client.destroy();
					return;
				}
				client.off("data", onHead);
				client.pause();
				const [id = "", token = ""] = head.subarray(0, end).toString("utf8").split(" ");
				const rest = head.subarray(end + 1);
				const ticket = ticketsById.get(id);
				if (ticket === undefined || !/^[0-9a-f]{1,64}$/.test(token)) return void client.end("error stale\n");
				if (ticket.work !== undefined && !ticket.work.works.value) return void client.end("error notAgent\n");
				const current = bridge.value;
				if (current === undefined) return void client.end("error offline\n");

				const group = openSockets.get(ticket.key) ?? new Set<Socket>();
				openSockets.set(ticket.key, group.add(client));
				client.once("close", () => {
					group.delete(client);
					if (group.size === 0) openSockets.delete(ticket.key);
				});

				const events: TransportEvents = {
					data: (data) => {
						if (!client.destroyed) client.write(data);
					},
					log: () => {},
					end: () => {
						if (!client.destroyed) client.end();
					},
				};
				void current
					.openStream(ticket.clientKey, token, events, opening.signal)
					.then((opened) => {
						if (client.destroyed) return void opened.close();
						transport = opened;
						client.write("ok\n");
						if (rest.length > 0) opened.write(rest);
						client.on("data", (data: Buffer) => opened.write(data));
						client.resume();
					})
					.catch(() => {
						if (!client.destroyed) client.end("error connectFailed\n");
					});
			};
			client.on("data", onHead);
			client.on("error", () => client.destroy());
			client.once("close", () => {
				opening.abort();
				void transport?.close();
			});
		};

		const followWork = async (ticket: Ticket, work: Reference<typeof AlwaysOnHolder>, ctx: Context) => {
			try {
				for (;;) {
					await until(work.works, (now) => !now, ctx);
					closeHolder(ticket.key);
					await until(work.works, (now) => now, ctx);
				}
			} catch {}
		};

		self.onLive(async (ctx) => {
			live.resolve(ctx);
			let before = bridge.value;
			try {
				for (;;) {
					before = await until(bridge, (now) => now !== before, ctx);
					for (const key of openSockets.keys()) closeHolder(key);
				}
			} catch {}
			await untilAborted(ctx);
		});

		return {
			machines: stored,
			setKey: async ({ machine, key }, ctx) => {
				await stored.change(
					machine,
					(draft) => {
						draft.key = key;
					},
					ctx,
				);
				return null;
			},
			clearKey: async ({ machine }, ctx) => {
				await stored.retire(machine, ctx);
				return null;
			},
			target: async ({ machine, holder }, ctx) => {
				const found = await stored.get(machine, ctx);
				if (found === undefined || found.key === "") throw new Error(`always-on: no machine ${machine}`);
				const holderKey =
					holder.kind === "server" ? `${machine} server` : `${machine} ${holder.workspace} ${holder.session}`;
				let ticket = ticketsByHolder.get(holderKey);
				if (ticket === undefined) {
					const own = await live.promise;
					const work =
						holder.kind === "server"
							? undefined
							: await own.get(AlwaysOnHolder, { workspace: holder.workspace, machine, session: holder.session });
					ticket = { id: randomBytes(32).toString("hex"), key: holderKey, machine, clientKey: found.key, work };
					ticketsById.set(ticket.id, ticket);
					ticketsByHolder.set(holderKey, ticket);
					if (work !== undefined) {
						const stop = new AbortController();
						stops.set(holderKey, stop);
						void followWork(ticket, work, withAbortSignal(stop.signal, own));
					}
				}
				return { socket: relay.value.socketPath, ticket: ticket.id };
			},
			closeMachine: async ({ machine }) => {
				for (const ticket of ticketsByHolder.values()) if (ticket.machine === machine) closeHolder(ticket.key);
				return null;
			},
			forget: async ({ machine }) => {
				for (const ticket of [...ticketsByHolder.values()]) if (ticket.machine === machine) revokeTicket(ticket);
				return null;
			},
		};
	});

	host.serve(
		AlwaysOnTargets,
		({ workspace, machine }, principal, _admitted, self) => {
			const channels = self.get(AlwaysOnChannels, {});
			const session = principal.kind === "worker" ? principal.session : undefined;
			return {
				target: async (ctx) => {
					if (session === undefined) throw new Error("always-on: no session's agent");
					return channels.target({ machine, holder: { kind: "agent", workspace, session } }, ctx);
				},
			};
		},
		{ admit: admitWorking },
	);

	thingServer(host, AlwaysOnMachine, {
		implement: ({ thing, self }) => {
			const stored = self.get(AlwaysOnChannels, {}).machines.at(thing);
			const keys = onlineKeys(self);
			const key = self.derive([stored], ([facts]) => facts.key);
			const online = self.derive([key, keys], ([k, list]) => k !== "" && list.includes(k));
			const kept = machineStatus(self, thing);
			return {
				status: self.derive([kept, online], ([status, isOnline]) => (isOnline ? status : "unavailable")),
				key: () => key,
				online: () => online,
			};
		},
		making: async ({ thing, input }, ctx) => {
			await (await ctx.get(AlwaysOnChannels, {})).setKey({ machine: thing, key: input.key }, ctx);
		},
		deleted: async (thing, ctx) => {
			await machineGone(thing, ctx);
			const channels = await ctx.get(AlwaysOnChannels, {});
			await channels.forget({ machine: thing }, ctx);
			await channels.clearKey({ machine: thing }, ctx);
		},
	});

	contribute(host, alwaysOnPlugin.id("connector"), (self) => {
		const channels = self.get(AlwaysOnChannels, {});
		self.contribute(
			MachineHosts,
			connectorWith(async (machine, token, events) => {
				const target = await channels.target({ machine, holder: { kind: "server" } }, BACKGROUND_CONTEXT);
				return relayed(target, token, events);
			}),
		);
	});
}

/** Builds a `MachineConnector` backed by `openTransport` (also tested directly via `machineConnectorCases`). */
export function connectorWith(
	openTransport: (
		machine: AlwaysOnMachineId,
		token: string,
		events: TransportEvents,
		signal: AbortSignal,
	) => Promise<Transport>,
): MachineConnector {
	return {
		kind: AlwaysOnMachine.name,
		connect: async (machine, context): Promise<MachineConnection> => {
			const id = machine as AlwaysOnMachineId;
			const connection = new Connection({
				transport: (token, events, signal) => openTransport(id, token, events, signal),
			});
			const env = new RemoteExecutionEnv({ connection, id: filesOf(id), cwd: "/" });
			let platform: MachinePlatform;
			let home: FolderPath;
			let uploads: string;
			try {
				const info = await connection.info(context.abortSignal);
				platform = info.os === "windows" ? "windows" : "posix";
				uploads = remoteUploadsDir(info);
				const placed = await placedFolder(env, info.home, context);
				if (!placed.ok) throw placed.error;
				home = placed.value;
			} catch (error) {
				await connection.close();
				throw error;
			}
			const http = connectionFetch(connection);
			const host: MachineHost = {
				env,
				hidden: [],
				platform,
				home,
				uploads,
				terminals: keptTerminals(connection),
				fetch: http.fetch,
			};
			return {
				host,
				close: () => {
					http.close();
					void connection.close();
				},
			};
		},
	};
}
