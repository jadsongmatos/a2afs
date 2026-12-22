// Whether tests can mount a run's files here: they need /dev/fuse, fusermount and plan9port's 9pfuse.
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { find9pfuse } from "../../src/mount.ts";

const can = (path: string, mode: number) => {
	try {
		accessSync(path, mode);
		return true;
	} catch {
		return false;
	}
};

export const FUSE =
	can("/dev/fuse", constants.R_OK | constants.W_OK) &&
	(process.env.PATH ?? "").split(":").some((d) => can(join(d, "fusermount"), constants.X_OK)) &&
	(await find9pfuse()) !== undefined;
