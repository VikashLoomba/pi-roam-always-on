// WebSocket upgrades passed on or refused, and two sockets joined as the Radius plugin joins them (`remote-socket.ts`).
// Accepting one is Pi Roam's own server's (`Http`'s `sockets`).

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket } from "@earendil-works/pi-roam/v1/server";

/** The largest message a socket takes: the relay's own limit in the Radius plugin. */
export const MESSAGE_MAX_BYTES = 32 * 1024 * 1024;

/** The key a client's upgrade carries (RFC 6455). */
const KEY = /^[+/0-9A-Za-z]{22}==$/;

/** Whether `request` is a WebSocket's upgrade. */
export function isUpgrade(request: IncomingMessage): boolean {
	return (
		request.method === "GET" &&
		request.headers.upgrade?.toLowerCase() === "websocket" &&
		request.headers["sec-websocket-version"] === "13" &&
		KEY.test(request.headers["sec-websocket-key"] ?? "")
	);
}

/** Answers an upgrade with an HTTP error instead. */
export function refuseUpgrade(socket: Duplex, status: number, body: string): void {
	const length = Buffer.byteLength(body);
	socket.end(
		`HTTP/1.1 ${status} Refused\r\nContent-Type: text/plain\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${body}`,
	);
}

/** Joins sockets `one` and `other`: each one's messages go to the other unchanged, and its close with its code. */
export function joinSockets(one: WebSocket, other: WebSocket): void {
	pipe(one, other);
	pipe(other, one);
	one.on("close", (code: number, reason: Buffer) => closeWith(other, code, reason));
	other.on("close", (code: number, reason: Buffer) => closeWith(one, code, reason));
}

/** A direction holds back its source above this many unsent bytes, and lets it go below the low mark. */
const HIGH_BYTES = 256 * 1024;

const LOW_BYTES = 64 * 1024;

/**
 * Passes `from`'s messages to `to` unchanged: `from` is paused while `to` has more than `HIGH_BYTES` unsent, and resumed
 * once its sends brought that under `LOW_BYTES`.
 */
function pipe(from: WebSocket, to: WebSocket): void {
	let unsent = 0;
	from.on("message", (data: Buffer, binary: boolean) => {
		const bytes = data.byteLength;
		unsent += bytes;
		to.send(data, { binary }, () => {
			unsent -= bytes;
			if (from.isPaused && unsent <= LOW_BYTES) from.resume();
		});
		if (!from.isPaused && unsent > HIGH_BYTES) from.pause();
	});
}

/**
 * Closes `socket` with `code` as one it may send, and `reason`. A paused socket is resumed first: else it never reads
 * the answer to its close and `ws` holds it until its close timer. A closing socket is left to `ws`.
 */
function closeWith(socket: WebSocket, code: number, reason: Buffer): void {
	if (socket.readyState !== WebSocket.OPEN) return;
	socket.resume();
	socket.close(sendable(code), reason);
}

/**
 * A close code one side reported, as one the other may send: none (1005) is a normal close; one only reported (1006
 * abnormal, 1015 TLS) or not sendable is an internal error.
 */
function sendable(code: number): number {
	if (code === 1005) return 1000;
	const valid = (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1006) || (code >= 3000 && code <= 4999);
	return valid ? code : 1011;
}
