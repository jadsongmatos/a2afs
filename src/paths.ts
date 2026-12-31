// Where a member's file operations land on disk, shared by the write/edit and bash guardrails; and
// how a path is shown to the user.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const inside = (dir: string, abs: string) => {
	const rel = relative(dir, abs);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The absolute path Pi's write and edit tools act on (their resolveToCwd, which the package does
 * not export): Unicode spaces become plain ones, a leading @ is dropped, ~ is the home folder, and
 * file:// URLs are paths.
 */
export function toolPath(path: string, cwd: string): string {
	let p = path.replace(UNICODE_SPACES, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") p = homedir();
	else if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
	else if (/^file:\/\//.test(p)) p = fileURLToPath(p);
	return resolve(cwd, p);
}

/** The repository root above `cwd` (the nearest directory with `.git`), or `cwd` outside git. */
export function projectRoot(cwd: string): string {
	for (let d = resolve(cwd); ; d = dirname(d)) {
		if (existsSync(join(d, ".git"))) return d;
		if (dirname(d) === d) return resolve(cwd);
	}
}

/**
 * A file of the user's project by its path from the top of it, `root`, which is its path in a member's
 * workspace too. Undefined for one elsewhere, or in the project's `.pi`, where the workspaces are.
 */
export function inProject(abs: string, root: string | undefined): string | undefined {
	if (!root) return undefined;
	const [top, at] = [landsAt(root) ?? root, landsAt(abs) ?? abs];
	return at !== top && inside(top, at) && !inside(join(top, ".pi"), at) ? relative(top, at) : undefined;
}

/** What a member whose workspace is `cwd` is told of a file that it was to write in the user's project, `root`. */
export function ownCopy(abs: string, cwd: string, root: string | undefined): string | undefined {
	const rel = inProject(abs, root);
	return rel && `It is in the user's own copy of the project, not in yours: use ${join(cwd, rel)} instead.`;
}

/** Without git, how a member runs its files with those of the project, `root`, which its folder does not have. */
export const asTheUserRuns = (root: string): string =>
	`To run a program as the user will, from the top of the project, put it and the project's files that it reads in one folder: mkdir -p $TMPDIR/try && cp -r . ${root}/<file> $TMPDIR/try && cd $TMPDIR/try && <the command>.`;

/** A path as a shell reads it, with ~ for the home folder. */
export function shellPath(path: string, home = homedir()): string {
	const short = inside(home, path) && path !== home ? `~${path.slice(home.length)}` : path;
	return /^[\w./~+-]+$/.test(short) ? short : `'${path.replaceAll("'", "'\\''")}'`;
}

/**
 * Whether something is at `path`, were it a symbolic link to nothing. Where no file can be, there is
 * nothing: the guards ask this about every word of a command, and the text of a `python3 -c` is too
 * long for a name.
 */
function exists(path: string): boolean {
	try {
		return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
	} catch {
		return false;
	}
}

/** No system takes a longer path. */
const LONGEST_PATH = 4096;

/**
 * Where a write to `abs` lands on disk: the real path of its deepest existing ancestor, with the
 * rest appended. Undefined when the path or an ancestor is a dangling symbolic link, whose target
 * the write would create wherever it points.
 */
export function landsAt(abs: string): string | undefined {
	const rest: string[] = [];
	let cur = abs;
	// Of a text longer than any path, such as a script in a command, only the start is looked for: to ask
	// the disk about each part of it held Pi up for seconds.
	if (abs.length > LONGEST_PATH) {
		const end = abs.lastIndexOf(sep, LONGEST_PATH);
		rest.push(abs.slice(end + 1));
		cur = abs.slice(0, end) || sep;
	}
	for (;;) {
		try {
			return join(realpathSync(cur), ...rest.reverse());
		} catch {
			if (exists(cur)) return undefined;
			const up = dirname(cur);
			if (up === cur) return undefined;
			rest.push(basename(cur));
			cur = up;
		}
	}
}
