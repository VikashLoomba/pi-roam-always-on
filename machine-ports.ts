// The ports the connected computers forward (`MachinePorts`), as this Pi's gate gives them to the paired computers.
// `machine-forwards.ts` contributes them. Server code of this plugin only.

import type { FacetHost, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import type { GateForward } from "./gate.ts";
import { alwaysOnPlugin } from "./plugin.ts";

/** The connected computers' port forwards now. */
export const MachinePorts = alwaysOnPlugin.registry<readonly GateForward[], readonly GateForward[]>("machine-ports", {
	version: 1,
});

const NONE: readonly GateForward[] = [];

/** Serves `MachinePorts` on `host`. */
export function serveMachinePorts(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(MachinePorts, { compose: ([first]) => first?.value ?? NONE });
}
