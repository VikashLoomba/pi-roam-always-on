// What a failed request or channel says to a person, as the Radius plugin says it (`problems.ts`): a `PluginError`
// carrying the problem in plain words with what to do, pi-env's own words as details; it crosses a link as is.

import { type MessageData, PluginError, type Problem } from "@earendil-works/pi-roam/v1";
import { alwaysOnPlugin } from "./plugin.ts";

/** The code of the plugin's errors. */
const CODE = alwaysOnPlugin.id("problem");

/** An error saying `message`, with `details` (what pi-env said; `""`: none). */
export function alwaysOnError(message: MessageData, details: string): PluginError {
	const problem: Problem = { message, details };
	return new PluginError(
		CODE,
		details === "" ? `always-on: ${message.key}` : `always-on: ${message.key}: ${details}`,
		problem,
	);
}

/** Whether `error` is one of the plugin's own: a problem in fixed words (`alwaysOnError`). */
export function isAlwaysOnError(error: unknown): error is PluginError {
	return error instanceof PluginError && error.code === CODE;
}

/** The problem `error` is: its own when it is the plugin's, else `otherwise` with its words. */
export function problemOf(error: unknown, otherwise: MessageData): Problem {
	// The plugin's own errors carry their problem as details (`alwaysOnError`).
	if (isAlwaysOnError(error)) return error.details as Problem;
	const text = error instanceof Error ? error.message : String(error);
	return { message: otherwise, details: text.trim() };
}
