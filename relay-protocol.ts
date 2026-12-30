// The relay protocol of `pi-env agent` (`pi-server.host.v5`), as the Radius plugin speaks its host's side
// (`remote-protocol.ts`): here the relay's side. An agent's control messages are wire input, checked here.

import {
	arr,
	checkValue,
	int,
	lit,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";

/** The host subprotocol pi-env's agent offers. */
export const HOST_SUBPROTOCOL = "pi-server.host.v5";

/** The subprotocol of a WebSocket channel's own socket. */
export const CHANNEL_SUBPROTOCOL = "pi-server.channel.v1";

/** `schema`, open: pi-env may add fields to its answers and messages (they are ignored). */
export function open<T>(schema: Schema<T>): Schema<T> {
	// A closed object's schema with its unknown fields allowed: the same shape otherwise.
	return { ...schema, additionalProperties: true } as Schema<T>;
}

/** A channel's request head: its method, its path with the query, its headers as name and value pairs. */
export type RequestHead = {
	readonly method: string;
	readonly path: string;
	readonly headers: readonly (readonly [string, string])[];
};

/** What the relay says opens a channel, beside its id: a pi-env session's (`ws` alone), or a forward's. */
export type ChannelOpen =
	| { readonly kind: "ws" }
	| {
			readonly kind: "ws" | "http";
			readonly forward: string;
			readonly public_origin: string;
			readonly request: RequestHead;
			/** How many bytes of an HTTP response the agent may send before it is granted more. */
			readonly window?: number;
	  };

/** The channel ids: canonical lowercase UUIDs (version 4). */
const ID = str({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" });

/** The most header pairs a response head carries. */
const HEADERS_MAX = 256;

/** The agent's control messages. */
const AgentMessage = union([
	open(obj({ version: lit(2), type: oneOf("ping", "pong") })),
	open(obj({ version: lit(2), type: lit("connection_close"), connection_id: ID, code: opt(int()) })),
	open(obj({ version: lit(2), type: lit("credit"), connection_id: ID, bytes: int({ min: 1 }) })),
	open(
		obj({
			version: lit(2),
			type: lit("response"),
			connection_id: ID,
			status: int({ min: 200, max: 599 }),
			headers: arr(arr(str(), { min: 2, max: 2 }), { max: HEADERS_MAX }),
		}),
	),
]);

/** A control message of the agent (see `AgentMessage`). */
export type AgentMessage = Static<typeof AgentMessage>;

/** A control message of the agent about a channel. */
export type ChannelMessage = Exclude<AgentMessage, { type: "ping" | "pong" }>;

/** The agent's control message `text`; `undefined` when it is none. */
export function parseAgentMessage(text: string): AgentMessage | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	// Checked just here.
	return checkValue(AgentMessage, value) === undefined ? (value as AgentMessage) : undefined;
}

/** A data frame's type. */
export type FrameType = "binary" | "text" | "end";

/** A data frame: its channel, type and payload. */
export type DataFrame = { readonly channel: string; readonly type: FrameType; readonly payload: Buffer };

const VERSION = 2;

const HEADER_BYTES = 18;

const TYPE_CODES: Readonly<Record<FrameType, number>> = { binary: 1, text: 2, end: 3 };

/** `payload` on channel `channel` as a data frame of `type`. */
export function encodeFrame(channel: string, type: FrameType, payload: Uint8Array): Buffer {
	const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength);
	frame[0] = VERSION;
	frame[1] = TYPE_CODES[type];
	frame.write(channel.replaceAll("-", ""), 2, "hex");
	frame.set(payload, HEADER_BYTES);
	return frame;
}

const FRAME_TYPES: Readonly<Record<number, FrameType>> = { 1: "binary", 2: "text", 3: "end" };

/** The data frame `frame`, or `undefined` for one of another version or type. */
export function decodeFrame(frame: Buffer): DataFrame | undefined {
	if (frame.byteLength < HEADER_BYTES || frame[0] !== VERSION) return undefined;
	const type = FRAME_TYPES[frame[1] ?? 0];
	if (type === undefined) return undefined;
	const hex = frame.toString("hex", 2, HEADER_BYTES);
	const channel = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	return { channel, type, payload: frame.subarray(HEADER_BYTES) };
}
