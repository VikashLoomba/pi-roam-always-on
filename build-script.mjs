// Writes script.ts from setup.sh: a plugin's server can't read a file it ships, so the script travels as text.
import { readFileSync, writeFileSync } from "node:fs";

const text = readFileSync(new URL("setup.sh", import.meta.url), "utf8");
writeFileSync(
	new URL("script.ts", import.meta.url),
	`// Made from setup.sh by \`npm run script\`. Don't edit.\n// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a shell's own.\n\nexport const SETUP_SCRIPT = ${JSON.stringify(text)};\n`,
);
