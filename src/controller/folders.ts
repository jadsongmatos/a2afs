// Subfolder mode, for a folder that is not in a git repository: each member works in a
// folder of its own, and at the end of the run the folders are copied into the project.
import { createHash } from "node:crypto";
import {
	constants,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

/**
 * Generated folders that are never a member's work: caches, installed dependencies and repository
 * data. Running a program or its tests writes them, so they neither count as files nor change a
 * folder's state.
 */
const GENERATED_DIRS = new Set([
	"__pycache__",
	"node_modules",
	".git",
	".venv",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
]);
export const generated = (name: string, dir: boolean): boolean =>
	dir ? GENERATED_DIRS.has(name) : name.endsWith(".pyc") || name === ".DS_Store";

/** Whether a member's folder holds any file (empty subfolders and generated files do not count). */
export function hasFiles(dir: string): boolean {
	return folderFiles(dir).size > 0;
}

/**
 * Every file under `dir`, by its path relative to `dir` (with `/`), with its fingerprint: a hash of
 * its content, and its execute bits (`+x111`, `+x011`, …) when any is set: a script that runs or not
 * is not the same file, and nor is one only some can run.
 * Generated files (caches, dependencies) are left out.
 */
export function folderFiles(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (d: string, rel: string) => {
		if (!existsSync(d)) return;
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			if (generated(e.name, e.isDirectory())) continue;
			const path = join(d, e.name);
			const r = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory()) walk(path, r);
			else if (e.isFile()) {
				const x = statSync(path).mode & 0o111;
				const exec = x ? `+x${x.toString(8).padStart(3, "0")}` : "";
				out.set(r, createHash("sha256").update(readFileSync(path)).digest("hex") + exec);
			}
		}
	};
	walk(dir, "");
	return out;
}

/**
 * Of these members' folders, the one that has the files of all of them, as they are, as a verifier's has
 * once it has put them together: the whole of the work. None when fewer than two have any file.
 */
export function wholeOf(folders: readonly (readonly [member: string, dir: string])[]): string | undefined {
	const files = folders.map(([member, dir]) => [member, folderFiles(dir)] as const).filter(([, f]) => f.size);
	const has = (its: Map<string, string>, f: Map<string, string>) => [...f].every(([path, h]) => its.get(path) === h);
	return files.length > 1 ? files.findLast(([, its]) => files.every(([, f]) => has(its, f)))?.[0] : undefined;
}

/** The project's folder is this many levels above a member's: <project>/.pi/swarms/<run>/folders/<id>. */
const LEVELS_UP = 5;

/**
 * A way up from a file, as programs write one: `../..`, `"..", ".."`, `parents[2]`, `.parent.parent.parent`,
 * `dirname(dirname(dirname(`. A row of dots is none.
 */
const WAY_UP =
	/(?:(?<!\.)\.\.(?!\.)[\s"'`,/\\+]*)+|\bparents\[(\d+)\]|(?:\.parent\b\s*)+|(?:\bdirname\(\s*(?:\w+\.)*)+/g;

/** Larger files are data, not programs. */
const PROGRAM_BYTES = 1 << 20;

/**
 * The files of a member's folder `dir`, as `path:line`, that name the project's files by a path that does
 * not hold where the run's end puts them: up through the run's folder, or by the full path of the project,
 * which only this computer has. As far as their text shows it.
 */
export function boundToRun(dir: string, paths: Iterable<string>, project: string | undefined): string[] {
	const full =
		project && project !== sep && new RegExp(`(?<![\\w./-])${project.replace(/[^\w/]/g, "\\$&")}(?![\\w.-])`);
	const found: string[] = [];
	for (const path of paths) {
		if (statSync(join(dir, path)).size > PROGRAM_BYTES) continue;
		const text = readFileSync(join(dir, path), "utf8");
		if (text.includes("\0")) continue;
		const depth = path.split("/").length - 1;
		const up = [...text.matchAll(WAY_UP)].find(([way, parents]) => {
			// The first .parent or dirname() is only the file's own folder.
			const levels = parents
				? Number(parents)
				: way.split(/\.\.|parent|dirname/).length - (way.startsWith("..") ? 1 : 2);
			return levels >= LEVELS_UP && levels > depth;
		});
		const run = text.search(/\.pi[/\\]swarms[/\\]/);
		const at = [up?.index ?? -1, run, full ? text.search(full) : -1].filter((i) => i >= 0);
		if (at.length) found.push(`${path}:${text.slice(0, Math.min(...at)).split("\n").length}`);
	}
	return found;
}

/** One hash of a folder's files (folderFiles), by relative path and content, whatever folder holds them. */
export function stateOf(files: ReadonlyMap<string, string>): string {
	const hash = createHash("sha256");
	for (const [rel, h] of files) hash.update(`${rel}\0${h}\0`);
	return hash.digest("hex");
}
export const filesState = (dir: string): string => stateOf(folderFiles(dir));

/** One hash of every file's path and content under these folders: it changes with any edit. */
export function folderState(dirs: string[]): string {
	const hash = createHash("sha256");
	for (const d of dirs) hash.update(`${d}\0${filesState(d)}\0`);
	return hash.digest("hex");
}

export interface Collected {
	/** Files copied, relative to the output folder. */
	copied: string[];
	/**
	 * Files left alone: the output folder already had a file of that name, or a file or symbolic link
	 * where one of its folders goes.
	 */
	skipped: string[];
	/** Files that could not be copied (disk full, I/O or permission errors), with the reason. */
	failed: { path: string; error: string }[];
}

const filesUnder = (dir: string, rel: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
		e.isDirectory() ? filesUnder(join(dir, e.name), join(rel, e.name)) : e.isFile() ? [join(rel, e.name)] : [],
	);

/**
 * Copy every file under `from` into `to`, keeping the layout. Nothing already in `to` is
 * overwritten or followed: an existing file is skipped, and a subfolder whose place holds a file
 * or a symbolic link is skipped whole. Each skipped file is reported. Symbolic links in `from` are
 * not copied. `to` must not lie under a symbolic link below `root` (the project folder); when it
 * does, nothing is copied.
 */
export function collectFolder(from: string, to: string, root: string): Collected {
	const out: Collected = { copied: [], skipped: [], failed: [] };
	if (!existsSync(from)) return out;
	const rel = relative(root, to);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${to} is not inside ${root}`);
	// No symbolic link (or file) may stand where the output folder or one of its parents goes.
	let at = root;
	for (const part of rel.split(sep)) {
		at = join(at, part);
		const st = lstatSync(at, { throwIfNoEntry: false });
		if (st && !st.isDirectory()) {
			out.skipped.push(...filesUnder(from, ""));
			return out;
		}
	}
	const copy = (src: string, dst: string, relPath: string) => {
		const st = lstatSync(dst, { throwIfNoEntry: false });
		if (st && !st.isDirectory()) {
			out.skipped.push(...filesUnder(src, relPath));
			return;
		}
		for (const e of readdirSync(src, { withFileTypes: true })) {
			const s = join(src, e.name);
			const d = join(dst, e.name);
			const r = join(relPath, e.name);
			if (e.isDirectory()) copy(s, d, r);
			else if (e.isFile()) {
				if (lstatSync(d, { throwIfNoEntry: false })) {
					out.skipped.push(r);
					continue;
				}
				try {
					mkdirSync(dst, { recursive: true });
					copyFileSync(s, d, constants.COPYFILE_EXCL);
					out.copied.push(r);
				} catch (err) {
					// Only a name taken in the output folder is a conflict; anything else is a failed copy.
					const code = (err as NodeJS.ErrnoException).code;
					if (code === "EEXIST" || code === "ENOTDIR") out.skipped.push(r);
					else out.failed.push({ path: r, error: code ?? (err as Error).message });
				}
			}
		}
	};
	copy(from, to, "");
	return out;
}
