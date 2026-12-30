// What the other computer needs to reach a shared Pi, as one line of text to copy.

import { createHash, timingSafeEqual } from "node:crypto";
import { fields } from "./lines.ts";
import { messages } from "./messages.ts";
import { alwaysOnError } from "./problems.ts";

export type RelayKind = "tailcat" | "tailscale";

export type Pairing = {
	/** Transport relay: `"tailcat"` (default when omitted in older codes) or `"tailscale"`. */
	readonly relay?: RelayKind;
	/** tailcat address (`tc...`) or Tailscale IP (`100.x.y.z` / IPv6). */
	readonly address: string;
	/** Optional Tailscale MagicDNS hostname (`pi-box.tail123.ts.net`) for direct HTTPS access. */
	readonly dnsName?: string;
	/** This client's own secret: the gate, the relay and the gateway ask for it. */
	readonly token: string;
	/** The port the Pi's server listened on when the code was made. */
	readonly port: number;
	/** The computer's name. */
	readonly name: string;
};

const PREFIX = "aop1_";

export function relayOf(pairing: Pick<Pairing, "relay">): RelayKind {
	return pairing.relay === "tailscale" ? "tailscale" : "tailcat";
}

export function pairingCode(pairing: Pairing): string {
	const relay = relayOf(pairing);
	const wire: Record<string, unknown> = {
		...(relay === "tailscale" ? { relay } : {}),
		address: pairing.address,
		...(pairing.dnsName ? { dnsName: pairing.dnsName } : {}),
		token: pairing.token,
		port: pairing.port,
		name: pairing.name,
	};
	return PREFIX + Buffer.from(JSON.stringify(wire)).toString("base64url");
}

/** The pairing in `text`: a code, also with the setup script's `pairing-code` before it or broken over lines. */
export function pairingOf(text: string): Pairing {
	const code = text.replace(/\s+/g, "").replace(/^pairing-code/, "");
	if (!code.startsWith(PREFIX)) throw badCode("not a pairing code");
	let read: unknown;
	try {
		read = JSON.parse(Buffer.from(code.slice(PREFIX.length), "base64url").toString("utf8"));
	} catch {
		throw badCode("the pairing code is cut short");
	}
	const { relay: rawRelay, address, dnsName: rawDns, token, port, name } = fields(read);
	if (rawRelay !== undefined && rawRelay !== "tailcat" && rawRelay !== "tailscale") {
		throw badCode("the pairing code has an unknown relay");
	}
	const relay: RelayKind = rawRelay === "tailscale" ? "tailscale" : "tailcat";
	if (typeof address !== "string" || !validAddress(relay, address)) {
		throw badCode("the pairing code has no address");
	}
	if (typeof token !== "string" || !/^[\w-]{40,100}$/.test(token)) throw badCode("the pairing code has no token");
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
		throw badCode("the pairing code has no port");
	const dnsName = typeof rawDns === "string" && rawDns !== "" ? rawDns.replace(/\.$/, "") : undefined;
	if (dnsName !== undefined && !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(dnsName)) {
		throw badCode("the pairing code has an invalid hostname");
	}
	return {
		...(relay === "tailscale" ? { relay } : {}),
		address,
		...(dnsName === undefined ? {} : { dnsName }),
		token,
		port,
		name: typeof name === "string" ? name.slice(0, 100) : "",
	};
}

/** The refusal of a pairing code, with what is wrong with it. */
function badCode(details: string): Error {
	return alwaysOnError(messages.message("badCode"), details);
}

function validAddress(relay: RelayKind, address: string): boolean {
	if (relay === "tailcat") return /^tc[\w-]+$/.test(address);
	// Tailscale IPv4, IPv6, or MagicDNS hostname; never an option flag or whitespace.
	return /^[0-9A-Za-z][0-9A-Za-z.:-]{1,252}$/.test(address) && !address.startsWith("-");
}

/** What the sharing side keeps of a token. */
export function hashOf(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** Whether `token` is one of `hashes`' tokens. */
export function known(token: string, hashes: readonly string[]): boolean {
	const given = Buffer.from(hashOf(token));
	return hashes.map((hash) => timingSafeEqual(given, Buffer.from(hash))).includes(true);
}

/** `name` as a Pi's name (`pi-roam --pi` takes it): lowercase letters, digits and dashes. */
export function entryName(name: string): string {
	const plain = name
		.toLowerCase()
		.replace(/\.(local|lan|home)$/, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 30)
		.replace(/-+$/, "");
	return plain === "" ? "always-on" : plain;
}

/** A default Tailscale hostname for this Pi (`pi-<host>`), distinct from the computer's own Tailscale node. */
export function tsNodeHostname(name: string): string {
	const base = entryName(name);
	const prefixed = base.startsWith("pi-") ? base : `pi-${base}`;
	return prefixed.slice(0, 63).replace(/-+$/, "") || "pi-always-on";
}
