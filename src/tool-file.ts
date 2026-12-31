// Which file one of Pi's file tools uses for the path that the model gives it, so that the guards judge that
// very file. Pi's package does not export its rule (core/tools/path-utils there), and the rule is not the same
// in every Pi that a user may run: this extension is loaded by whichever they have.
import { VERSION } from "@earendil-works/pi-coding-agent";
import { absolute, exists } from "./paths.ts";

/** Pi's tools that take a file or folder in `path`. */
const PATH_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit", "grep", "find", "ls"]);

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const plain = (path: string) => path.replace(UNICODE_SPACES, " ");

/** Up to 1.10, a leading @ was no part of a path, and a Unicode space in one was a plain space. */
export function isLenient(version: string): boolean {
	const [major = 0, minor = 0] = version.split(".").map(Number);
	return major < 1 || (major === 1 && minor < 11);
}

/**
 * The other ways to write a name that macOS has, which a model types as `path`: a narrow no-break space before AM and
 * PM in the name of a screenshot, accents apart from their letters, and a curly apostrophe.
 */
function spellings(path: string): string[] {
	const apart = path.normalize("NFD");
	const curly = (p: string) => p.replace(/'/g, "\u2019");
	return [path, path.replace(/ (AM|PM)\./gi, "\u202F$1."), apart, curly(path), curly(apart)];
}

/** Where `tool` looks for `path`, in its order, each place once. `write` creates the file, so it has one place. */
export function placesOf(tool: string, path: string, cwd: string, lenient = isLenient(VERSION)): string[] {
	if (lenient) {
		const place = absolute(plain(path).replace(/^@/, ""), cwd);
		return tool === "read" ? [...new Set(spellings(place))] : [place];
	}
	if (tool === "write") return [absolute(path, cwd)];
	const named = path.startsWith("file://") ? absolute(path, cwd) : path;
	return [...new Set([...spellings(named), ...spellings(plain(named))].map((p) => absolute(p, cwd)))];
}

/** A file that a tool was asked for: `path` as the model wrote it, and where that is. */
export interface ToolFile {
	path: string;
	abs: string;
	/** Why the tool may not use it, by what `toolFile` was given to judge it. */
	refused?: string;
}

/**
 * The file that `tool` uses for `path`: the first of its places where something is, or else the first of all.
 * Undefined for a tool that is not one of Pi's file tools. `refuse` says why the tool may not use a place. It is asked
 * about each before the disk is: in a folder that this very process serves, that would be a wait without an end
 * (mount.ts).
 */
export function toolFile(
	tool: string,
	path: unknown,
	cwd: string,
	refuse: (abs: string) => string | undefined = () => undefined,
	lenient?: boolean,
): ToolFile | undefined {
	if (typeof path !== "string" || !PATH_TOOLS.has(tool)) return undefined;
	const places = placesOf(tool, path, cwd, lenient);
	for (const abs of places) {
		const refused = refuse(abs);
		if (refused) return { path, abs, refused };
		if (exists(abs)) return { path, abs };
	}
	return { path, abs: places[0]! };
}
