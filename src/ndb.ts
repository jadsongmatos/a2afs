// ndb, Plan 9's network database (ndb(6)): text files of attribute=value pairs.
//
// An entry starts at a line that begins at the left margin; lines that begin with a space or tab
// continue it, and a blank line ends it. A value with spaces is quoted ("..."); there is no escape,
// so a value cannot hold a double quote or a newline. `#` where a pair would start begins a comment.
// This module reads the format the way libndb does and writes only what libndb reads back the same,
// so plan9port's ndbquery answers the same queries over the files written here.
import { type BigIntStats, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface Pair {
	attr: string;
	val: string;
}

/** An entry: its lines, each a list of pairs. The first line is the one at the margin. */
export type Entry = Pair[][];

/** A search result: the entry, the line that matched (for closer binding) and the file it came from. */
export interface Match {
	entry: Entry;
	line: number;
	file: string;
}

/** libndb keeps attribute names to Ndbalen-1 bytes. */
const ATTR_MAX = 31;

const white = (c: string | undefined) => c === " " || c === "\t" || c === "\r";

/** The pairs of one line, as libndb's _ndbparseline reads them. */
function parseLine(line: string): Pair[] {
	const out: Pair[] = [];
	const n = line.length;
	let i = 0;
	for (;;) {
		while (white(line[i])) i++;
		if (i >= n || line[i] === "#") break;
		let j = i;
		while (j < n && line[j] !== "=" && !white(line[j])) j++;
		const attr = line.slice(i, Math.min(j, i + ATTR_MAX));
		i = j;
		while (white(line[i])) i++;
		let val = "";
		if (line[i] === "=") {
			i++;
			if (line[i] === '"') {
				const end = line.indexOf('"', i + 1);
				val = line.slice(i + 1, end < 0 ? n : end);
				i = end < 0 ? n : end + 1;
			} else if (line[i] !== "#") {
				j = i;
				while (j < n && !white(line[j])) j++;
				val = line.slice(i, j);
				i = j;
			}
		}
		out.push({ attr, val });
	}
	return out;
}

/**
 * The entries of an ndb file. As in libndb, a last line without its newline is not read: a writer
 * appending an entry is never seen half-written.
 */
export function parseNdb(text: string): Entry[] {
	const lines = text.split("\n");
	lines.pop();
	const out: Entry[] = [];
	let cur: Entry | undefined;
	for (const line of lines) {
		const c = line[0];
		// A line at the margin (or a blank one) ends the entry; a comment at the margin does not.
		if (!white(c) && c !== "#") cur = undefined;
		const pairs = parseLine(line);
		if (!pairs.length) continue;
		if (cur) cur.push(pairs);
		else {
			cur = [pairs];
			out.push(cur);
		}
	}
	return out;
}

const ATTR = /^[^\s="#][^\s="]*$/;

/** Whether a value can be written: there is no way to write a double quote or a line break. */
export const canHold = (val: string): boolean => !/["\n\r]/.test(val);

/** A value as ndb writes it: quoted when it has a space or starts a comment. */
export function formatValue(val: string): string {
	if (!canHold(val)) throw new Error(`ndb value cannot hold a double quote or a line break: ${JSON.stringify(val)}`);
	return /[ \t]/.test(val) || val.startsWith("#") ? `"${val}"` : val;
}

export function formatPair({ attr, val }: Pair): string {
	if (!ATTR.test(attr) || attr.length > ATTR_MAX) throw new Error(`Bad ndb attribute: ${JSON.stringify(attr)}`);
	return `${attr}=${formatValue(val)}`;
}

/** One entry: its first line at the margin, the others indented by a tab. Empty lines are dropped. */
export function formatEntry(entry: Entry): string {
	const lines = entry.filter((l) => l.length);
	if (!lines.length) throw new Error("An ndb entry needs at least one pair");
	return `${lines.map((l, i) => (i ? "\t" : "") + l.map(formatPair).join(" ")).join("\n")}\n`;
}

/** Entries separated by blank lines, as /lib/ndb/local is written. */
export function formatNdb(entries: Entry[]): string {
	return entries.map(formatEntry).join("\n");
}

export const pairsOf = (entry: Entry): Pair[] => entry.flat();

/** The first value of `attr` in the entry. */
export function attrValue(entry: Entry, attr: string): string | undefined {
	return pairsOf(entry).find((p) => p.attr === attr)?.val;
}

export function attrValues(entry: Entry, attr: string): string[] {
	return pairsOf(entry)
		.filter((p) => p.attr === attr)
		.map((p) => p.val);
}

/** The line of `entry` that has attr=val, or -1. */
export function lineOf(entry: Entry, attr: string, val: string): number {
	return entry.findIndex((l) => l.some((p) => p.attr === attr && p.val === val));
}

/**
 * The value of `rattr` in a matched entry, as libndb's ndbfindattr finds it: first on the line that
 * matched (closer binding), then anywhere in the entry. A skill's line answers for that skill.
 */
export function findAttr(entry: Entry, line: number, rattr: string): string | undefined {
	return entry[line]?.find((p) => p.attr === rattr)?.val ?? attrValue(entry, rattr);
}

/** One file of a database. It is read again whenever it changes, like libndb's ndbchanged. */
export class NdbFile {
	private stamp = "";
	private cached: Entry[] = [];

	constructor(readonly path: string) {}

	/** The file's entries now; a file that does not exist (yet) has none. */
	entries(): Entry[] {
		let st: BigIntStats | undefined;
		try {
			st = statSync(this.path, { bigint: true, throwIfNoEntry: false });
		} catch {
			st = undefined;
		}
		const stamp = st ? `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : "";
		if (stamp !== this.stamp) {
			this.stamp = stamp;
			try {
				this.cached = st ? parseNdb(readFileSync(this.path, "utf8")) : [];
			} catch {
				this.cached = [];
			}
		}
		return this.cached;
	}
}

/**
 * A database: the root file, then the files its `database=` entry lists (`file=` pairs, relative to
 * the root's folder), in order. As in libndb's ndbopen, the root is searched first unless the list
 * names it after other files. Two differences, both where libndb surprises: the root is recognized
 * by its path, not by how the list spells it (libndb searches it twice when the spelling differs),
 * and a listed file that does not exist yet stays in the chain and is read once it appears (libndb
 * drops it for good, so create the files before a plan9port program opens the database).
 */
export class Ndb {
	readonly files: NdbFile[];

	constructor(readonly root: string) {
		const rootPath = resolve(root);
		const top = new NdbFile(rootPath);
		const listed = top.entries().find((e) => lineOf(e, "database", "") >= 0);
		const chain: NdbFile[] = [top];
		for (const p of listed ? pairsOf(listed) : []) {
			if (p.attr !== "file" || !p.val) continue;
			const path = isAbsolute(p.val) ? p.val : join(dirname(rootPath), p.val);
			if (resolve(path) === rootPath) {
				// The root can be put later in the order, but only after some other file.
				if (chain.length > 1 && chain[0] === top) chain.push(chain.shift()!);
				continue;
			}
			chain.push(new NdbFile(path));
		}
		this.files = chain;
	}

	/** Every entry with attr=val, in database order. */
	search(attr: string, val: string): Match[] {
		const out: Match[] = [];
		for (const f of this.files)
			for (const entry of f.entries()) {
				const line = lineOf(entry, attr, val);
				if (line >= 0) out.push({ entry, line, file: f.path });
			}
		return out;
	}

	/** libndb's ndbgetvalue: `rattr` in the first entry with attr=val, by closer binding. */
	getValue(attr: string, val: string, rattr: string): string | undefined {
		const m = this.search(attr, val)[0];
		return m && findAttr(m.entry, m.line, rattr);
	}

	/** Every entry of every file, in database order. */
	entries(): Entry[] {
		return this.files.flatMap((f) => f.entries());
	}
}
