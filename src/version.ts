// The extension's version, from its package.json: the version of every card it makes.
import { readFileSync } from "node:fs";

export const VERSION: string = (
	JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;
