// The Always-on plugin on the server: the remote Pis this one shows, this Pi shared with the computers let in, their
// machines, sign-ins and port forwards on it, over tailcat or Tailscale. Laid out as the Radius plugin
// (`server.ts`), whose part each file takes where it has one.

import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { type Connection, Http } from "@earendil-works/pi-roam/v1/server";
import { type MachineHost, MachineHosts } from "@earendil-works/pi-roam/v1/server/environments";
import { RelayedIdentities, SignInProviders } from "@earendil-works/pi-roam/v1/server/sign-in";
import { serveAgents } from "./channel.ts";
import { serveCommandPairing } from "./command-pairing.ts";
import { serveCommands } from "./commands.ts";
import { alwaysOnConnector } from "./connector.ts";
import { serveDeviceForwards } from "./device-forwards.ts";
import { serveLinksStore } from "./links-store.ts";
import { serveLocalTailscale } from "./local-tailscale.ts";
import { serveMachine } from "./machine.ts";
import { AlwaysOnChannels, serveChannels } from "./machine-channels.ts";
import { serveMachineForwards } from "./machine-forwards.ts";
import { serveMachinePorts } from "./machine-ports.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { serveRelaySwitch } from "./relay-switch.ts";
import { RemoteOwnerSignIn, remoteIdentities } from "./remote-identities.ts";
import { markRelays } from "./remote-mark.ts";
import { serveRemotes } from "./remotes.ts";
import { serveAlwaysOnKind } from "./remotes-kind.ts";
import { serveSetup } from "./setup.ts";
import { Sharing, serveSharing } from "./sharing.ts";
import { serveStore } from "./store.ts";
import { AlwaysOnSync, serveSync } from "./sync.ts";
import { serveTailcatClient } from "./tailcat-client.ts";
import { serveTailscaleNode, TailscaleNode } from "./tailscale-node.ts";
import { serveTargets } from "./targets.ts";

export default defineFacet((host) => {
	serveLinksStore(host);
	serveTailcatClient(host);
	serveLocalTailscale(host);
	serveTailscaleNode(host);
	serveDeviceForwards(host);
	serveSharing(host);
	serveRemotes(host);
	serveRelaySwitch(host);
	serveSetup(host);
	serveAlwaysOnKind(host);
	serveAgents(host);
	serveMachinePorts(host);
	serveStore(host);
	serveMachine(host);
	serveChannels(host);
	serveTargets(host);
	serveSync(host);
	// Held for the plugin's life: a computer's machine is made though nobody looks.
	contribute(host, alwaysOnPlugin.id("sync-holder"), (object) => {
		object.get(AlwaysOnSync, {});
	});
	// Each machine's connection by its host: made by the connector, read by the machines' forward carrier.
	const connections = new WeakMap<MachineHost, Connection>();
	contribute(host, alwaysOnPlugin.id("connector"), (object) => {
		object.contribute(MachineHosts, alwaysOnConnector(object.get(AlwaysOnChannels, {}), connections));
	});
	contribute(host, alwaysOnPlugin.id("machine-forwards-holder"), (object) =>
		serveMachineForwards(object, connections),
	);
	contribute(host, alwaysOnPlugin.id("remote-holder"), (object) => {
		const sharing = object.get(Sharing, {});
		object.contribute(Http, { relays: markRelays(() => sharing.paired.value.map(({ hash }) => hash)) });
		object.contribute(
			RelayedIdentities,
			remoteIdentities(() => sharing.paired.value),
		);
		object.contribute(SignInProviders, RemoteOwnerSignIn);
	});
	// The host name this Pi answers at while it serves its tailnet directly.
	contribute(host, alwaysOnPlugin.id("https-host"), (object) => {
		const { httpsUrl } = object.get(TailscaleNode, {});
		object.contribute(
			Http,
			object.derive([httpsUrl], ([url]) => ({
				hosts: url?.startsWith("https://") ? [url.slice("https://".length)] : [],
			})),
		);
	});
	serveCommandPairing(host);
	serveCommands(host);
});
