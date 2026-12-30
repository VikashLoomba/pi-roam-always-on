// The sync of the paired computers' machines into Pi (`AlwaysOnSync`, server code of this plugin only), as the Radius
// plugin's of its own (`sync.ts`). Per computer, by its key, it keeps the name it gave as last synced (what tells a
// rename in Pi), and whether its thing is made, going or deleted by hand (made again only when an owner adds it back).
//
// A machine's thing is keyed by its computer's key, so one made again has the same id and sessions working on it keep
// their location. A computer is synced once it connected as a machine, and its thing goes when it is let in no longer.
// A pass runs once a minute, and at once when who is let in or connected changes. Passes and adds run one after another.

import {
	arr,
	type Ctx,
	type FacetHost,
	type HandleOf,
	lit,
	map,
	method,
	obj,
	type PiRoamPrincipal,
	type Reference,
	reportError,
	type Static,
	sleep,
	str,
	union,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AlwaysOnMachine, AlwaysOnMachineId, MachineInput } from "./contract.ts";
import { LinksStore } from "./links-store.ts";
import { messages } from "./messages.ts";
import { alwaysOnPlugin } from "./plugin.ts";
import { alwaysOnError } from "./problems.ts";
import { Queue } from "./queue.ts";
import { Sharing } from "./sharing.ts";

/**
 * The sync: the computers' machines in Pi, by their keys (`machines`), those whose machine was deleted by hand
 * (`deleted`, their keys), `add` (the machine of the computer
 * of `key`, let in now, made in Pi: one deleted by hand comes back), `moved` (the computer of `from` is known by `to`
 * from now on: its other relay's key), and what the machine kind's hooks tell it: `made` (after a make's commit) and
 * `gone` (after a delete).
 */
export const AlwaysOnSync = alwaysOnPlugin.local("sync", {
	version: 1,
	params: {},
	members: {
		machines: map(AlwaysOnMachineId),
		deleted: arr(str()),
		add: method(obj({ key: str() })),
		moved: method(obj({ from: str(), to: str() })),
		made: method(obj({ thing: AlwaysOnMachineId, input: MachineInput })),
		gone: method(obj({ thing: AlwaysOnMachineId, key: str() })),
	},
});

/** Where a synced machine is in Pi: its thing, its thing being deleted by the sync, or deleted by hand. */
const Place = union([
	obj({ kind: lit("made"), thing: AlwaysOnMachineId }),
	obj({ kind: lit("going"), thing: AlwaysOnMachineId }),
	obj({ kind: lit("deleted") }),
]);

/** What the sync knows of one machine: the name its computer gave as last synced, its place. */
const Entry = obj({ name: str(), place: Place });

/** What the sync knows of one machine (see `Entry`). */
type Entry = Static<typeof Entry>;

/** What the sync knows of each machine, by its computer's key. */
const Synced = alwaysOnPlugin.document("sync", {
	schema: obj({ machines: map(Entry) }),
	version: 1,
	initial: () => ({ machines: {} }),
	persist: true,
	// One small value: a checkpoint each time keeps it a single row.
	checkpointWhen: () => true,
});

/** How long the sync waits between two passes, unless woken. */
const PASS_MS = 60_000;

/** Serves `AlwaysOnSync` on `host`. */
export function serveSync(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(AlwaysOnSync, (_params, self) => {
		const synced = self.document(Synced);
		const store = self.get(LinksStore, {});
		const sharing = self.get(Sharing, {});
		const things = self.get(Things, {});
		const sync = new MachineSync({ synced, store, sharing, things, passMs: PASS_MS });
		self.onLive((ctx) => sync.run(ctx));
		const wake = () => void sync.wake().catch(() => {});
		self.on(sharing.online, wake);
		self.on(sharing.paired, wake);
		return {
			machines: self.derive([synced], ([{ machines }]) =>
				Object.fromEntries(
					Object.entries(machines).flatMap(([key, { place }]) =>
						place.kind === "made" ? [[key, place.thing]] : [],
					),
				),
			),
			deleted: self.derive([synced], ([{ machines }]) =>
				Object.entries(machines).flatMap(([key, { place }]) => (place.kind === "deleted" ? [key] : [])),
			),
			add: async ({ key }, ctx) => {
				await sync.add(key, ctx);
				return null;
			},
			moved: async ({ from, to }, ctx) => {
				await sync.moved(from, to, ctx);
				return null;
			},
			made: async ({ thing, input }, ctx) => {
				await sync.made(thing, input, ctx);
				return null;
			},
			gone: async ({ thing, key }, ctx) => {
				await sync.gone(thing, key, ctx);
				return null;
			},
		};
	});
}

/** What a sync works with: the object's document, who is let in and connected, and the things layer. */
export type SyncParts = {
	/** How long it waits between two passes, unless woken (`PASS_MS`; a test hands in a short one). */
	readonly passMs: number;
	readonly synced: HandleOf<typeof Synced>;
	readonly store: Reference<typeof LinksStore>;
	readonly sharing: Reference<typeof Sharing>;
	readonly things: Reference<typeof Things>;
};

/** Deleted by hand. */
const DELETED: Static<typeof Place> = { kind: "deleted" };

/** The sync's moves, one object per `AlwaysOnSync` object: see the file's head. */
export class MachineSync {
	readonly #parts: SyncParts;
	/** The wait between two passes: aborted to wake the sync (a pass under way is followed by another at once). */
	#round = new AbortController();
	/** Settled once the pass that starts next ran. */
	#next = nextPass();
	// Passes and adds, one at a time.
	readonly #line = new Queue();

	constructor(parts: SyncParts) {
		this.#parts = parts;
	}

	/** Passes until the object ends: one now, then one a minute or when woken. */
	async run(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
		try {
			for (;;) {
				const done = this.#next;
				this.#next = nextPass();
				this.#round = new AbortController();
				await this.#pass(ctx).catch((error: unknown) => {
					// A pass the object's end cut short is no failure.
					if (ctx.abortSignal?.aborted !== true) reportError("always-on: a sync pass failed", error, ctx);
				});
				done.resolve();
				if (!this.#round.signal.aborted) await this.#rest(ctx);
			}
		} finally {
			this.#next.reject(new Error("always-on: the sync ended"));
		}
	}

	/** A pass now, or right after the one under way: resolves once it ran. */
	wake(): Promise<void> {
		this.#round.abort();
		return this.#next.promise;
	}

	/** Waits until the next pass is due, or the sync is woken; rejects when the object ends. */
	async #rest(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
		try {
			await sleep(this.#parts.passMs, withAbortSignal(this.#round.signal, ctx));
		} catch (error) {
			if (ctx.abortSignal?.aborted === true) throw error;
		}
	}

	/** One pass: Pi following who is let in and connected now. */
	#pass(context: Ctx<PiRoamPrincipal>): Promise<void> {
		return this.#line.run(async () => {
			await this.#take(context);
			const { store, sharing, synced } = this.#parts;
			for (const { key, name: given } of sharing.online.value) {
				const client = store.clients.value.find((each) => each.key === key);
				if (client === undefined) continue;
				const entry = this.#entryOf(key);
				const name = given === "" ? client.name : given;
				if (entry === undefined) await this.#make({ key, name }, context);
				else if (entry.place.kind === "made" && entry.name !== name)
					await this.#renamed(key, entry, entry.place.thing, name, context);
			}
			for (const [key, entry] of Object.entries(synced.value.machines)) {
				if (!sharing.paired.value.some((each) => each.key === key)) await this.#forget(key, entry, context);
			}
		});
	}

	/** Makes the machine of the computer of `key`, let in now, in Pi unless a thing of it is there. */
	add(key: string, context: Ctx<PiRoamPrincipal>): Promise<void> {
		return this.#line.run(async () => {
			const client = this.#parts.store.clients.value.find((each) => each.key === key);
			if (client === undefined) throw alwaysOnError(messages.message("notLetIn"), "");
			const entry = this.#entryOf(key);
			if (entry !== undefined && entry.place.kind !== "deleted") return;
			await this.write(key, undefined, context);
			await this.#makeInPi({ key, name: entry?.name || client.name }, context);
		});
	}

	/** The computer of `from` is known by `to` from now on: its machine deleted by hand is remembered so. */
	moved(from: string, to: string, context: Ctx<PiRoamPrincipal>): Promise<void> {
		return this.#line.run(async () => {
			const entry = this.#entryOf(from);
			if (entry?.place.kind === "deleted" && this.#entryOf(to) === undefined) await this.write(to, entry, context);
		});
	}

	/**
	 * Thing `thing` of machine `input` stands (its kind's `made`, after the commit, rerun after a crash): its entry names
	 * it unless one does already (the make's answer wrote it, or a deletion by hand since marked it).
	 */
	async made(
		thing: AlwaysOnMachineId,
		{ key, name = "" }: Static<typeof MachineInput>,
		context: Ctx<PiRoamPrincipal>,
	): Promise<void> {
		if (this.#entryOf(key) !== undefined) return;
		await this.write(key, { name, place: { kind: "made", thing } }, context);
	}

	/** Thing `thing` of machine `key` was deleted: forgotten when the sync deleted it, else remembered as by hand. */
	async gone(thing: AlwaysOnMachineId, key: string, context: Ctx<PiRoamPrincipal>): Promise<void> {
		const entry = this.#entryOf(key);
		if (entry === undefined || entry.place.kind === "deleted" || entry.place.thing !== thing) return;
		await this.write(key, entry.place.kind === "going" ? undefined : { ...entry, place: DELETED }, context);
	}

	/** Changes machine `key`'s entry to `entry` (`undefined`: forgotten). */
	write(key: string, entry: Entry | undefined, context: Ctx<PiRoamPrincipal>): Promise<void> {
		return this.#parts.synced.change((draft) => {
			if (entry === undefined) delete draft.machines[key];
			else draft.machines[key] = entry;
		}, context);
	}

	/**
	 * Takes over the machines made before this sync kept them (0.7.1): one whose thing is gone was deleted by hand. Their
	 * old rows go, so this runs once for each.
	 */
	async #take(context: Ctx<PiRoamPrincipal>): Promise<void> {
		const { store, things } = this.#parts;
		for (const { key, thing } of store.machines.value) {
			if (this.#entryOf(key) === undefined) {
				const name = store.clients.value.find((each) => each.key === key)?.name ?? "";
				const there = (await things.nameOf({ thing }, context)) !== null;
				await this.write(key, { name, place: there ? { kind: "made", thing } : DELETED }, context);
			}
			await store.forgetMachine({ key }, context);
		}
	}

	/**
	 * Forgets machine `key`, whose computer is let in no longer: the memory of a hand delete goes with it; a thing goes
	 * (its `deleted` forgets it).
	 */
	async #forget(key: string, entry: Entry, context: Ctx<PiRoamPrincipal>): Promise<void> {
		if (entry.place.kind === "deleted") await this.write(key, undefined, context);
		else await this.#remove(key, entry, entry.place.thing, context);
	}

	/** Makes machine `input` in Pi, keeping its entry; a failure is reported, the next pass tries again. */
	async #make(input: Static<typeof MachineInput>, context: Ctx<PiRoamPrincipal>): Promise<void> {
		try {
			await this.#makeInPi(input, context);
		} catch (error) {
			reportError(`always-on: machine ${input.key} was not made in Pi`, error, context);
		}
	}

	/**
	 * Makes a paired computer's machine of `input` in Pi, named as its computer names itself, by the machine's owner
	 * (Admin of it), under its key as the key, then keeps its entry: the thing the make answers (one that stood already
	 * too). Only a committed make writes it, so a failed or cancelled one leaves none and the next pass makes it again. A
	 * make whose answer never came back (a crash right after its commit) gets its entry from the kind's `made`, rerun at
	 * the start.
	 */
	async #makeInPi(input: Static<typeof MachineInput>, context: Ctx<PiRoamPrincipal>): Promise<void> {
		const { things } = this.#parts;
		const { key, name = "" } = input;
		const pi = await things.pi({}, context);
		const by = { kind: "person", person: await things.owner({}, context) } as const;
		const made = { workspace: pi, name, input, by, key };
		const { thing } = await makeThing(things, AlwaysOnMachine, made, context);
		await this.write(key, { name, place: { kind: "made", thing } }, context);
		// Deleted by hand before its entry named it: its `gone` found none, so it is marked here.
		if ((await things.nameOf({ thing }, context)) === null) await this.write(key, { name, place: DELETED }, context);
	}

	/** Follows machine `key`'s computer's rename to `name`: its thing's too, unless it was renamed in Pi since. */
	async #renamed(
		key: string,
		entry: Entry,
		thing: AlwaysOnMachineId,
		name: string,
		context: Ctx<PiRoamPrincipal>,
	): Promise<void> {
		const { things } = this.#parts;
		const now = await things.nameOf({ thing }, context);
		// Deleted meanwhile: its `deleted` says how.
		if (now === null) return;
		if (now === entry.name) await things.rename({ thing, name }, context);
		await this.write(key, { ...entry, name }, context);
	}

	/** Deletes thing `thing` of machine `key`, whose computer is let in no longer. */
	async #remove(key: string, entry: Entry, thing: AlwaysOnMachineId, context: Ctx<PiRoamPrincipal>): Promise<void> {
		await this.write(key, { ...entry, place: { kind: "going", thing } }, context);
		await this.#parts.things.remove({ thing }, context);
	}

	/** Machine `key`'s entry now. */
	#entryOf(key: string): Entry | undefined {
		const { machines } = this.#parts.synced.value;
		// `key` may be a caller's text: an inherited property is no entry.
		return Object.hasOwn(machines, key) ? machines[key] : undefined;
	}
}

/** A pass to come: rejected once the sync ends, which nobody need be waiting for. */
function nextPass(): PromiseWithResolvers<void> {
	const next = Promise.withResolvers<void>();
	next.promise.catch(() => {});
	return next;
}
