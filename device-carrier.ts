// This device's forward carrier (`ForwardCarriers`, `/v1/server/ports`), as the Radius plugin's (`device-carrier.ts`), on
// the paired computers' links (`gate.ts`): each listens on every forwarded port of its own, so a forward's address is
// that computer's `localhost`, and none is public. Pi Roam's own port is never forwarded.

import { invalid, type Reference, type Watchable } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { Forward, MachineForwards } from "@earendil-works/pi-roam/v1/ports";
import type { ForwardCarrier } from "@earendil-works/pi-roam/v1/server/ports";
import { type DeviceForwardsStore, noForward, type StoredForward } from "./device-forwards.ts";
import { messages } from "./messages.ts";

/** What the carrier works with: the forwards as the ports plugin sees them, the store, Pi Roam's port. */
export type DeviceParts = {
	readonly forwards: Watchable<MachineForwards>;
	readonly store: Reference<typeof DeviceForwardsStore>;
	/** Pi Roam's own port, once it listens. */
	port(): number | undefined;
	/** Whether `port` is forwarded from a paired computer. */
	taken(port: number): boolean;
};

/** This device's carrier over `parts`. */
export function deviceCarrier(parts: DeviceParts): ForwardCarrier {
	const { forwards, store } = parts;
	return {
		kind: ThisDevice.name,
		follow: async (_machine, observer, context) => {
			// Ended with the follow's context, or by its detach.
			const watch = await forwards.watch(context);
			watch.start(async (call, ctx) => observer.advance(call, ctx));
			return { value: watch.value, detach: () => void watch.stop() };
		},
		read: async () => forwards.value,
		open: async (_machine, { port, name, public: open, opened }, context) => {
			if (open === true) throw notPublic();
			if (port === parts.port()) throw ownPort(port);
			if (parts.taken(port)) throw portTaken(port);
			return forwardOf(await store.open({ port, name, opened }, context));
		},
		setPublic: async (_machine, { forward, public: open }) => {
			const found = forwards.value.forwards.find((each) => each.forward === forward);
			if (found === undefined) throw noForward(forward);
			if (open) throw notPublic();
			return found;
		},
		close: async (_machine, forward, context) => {
			await store.close({ forward }, context);
		},
	};
}

/** Stored forward `row` as everyone sees it. */
export function forwardOf(row: StoredForward): Forward {
	return { ...row, public: false, url: `http://localhost:${row.port}`, publicUrl: null };
}

/** The refusal of a public forward. */
export function notPublic() {
	return invalid("args", "always-on: a forward opens on the paired computers only, never publicly", {
		message: messages.message("notPublic"),
	});
}

/** The refusal of Pi Roam's own port. */
function ownPort(port: number) {
	return invalid("args", `always-on: port ${port} is this Pi's own and is never forwarded`, {
		message: messages.message("ownPort", port),
	});
}

/** The refusal of a port another machine's forward has. */
export function portTaken(port: number) {
	return invalid("args", `always-on: port ${port} of another machine is forwarded: close that forward first`, {
		message: messages.message("portTaken", port),
	});
}
