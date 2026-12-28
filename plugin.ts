import { plugin } from "@earendil-works/pi-roam/v1";

/** The maker of the plugin's names. */
export const alwaysOnPlugin = plugin("vikash.always-on");

/** Must match `plugin.json`'s `version` (checked by `test/links.test.ts`). */
export const PLUGIN_VERSION = "0.7.0";
