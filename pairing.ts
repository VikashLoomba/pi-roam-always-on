// What the other computer needs to reach a shared Pi, as one line of text to copy.

import { createHash, timingSafeEqual } from "node:crypto";
import { fields } from "./lines.ts";

export type Pairing = {
	/** tailcat's address of the shared Pi. */
	readonly address: string;
	/** This client's own secret: the gate and the relay ask for it. */
	readonly token: string;
	/** The port the Pi's server listened on when the code was made. */
	readonly port: number;
	/** The computer's name. */
	readonly name: string;
};

const PREFIX = "aop1_";

export function pairingCode(pairing: Pairing): string {
	return PREFIX + Buffer.from(JSON.stringify(pairing)).toString("base64url");
}

/** The pairing in `text`: a code, also with the setup script's `pairing-code` before it or broken over lines. */
export function pairingOf(text: string): Pairing {
	const code = text.replace(/\s+/g, "").replace(/^pairing-code/, "");
	if (!code.startsWith(PREFIX)) throw new Error("not a pairing code");
	let read: unknown;
	try {
		read = JSON.parse(Buffer.from(code.slice(PREFIX.length), "base64url").toString("utf8"));
	} catch {
		throw new Error("the pairing code is cut short");
	}
	const { address, token, port, name } = fields(read);
	if (typeof address !== "string" || !/^tc[\w-]+$/.test(address)) throw new Error("the pairing code has no address");
	if (typeof token !== "string" || !/^[\w-]{40,100}$/.test(token)) throw new Error("the pairing code has no token");
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
		throw new Error("the pairing code has no port");
	return { address, token, port, name: typeof name === "string" ? name.slice(0, 100) : "" };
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
