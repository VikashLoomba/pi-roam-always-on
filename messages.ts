// The plugin's texts people read.

import { alwaysOnPlugin } from "./plugin.ts";

export const messages = alwaysOnPlugin.messages({
	en: {
		kindTitle: "Always-on Pi",
		tickManage: "Manage",
		ownerOnly: "Only an owner of this Pi can change this.",
		failed: (problem: string) => problem,
		about: "Use a Pi that runs on another computer. It shows in the desktop app's list of Pis, and its agents keep working while this computer is off.",
		remotes: "Remote Pis",
		noRemotes: "None yet.",
		off: "Disconnected",
		connecting: "Connecting…",
		paused: "Stopped from the app. It connects again in 30 seconds.",
		connected: (port: number) => `Connected, at port ${port}`,
		unreachable: (problem: string) => `Not reachable now: ${problem}`,
		connect: "Connect",
		disconnect: "Disconnect",
		remove: "Remove",
		removeTitle: (name: string) => `Remove ${name}?`,
		removeText: "It leaves the app's list. The Pi on the other computer keeps running and keeps its sessions.",
		add: "Add a remote Pi",
		how: "How to set it up",
		overSsh: "Over SSH",
		withCommand: "With a command",
		sshHelp:
			"Uses this computer's own SSH setup: its keys, agent and config. If ssh asks for a password there, use the command instead.",
		target: "Computer",
		look: "Connect",
		looking: (target: string) => `Looking for Pis on ${target}…`,
		unknownHost: (target: string) =>
			`This computer hasn't connected to ${target} before. Compare its key fingerprints with the ones you expect:`,
		trust: "Trust and continue",
		chooseHelp: (target: string) => `Choose the Pi to use on ${target}. The always-on plugin is installed in it.`,
		notInstalled: (target: string) =>
			`Pi Roam isn't installed on ${target}. Setup installs and starts it, then adds the always-on plugin.`,
		pi: "Pi",
		piRunning: (name: string, port: string) => `${name} (running, port ${port})`,
		piStopped: (name: string) => `${name} (stopped)`,
		newPi: (name: string) => `${name} (new)`,
		setUp: "Set up",
		running: (target: string) => `Setting up ${target}. This can take a few minutes.`,
		cancel: "Cancel",
		close: "Close",
		done: (name: string) => `${name} is set up. Choose it in the desktop app's list of Pis.`,
		commandHelp:
			"Run this on the other computer. It installs Pi Roam if needed, lets this computer in, and prints a pairing code.",
		copy: "Copy command",
		code: "Pairing code",
		codeHelp: "A secret: it makes its holder an owner of that Pi.",
		pair: "Add",
		notReady: "Getting tailcat ready…",
		clients: "Computers that can use this Pi",
		revoke: "Revoke",
		revokeTitle: (name: string) => `Revoke ${name}?`,
		revokeText:
			"Its connection ends now. Browsers already signed in there stay signed in to this Pi, but can't reach it over this link.",
	},
});
