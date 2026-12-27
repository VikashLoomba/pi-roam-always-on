// The plugin on the page: its Settings.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { PublicIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { AlwaysOnKind } from "./contract.ts";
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
	self.contribute(Translations, messages.translations);
});
