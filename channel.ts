// A pi-env connection's byte stream to a paired computer, as the Radius plugin's `channel.ts` opens one through Radius:
// here through this Pi's own gateway (`gateway.ts`). It carries exactly the stream `pi-env serve` has on stdio; closing
// the channel ends what the agent started for it. Server only.

import type { Context, FacetHost, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { type Transport, type TransportEvents, WebSocket } from "@earendil-works/pi-roam/v1/server";
import type { Gateway } from "./gateway.ts";
import { messages } from "./messages.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError } from "./problems.ts";

/** The paired computers' agents, as channels reach them. */
export type AgentGateway = Pick<Gateway, "openSocket" | "isOnline">;

/** The paired computers' agents while this Pi shares itself (`sharing.ts`); `undefined` until then. */
export const Agents = alwaysOnPlugin.registry<AgentGateway | undefined, AgentGateway | undefined>("agents", {
	version: 1,
});

/** Serves `Agents` on `host`. */
export function serveAgents(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Agents, { compose: ([first]) => first?.value });
}

/**
 * Opens the channel to the computer of `key` for the pi-env session `token`, its bytes and end to `events`: resolves once
 * its agent paired it and the head went out; rejects with the problem when it can't, or when `context` aborts.
 */
export async function openChannel(
	agents: AgentGateway | undefined,
	key: string,
	token: string,
	events: TransportEvents,
	context: Context,
): Promise<Transport> {
	if (agents === undefined || !agents.isOnline(key)) throw alwaysOnError(messages.message("computerOffline"), "");
	const socket = await agents.openSocket(key, { kind: "ws" }, context.abortSignal);
	socket.on("message", (data: Buffer, binary: boolean) => {
		if (binary) return events.data(data);
		// The agent sends bytes only: text means something else answers on this channel.
		socket.terminate();
		events.end("Something other than pi-env answered on the computer's channel");
	});
	socket.on("close", (code: number) => events.end(`The channel to the computer closed (${code})`));
	socket.send(JSON.stringify({ type: "pi-env", token }));
	return {
		write: (data) => {
			if (socket.readyState === WebSocket.OPEN) socket.send(data);
		},
		close: () => socket.close(1000),
	};
}
