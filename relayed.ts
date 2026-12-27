// A pi-env connection's byte stream through the server's local relay, for the server's own connections and a session
// worker's alike. Imports only Node and types, so both server and worker facets share it cleanly.

import { connect } from "node:net";
import type { Transport, TransportEvents } from "@earendil-works/pi-roam/v1/worker";
import type { AlwaysOnTarget } from "./own.ts";

/** A byte stream to the client computer through the server's relay at `target`, for pi-env session `token`. */
export function relayed(target: AlwaysOnTarget, token: string, events: TransportEvents): Promise<Transport> {
	return new Promise((resolve, reject) => {
		const socket = connect(target.socket);
		let answer = Buffer.alloc(0);
		let open = false;
		const transport: Transport = {
			write: (data) => {
				if (!socket.destroyed) socket.write(data);
			},
			close: () => {
				socket.end();
			},
		};
		socket.on("connect", () => socket.write(`${target.ticket} ${token}\n`));
		socket.on("data", (chunk: Buffer) => {
			if (open) return events.data(chunk);
			answer = Buffer.concat([answer, chunk]);
			const end = answer.indexOf(0x0a);
			if (end < 0) return;
			const line = answer.subarray(0, end).toString("utf8");
			if (line !== "ok") return reject(new Error(`always-on: refused (${line.replace(/^error /, "")})`));
			open = true;
			resolve(transport);
			const rest = answer.subarray(end + 1);
			if (rest.length > 0) events.data(rest);
		});
		socket.on("error", (error) => {
			if (open) events.end(`The connection through the server's relay failed: ${error.message}`);
			else reject(new Error(`always-on: the server's relay can't be reached: ${error.message}`));
		});
		socket.on("close", () => {
			if (open) events.end("The connection to the client computer closed");
			else reject(new Error("always-on: the server's relay closed the connection"));
		});
	});
}
