// Detects a locally running system Tailscale client (e.g. Tailscale.app on macOS or tailscaled on Linux)
// so this computer can connect to remote Tailscale Pis directly over the system tailnet without spinning up
// a second embedded Tailscale node on the client.

import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { fields } from "./lines.ts";

const run = promisify(execFile);

const CANDIDATES = [
	"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
	"/opt/homebrew/bin/tailscale",
	"/usr/local/bin/tailscale",
	"/usr/bin/tailscale",
];

const NODE_KEY = /^nodekey:[0-9a-f]{64}$/;

export type SystemTailscaleInfo = {
	readonly nodeKey: string;
	readonly hostname: string;
	readonly dnsName: string | null;
	readonly ipv4: string | null;
	readonly tailnet: string | null;
};

/** Finds an executable `tailscale` CLI on PATH or standard install locations (including macOS Tailscale.app). */
export async function findSystemTailscaleCli(): Promise<string | undefined> {
	const fromPath = (process.env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((folder) => join(folder, "tailscale"));
	for (const candidate of [...fromPath, ...CANDIDATES]) {
		const ok = await access(candidate, constants.X_OK).then(
			() => true,
			() => false,
		);
		if (ok) return candidate;
	}
	return undefined;
}

/** Parses `tailscale status --json [--peers=false]` output; returns `null` unless the local client is `Running`. */
export function parseSystemTailscaleStatus(raw: string): SystemTailscaleInfo | null {
	let parsed: Record<string, unknown>;
	try {
		parsed = fields(JSON.parse(raw));
	} catch {
		return null;
	}
	if (parsed.BackendState !== "Running") return null;
	const self = fields(parsed.Self);
	const nodeKey = typeof self.PublicKey === "string" ? self.PublicKey : "";
	if (!NODE_KEY.test(nodeKey)) return null;
	const tailnetObj = fields(parsed.CurrentTailnet);
	const tailnet = typeof tailnetObj.Name === "string" && tailnetObj.Name !== "" ? tailnetObj.Name : null;
	const magicDns = tailnetObj.MagicDNSEnabled === true;
	const rawDns = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : "";
	const dnsName = magicDns && rawDns !== "" ? rawDns : null;
	const hostname =
		typeof self.HostName === "string" && self.HostName !== "" ? self.HostName : (dnsName ?? "tailscale");
	const ips = Array.isArray(self.TailscaleIPs)
		? self.TailscaleIPs.filter((each): each is string => typeof each === "string")
		: [];
	const ipv4 = ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) ?? null;
	return { nodeKey, hostname, dnsName, ipv4, tailnet };
}

/** Queries the local Tailscale client; returns `null` if Tailscale is not installed, stopped, or signed out. */
export async function detectSystemTailscale(cliOverride?: string): Promise<SystemTailscaleInfo | null> {
	const cli = cliOverride ?? (await findSystemTailscaleCli());
	if (cli === undefined) return null;
	try {
		const { stdout } = await run(cli, ["status", "--json", "--peers=false"], {
			timeout: 4_000,
			maxBuffer: 1024 * 1024,
		});
		return parseSystemTailscaleStatus(stdout);
	} catch {
		return null;
	}
}
