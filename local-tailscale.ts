// The Tailscale client this computer already runs (`LocalTailscale`), as its own LocalAPI says and tells its changes
// (system-tailscale.ts). Server code of this plugin only.

import { setTimeout as sleep } from "node:timers/promises";
import {
	type FacetHost,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { alwaysOnPlugin } from "./plugin.ts";
import { detectSystemTailscale, watchSystemTailscale } from "./system-tailscale.ts";

/** This computer's Tailscale client while it runs: its node. */
export const LocalNode = obj({
	nodeKey: str(),
	hostname: str(),
	dnsName: union([str(), nul()]),
	ipv4: union([str(), nul()]),
	tailnet: union([str(), nul()]),
});

/** This computer's Tailscale client while it runs (see `LocalNode`). */
export type LocalNode = Static<typeof LocalNode>;

/** The Tailscale client running here (`null`: none), and `refresh`, which asks it now. */
export const LocalTailscale = alwaysOnPlugin.local("local-tailscale", {
	version: 1,
	params: {},
	members: { node: union([LocalNode, nul()]), refresh: method(obj({}), union([LocalNode, nul()])) },
});

/** How long the first look may keep the page waiting: it answers in milliseconds, or there is no client. */
const FIRST_MS = 2_500;

/** Serves `LocalTailscale` on `host`. */
export function serveLocalTailscale(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(LocalTailscale, (_params, self) => {
		const node = self.writable<LocalNode | null>(null);
		const take = (found: LocalNode | null) => {
			if (JSON.stringify(found) !== JSON.stringify(node.value)) node.set(found === null ? null : { ...found });
			return node.value;
		};
		// Before the object goes live, so the page never shows a client that runs as missing.
		self.open(
			async (context) => {
				const looked = detectSystemTailscale().then(take);
				await Promise.race([looked, sleep(FIRST_MS, undefined, { signal: context.abortSignal })]).catch(() => {});
			},
			() => {},
		);
		self.onLive(async (ctx) => {
			const { abortSignal = new AbortController().signal } = ctx;
			await watchSystemTailscale((found) => void (abortSignal.aborted || take(found)), abortSignal);
		});
		return {
			node: self.derive([node], ([now]) => now),
			refresh: async () => take(await detectSystemTailscale()),
		};
	});
}
