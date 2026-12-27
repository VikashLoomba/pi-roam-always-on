// One JSON line each way over a stream socket: how Pi's own local sockets talk, and the gate behind the tunnel.

import { connect, type NetConnectOpts, type Socket } from "node:net";

const MAX_LINE = 1024 * 1024;

/** Sends `request` as a line and resolves with the answer line's JSON; rejects on an error, an early end or `ms`. */
export function askLine(to: NetConnectOpts, request: unknown, ms: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const socket = connect(to);
		const timer = setTimeout(() => fail(new Error(`no answer in ${ms} ms`)), ms);
		const fail = (error: Error) => {
			clearTimeout(timer);
			socket.destroy();
			reject(error);
		};
		socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.once("error", fail);
		socket.once("close", () => fail(new Error("closed before an answer")));
		onLine(socket, (line) => {
			try {
				resolve(JSON.parse(line));
				clearTimeout(timer);
				socket.destroy();
			} catch {
				fail(new Error("the answer is no JSON"));
			}
		});
	});
}

/** Answers the one JSON line of `socket` with `answer`'s value; ends it without an answer when that rejects. */
export function answerLine(socket: Socket, answer: (request: unknown) => Promise<unknown>, timeoutMs = 30_000): void {
	socket.on("error", () => socket.destroy());
	socket.setTimeout(timeoutMs, () => socket.destroy());
	onLine(socket, (line) => {
		void (async () => {
			try {
				socket.end(`${JSON.stringify(await answer(JSON.parse(line)))}\n`);
			} catch {
				socket.destroy();
			}
		})();
	});
}

function onLine(socket: Socket, then: (line: string) => void): void {
	let text = "";
	let done = false;
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		if (done) return;
		text += chunk;
		const end = text.indexOf("\n");
		if (end >= 0) {
			done = true;
			then(text.slice(0, end));
		} else if (text.length > MAX_LINE) {
			socket.destroy();
		}
	});
}

/** `value` as an object to read fields of; an empty one when it is none. */
export function fields(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
