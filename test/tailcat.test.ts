// A tunnel's process as it ends and starts anew, with a stand-in that ignores being asked to stop, as tailcat does while
// a connection is open.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Tailcat } from "../tailcat.ts";

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("a tunnel is gone once closed, and before the next one starts", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "aot-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const pids = join(dir, "pids");
	const bin = join(dir, "tailcat");
	await writeFile(bin, `#!/bin/sh\ntrap "" TERM\necho $$ >> "${pids}"\nwhile :; do sleep 0.05; done\n`, {
		mode: 0o700,
	});
	const started = async (count: number): Promise<number[]> => {
		for (;;) {
			t.signal.throwIfAborted();
			const lines = (await readFile(pids, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
			if (lines.length >= count) return lines.map(Number);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};

	const tunnel = new Tailcat(bin, [], () => {});
	t.after(() => tunnel.close());
	const [first = 0] = await started(1);
	assert.ok(alive(first));
	tunnel.restart();
	const [, second = 0] = await started(2);
	assert.equal(alive(first), false);
	await tunnel.close();
	assert.equal(alive(second), false);
	assert.equal((await started(2)).length, 2, "a closed tunnel starts no more");
});
