// Who stands behind a request a paired computer relayed, for the sign-in plugin (`RelayedIdentities`), as the Radius
// plugin names its own (`remote-identities.ts`): the computer its end marked (`remote-mark.ts`), as the machine's owner.
// The sign-in plugin serves its route and holds sign-ins to these identities: one counts only for requests from the
// same computer, and ends when that is revoked (`SignInFlow.revokeIdentity`).
//
// Radius names a person, who signed in there; a paired computer's port is open to each of its programs and users. So
// at the sign-in route, which gives a token to whoever is named, the relay names no one unless the computer's end
// granted it (`page-proxy.ts`).

import type { HttpRequest } from "@earendil-works/pi-roam/v1/server";
import {
	type RelayedIdentity,
	type RelayedIdentitySource,
	SIGN_IN_PREFIX,
	type SignInProvider,
} from "@earendil-works/pi-roam/v1/server/sign-in";
import { messages } from "./messages.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { type MarkedPrincipal, type PairedClient, principalOf, RELAY } from "./remote-mark.ts";

/** The title of the paired computers' sign-ins. Their identity has no route of its own. */
export const RemoteOwnerSignIn = {
	name: alwaysOnPlugin.id("paired-computer"),
	title: messages.message("remoteSignIn"),
	routes: {},
} satisfies SignInProvider;

/** The name of the route that signs a paired computer in, and its address. */
const SIGN_IN_ROUTE = "vikash.always-on";
export const SIGN_IN_PATH = `${SIGN_IN_PREFIX}${SIGN_IN_ROUTE}/`;

/** Where a page signed out goes: its first address, signed out. */
const LEAVE = "/";

/** The relayed identities of the computers let in now (`clients`). */
export function remoteIdentities(clients: () => readonly PairedClient[]): RelayedIdentitySource {
	return {
		relay: RELAY,
		route: SIGN_IN_ROUTE,
		leave: LEAVE,
		joined: async () => {},
		identityOf: (request) => {
			const principal = principalOf(request, clients());
			if (principal === undefined || (signsIn(request) && !principal.granted)) return undefined;
			return identityOf(principal);
		},
	};
}

/** The identity of marked principal `principal`. */
export function identityOf({ key }: Pick<MarkedPrincipal, "key">): RelayedIdentity {
	return { kind: "owner", provider: RemoteOwnerSignIn.name, subject: key };
}

/** Whether `request` asks a sign-in route, under either prefix of the base's; one whose path doesn't decode counts. */
function signsIn({ path }: HttpRequest): boolean {
	try {
		return decodeURIComponent(path).includes("/sign-in/");
	} catch {
		return true;
	}
}
