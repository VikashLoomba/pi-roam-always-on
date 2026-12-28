// The plugin on the server: the engine kept running for the server's life, the relay that admits the tunnel's page
// requests, the tailnet HTTPS host admission when Tailscale serving is active, and the thing that shows and changes it all.

import {
	type Caller,
	type Ctx,
	callerKeyOf,
	contribute,
	defineFacet,
	forbidden,
	invalid,
	type PiRoamPrincipal,
	PluginError,
} from "@earendil-works/pi-roam/v1";
import { Http, OwnerAccess, thingServer } from "@earendil-works/pi-roam/v1/server";
import { AlwaysOnKind } from "./contract.ts";
import { Engine, serveEngine } from "./engine.ts";
import { serveAlwaysOnMachine } from "./machine.ts";
import { messages } from "./messages.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { RELAY, verified } from "./relay.ts";

export default defineFacet((host) => {
	serveEngine(host);
	serveAlwaysOnMachine(host, (self) => self.get(Engine, {}).online);
	contribute(host, alwaysOnPlugin.id("links"), (self) => {
		const engine = self.get(Engine, {});
		self.contribute(Http, {
			relays: [{ name: RELAY, verify: ({ headers }) => verified(headers, engine.hashes.value) }],
		});
	});
	contribute(host, alwaysOnPlugin.id("https-host"), (self) => {
		const engine = self.get(Engine, {});
		self.contribute(
			Http,
			self.derive([engine.httpsHost], ([httpsHost]) => ({ hosts: httpsHost === null ? [] : [httpsHost] })),
		);
	});
	thingServer(host, AlwaysOnKind, {
		implement: ({ caller, self }) => {
			const engine = self.get(Engine, {});
			/** `act` for an owner, its refusal in words on the page. */
			const owned =
				<A, R>(act: (args: A, ctx: Ctx<PiRoamPrincipal>) => Promise<R>) =>
				async (args: A, ctx: Ctx<PiRoamPrincipal>): Promise<R> => {
					await ownerOnly(caller, ctx);
					try {
						return await act(args, ctx);
					} catch (error) {
						if (error instanceof PluginError) throw error;
						const text = error instanceof Error ? error.message : String(error);
						throw invalid("args", `always-on: ${text}`, { message: messages.message("failed", text) });
					}
				};
			return {
				computer: () => engine.computer,
				systemTailscale: () => engine.systemTailscale,
				tailscale: () => engine.tailscale,
				shareRelay: () => engine.shareRelay,
				tailscaleHttps: () => engine.tailscaleHttps,
				remotes: () => engine.remotes,
				clients: () => engine.clients,
				setup: () => engine.setup,
				relaySwitch: () => engine.relaySwitch,
				pair: owned((args, ctx) => engine.pair(args, ctx)),
				setOn: owned((args, ctx) => engine.setOn(args, ctx)),
				setShareMachine: owned((args, ctx) => engine.setShareMachine(args, ctx)),
				updateRemote: owned((args, ctx) => engine.updateRemote(args, ctx)),
				remove: owned((args, ctx) => engine.remove(args, ctx)),
				revoke: owned((args, ctx) => engine.revoke(args, ctx)),
				look: owned((args, ctx) => engine.look(args, ctx)),
				trustHost: owned((args, ctx) => engine.trustHost(args, ctx)),
				install: owned((args, ctx) => engine.install(args, ctx)),
				cancelSetup: owned((args, ctx) => engine.cancelSetup(args, ctx)),
				setShareRelay: owned((args, ctx) => engine.setShareRelay(args, ctx)),
				setTailscaleHttps: owned((args, ctx) => engine.setTailscaleHttps(args, ctx)),
				startTailscale: owned((args, ctx) => engine.startTailscale(args, ctx)),
				logoutTailscale: owned((args, ctx) => engine.logoutTailscale(args, ctx)),
				refreshLocalTailscale: owned((args, ctx) => engine.refreshLocalTailscale(args, ctx)),
				switchRemoteRelay: owned((args, ctx) => engine.switchRemoteRelay(args, ctx)),
				cancelSwitch: owned((args, ctx) => engine.cancelSwitch(args, ctx)),
			};
		},
	});
});

/** Refuses anyone but an owner: a pairing gives owner access, and a setup runs as this computer's user. */
async function ownerOnly(caller: Caller, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	if (caller.kind === "person") {
		const access = await ctx.get(OwnerAccess, { callerKey: callerKeyOf(caller) });
		if (access.owner.value) return;
	}
	throw forbidden("always-on: an owner only", { message: messages.message("ownerOnly") });
}
