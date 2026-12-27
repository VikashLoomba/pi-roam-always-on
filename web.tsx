// The plugin on the page: its Settings.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { ComputerIcon, PublicIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { AlwaysOnKind, AlwaysOnMachine } from "./contract.ts";
import { AlwaysOnMachineSettings, AlwaysOnMachineStatus, MACHINE_READ } from "./machine-settings.tsx";
import { messages } from "./messages.ts";
import { AlwaysOnSettings, SETTINGS_READ } from "./settings.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, AlwaysOnKind, {
		title: messages.message("kindTitle"),
		icon: PublicIcon,
		views: [],
		configuration: true,
		settings: { component: AlwaysOnSettings, read: SETTINGS_READ },
	});
	thingPage(self, AlwaysOnMachine, {
		title: messages.message("machineTitle"),
		icon: ComputerIcon,
		views: [],
		configuration: true,
		settings: { component: AlwaysOnMachineSettings, read: MACHINE_READ },
		status: { component: AlwaysOnMachineStatus, read: MACHINE_READ },
	});
	self.contribute(Translations, messages.translations);
});
