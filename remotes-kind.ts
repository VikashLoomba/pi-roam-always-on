// The one always-on thing on the server (`AlwaysOnKind`): it shows how the plugin's objects stand and passes on what an
// owner asks of them. Each method is an owner's only: a pairing gives owner access, and a setup runs ssh as this
// computer's user.

import {
	type Caller,
	type Ctx,
	callerKeyOf,
	type FacetHost,
	forbidden,
	isChordError,
	type PiRoamPrincipal,
	PluginError,
} from "@earendil-works/pi-roam/v1";
import { OwnerAccess, thingServer } from "@earendil-works/pi-roam/v1/server";
import { AlwaysOnKind, type RemoteRow, type SystemTailscale } from "./contract.ts";
import { LinksStore } from "./links-store.ts";
import { LocalTailscale } from "./local-tailscale.ts";
import { messages } from "./messages.ts";
import { alwaysOnError } from "./problems.ts";
import { RelaySwitcher } from "./relay-switch.ts";
import { Remotes } from "./remotes.ts";
import { RemoteSetup } from "./setup.ts";
import { Sharing } from "./sharing.ts";
import { AlwaysOnSync } from "./sync.ts";
import { setupCommand, TailcatClient } from "./tailcat-client.ts";
import { TailscaleNode } from "./tailscale-node.ts";

/** Serves the always-on kind on `host`. */
export function serveAlwaysOnKind(host: FacetHost<PiRoamPrincipal>): void {
	thingServer(host, AlwaysOnKind, {
		implement: ({ caller, self }) => {
			const store = self.get(LinksStore, {});
			const remotes = self.get(Remotes, {});
			const sharing = self.get(Sharing, {});
			const tailcat = self.get(TailcatClient, {});
			const tailscale = self.get(TailscaleNode, {});
			const local = self.get(LocalTailscale, {});
			const setup = self.get(RemoteSetup, {});
			const sync = self.get(AlwaysOnSync, {});
			const relaySwitch = self.get(RelaySwitcher, {});
			/** `act` for an owner, its refusal in words on the page. */
			const owned =
				<A, R>(act: (args: A, ctx: Ctx<PiRoamPrincipal>) => Promise<R>) =>
				async (args: A, ctx: Ctx<PiRoamPrincipal>): Promise<R> => {
					await ownerOnly(caller, ctx);
					try {
						return await act(args, ctx);
					} catch (error) {
						// A refusal in words already: the plugin's own, or Pi's.
						if (error instanceof PluginError || isChordError(error)) throw error;
						const text = error instanceof Error ? error.message : String(error);
						throw alwaysOnError(messages.message("failed", text), text);
					}
				};
			return {
				computer: () => tailcat.computer,
				systemTailscale: () =>
					self.derive(
						[local.node],
						([node]): SystemTailscale =>
							node === null
								? { kind: "unavailable" }
								: { kind: "running", ...node, command: setupCommand(node.nodeKey, "tailscale") },
					),
				tailscale: () => tailscale.status,
				shareRelay: () => store.shareRelay,
				tailscaleHttps: () => store.tailscaleHttps,
				remotes: () =>
					self.derive(
						[store.remotes, remotes.links, remotes.machineLinks, remotes.versions],
						([kept, links, machineLinks, versions]) =>
							kept.map(
								({ id, name, on, relay, tsMode, httpsUrl, shareMachine }): RemoteRow => ({
									id,
									name,
									on,
									relay,
									...(tsMode === null ? {} : { tsMode }),
									httpsUrl,
									link: on ? (links[id] ?? { kind: "connecting" }) : { kind: "off" },
									shareMachine,
									machineLink: on && shareMachine ? (machineLinks[id] ?? "connecting") : "off",
									serverVersion: on ? (versions[id] ?? null) : null,
								}),
							),
					),
				clients: () =>
					self.derive([store.clients, sharing.online], ([clients, online]) =>
						clients.map(({ key, name, addedAt }) => ({
							key,
							name,
							addedAt,
							online: online.some((each) => each.key === key),
						})),
					),
				deletedMachines: () => sync.deleted,
				setup: () => setup.now,
				relaySwitch: () => relaySwitch.now,
				pair: owned(({ code }, ctx) => remotes.pair({ code }, ctx)),
				setOn: owned((args, ctx) => store.setOn(args, ctx)),
				setShareMachine: owned((args, ctx) => store.setShareMachine(args, ctx)),
				updateRemote: owned((args, ctx) => remotes.update(args, ctx)),
				remove: owned((args, ctx) => store.remove(args, ctx)),
				revoke: owned(async (args, ctx) => {
					await store.revoke(args, ctx);
					await sharing.endSignIns(args, ctx);
					return null;
				}),
				addMachine: owned((args, ctx) => sync.add(args, ctx)),
				look: owned((args, ctx) => setup.look(args, ctx)),
				trustHost: owned((args, ctx) => setup.trustHost(args, ctx)),
				install: owned(({ pi, relay }, ctx) => setup.install({ pi: pi ?? null, relay: relay ?? "tailcat" }, ctx)),
				cancelSetup: owned((args, ctx) => setup.cancel(args, ctx)),
				setShareRelay: owned((args, ctx) => store.setShareRelay(args, ctx)),
				setTailscaleHttps: owned((args, ctx) => store.setTailscaleHttps(args, ctx)),
				startTailscale: owned(async ({ hostname }, ctx) => {
					const wanted = plainHostname(hostname ?? "");
					if (wanted !== "") {
						await store.setTailscaleHostname({ hostname: wanted }, ctx);
						await tailscale.rename({ hostname: wanted }, ctx);
					}
					return tailscale.use({ by: "owner", on: true }, ctx);
				}),
				logoutTailscale: owned(async (_args, ctx) => {
					await remotes.leaveNode({}, ctx);
					return tailscale.logout({}, ctx);
				}),
				refreshLocalTailscale: owned(async (_args, ctx) => {
					await local.refresh({}, ctx);
					return null;
				}),
				switchRemoteRelay: owned((args, ctx) => relaySwitch.start(args, ctx)),
				cancelSwitch: owned((args, ctx) => relaySwitch.cancel(args, ctx)),
			};
		},
	});
}

/** Refuses anyone but an owner. */
async function ownerOnly(caller: Caller, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	if (caller.kind === "person") {
		const access = await ctx.get(OwnerAccess, { callerKey: callerKeyOf(caller) });
		if (access.owner.value) return;
	}
	throw forbidden("always-on: an owner only", { message: messages.message("ownerOnly") });
}

/** `text` as a node's hostname: lowercase letters, digits and dashes; `""` when nothing is left. */
function plainHostname(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 63);
}
