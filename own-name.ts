// This computer's name as others see it, and the plugin's lines in the server's log.

import { hostname } from "node:os";

/** This computer's name, plain enough for a command line. */
export function ownName(): string {
	const name = hostname()
		.replace(/\.(local|lan|home)$/, "")
		.replace(/[^A-Za-z0-9 ._-]/g, "")
		.slice(0, 60);
	return name === "" ? "Computer" : name;
}

/** Says `line` of `name` in the server's log. */
export function log(name: string, line: string): void {
	console.info(`always-on: ${name}: ${line}`);
}
