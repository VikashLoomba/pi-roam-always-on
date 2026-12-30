// A paired computer's end of a remote Pi's port forward: its port here, whose connections go to the forward's program
// through the remote's gate (`gate.ts`). The Radius plugin's `remote-forward.ts` routes a forward's channel by its id as
// the gate does; its public address, and so the headers it rewrites, have no counterpart: both ends are
// `localhost:<port>`, and the bytes pass as they are.

import { connect, createServer, type NetConnectOpts, type Socket } from "node:net";
import { joined, readLineRaw } from "./lines.ts";

/** A remote Pi's forward, listened for on its port here. */
export type ForwardPort = { close(): void };

/** Listens on `port` for forward `forward` of the Pi behind `gate`: each connection goes to its program there. */
export async function openForwardPort(options: {
	readonly gate: NetConnectOpts;
	readonly token: string;
	readonly forward: string;
	readonly port: number;
}): Promise<ForwardPort> {
	const { gate, token, forward, port } = options;
	const sockets = new Set<Socket>();
	const server = createServer((client) => {
		sockets.add(client);
		const onward = connect(gate);
		const refused = () => client.destroy();
		const left = () => onward.destroy();
		client.on("error", () => client.destroy());
		client.once("close", () => sockets.delete(client));
		client.once("close", left);
		onward.on("error", () => onward.destroy());
		onward.once("close", refused);
		onward.once("connect", () => onward.write(`${JSON.stringify({ token, ask: "forward", args: { forward } })}\n`));
		readLineRaw(onward, (line, rest) => {
			if (line !== "ok") return void onward.destroy();
			onward.off("close", refused);
			client.off("close", left);
			if (rest.length > 0) client.write(rest);
			joined(client, onward);
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	return {
		close: () => {
			server.close();
			for (const socket of sockets) socket.destroy();
		},
	};
}
