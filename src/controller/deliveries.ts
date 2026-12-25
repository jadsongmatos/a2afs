// What members delivered, for their tasks' artifacts (../board/tasks.ts, ../board/artifacts.ts).
//
// In a git repository, it is their commits on the team branch, the work the run produces. They are
// read from git's objects, never from a checkout, whose files move while they are read. All members
// commit with the same git identity, the user's, so a commit does not say whose it is. The log of
// each worktree's HEAD does: git writes there each commit made in that worktree. Without git, it is
// the files of the member's folder as they are now.
//
// Whatever is not served is said, with why.
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ByteSource, Delivered, DeliveredFile, Delivery, Left } from "../board/artifacts.ts";
import type { Share } from "../board/tasks.ts";
import { inside } from "../paths.ts";
import type { MemberId } from "../types.ts";
import { generated } from "./folders.ts";
import { git } from "./git.ts";

/** Where a member works: a worktree of its own, a folder of its own, or neither (the shared checkout). */
export interface Workplace {
	id: MemberId;
	worktree?: string;
	folder?: string;
}

/** The team branch, in its repository, and the commit it started at. */
export interface Team {
	root: string;
	branch: string;
	base: string;
}

export interface DeliverySource {
	/** Undefined without git. */
	team(): Team | undefined;
	places(): Workplace[];
	/** Without git: why `reader` does not get to read a member's files (sharing.ts); undefined when it does. */
	closed?(owner: MemberId, reader: string): string | undefined;
}

const EMPTY = Buffer.alloc(0);

// ── Reading at any offset ────────────────────────────────────────────────────

/**
 * What a git command prints, read at any offset. A file is nearly always read from its start to its
 * end, and then each read takes the next bytes of one git process, which waits while no one reads.
 * A read further on skips what is in between, and one further back starts git again. So a file of
 * any size takes a few tens of kilobytes here.
 */
export function gitOutput(cwd: string, args: string[]): ByteSource {
	let run: { chunks: AsyncIterator<Buffer>; failed: Promise<string | undefined>; stop(): void } | undefined;
	/** What git printed that no read has taken yet, and the offset it starts at. */
	let rest: Buffer = EMPTY;
	let at = 0;
	let closed = false;

	function start(): NonNullable<typeof run> {
		const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let said = "";
		child.stderr.setEncoding("utf8").on("data", (s: string) => {
			said = `${said}${s}`.slice(0, 1000);
		});
		const failed = new Promise<string | undefined>((res) => {
			child.on("error", (err) => res(err.message));
			child.on("close", (code) => res(code ? said.split("\n")[0] || `git exited with ${code}` : undefined));
		});
		const stop = () => {
			child.stdout.destroy();
			child.kill();
		};
		return { chunks: child.stdout[Symbol.asyncIterator]() as AsyncIterator<Buffer>, failed, stop };
	}

	/** The next bytes git prints, at most `n`; none at its end. */
	async function take(n: number): Promise<Buffer> {
		if (!rest.length) {
			const next = await run!.chunks.next();
			if (next.done) {
				const why = await run?.failed;
				if (why) throw new Error(why);
				return EMPTY;
			}
			rest = next.value;
		}
		const b = rest.subarray(0, n);
		rest = rest.subarray(b.length);
		at += b.length;
		return b;
	}

	async function read(offset: number, count: number): Promise<Uint8Array> {
		if (closed) return EMPTY;
		if (!run || offset < at) {
			run?.stop();
			run = start();
			rest = EMPTY;
			at = 0;
		}
		while (at < offset) if (!(await take(offset - at)).length) return EMPTY;
		const parts: Buffer[] = [];
		for (let left = count; left > 0; ) {
			const b = await take(left);
			if (!b.length) break;
			parts.push(b);
			left -= b.length;
		}
		return Buffer.concat(parts);
	}

	// One read at a time: they share the process.
	let last: Promise<unknown> = Promise.resolve();
	return {
		read(offset, count) {
			const mine = last.then(() => read(offset, count));
			last = mine.catch(() => {});
			return mine;
		},
		close() {
			closed = true;
			run?.stop();
			run = undefined;
		},
	};
}

/**
 * A file of a member's folder, read where it is, at the offsets asked for. The member may have changed
 * its folder since it was listed, so the path is checked again when the file is opened: a link put in
 * the file's place, or in that of a folder above it, is not followed out of the member's folder.
 */
export function folderFile(folder: string, path: string): ByteSource {
	const openIt = async (): Promise<FileHandle> => {
		const full = join(folder, path);
		try {
			if (!inside(await realpath(folder), await realpath(dirname(full)))) throw new Error("permission denied");
			const f = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			if ((await f.stat()).isFile()) return f;
			await f.close();
			throw new Error("not a file any more");
		} catch (err) {
			// The system's message would show the path on this host.
			const code = (err as NodeJS.ErrnoException).code;
			throw new Error(
				code === "ENOENT" ? "file does not exist" : code ? `permission denied (${code})` : (err as Error).message,
			);
		}
	};
	let file: Promise<FileHandle> | undefined;
	return {
		async read(offset, count) {
			file ??= openIt();
			const f = await file;
			const b = Buffer.alloc(count);
			let n = 0;
			while (n < count) {
				const { bytesRead } = await f.read(b, n, count - n, offset + n);
				if (!bytesRead) break;
				n += bytesRead;
			}
			return b.subarray(0, n);
		},
		close() {
			file?.then((f) => f.close()).catch(() => {});
		},
	};
}

// ── Commits ──────────────────────────────────────────────────────────────────

/** What git prints for `input`, as bytes, since a file's name need not be UTF-8. */
function gitBytes(cwd: string, args: string[], input: string): Promise<Buffer> {
	return new Promise((res, rej) => {
		const child = execFile("git", args, { cwd, encoding: "buffer", maxBuffer: 1024 ** 3 }, (err, out) =>
			err ? rej(err) : res(out),
		);
		child.stdin!.on("error", () => {});
		child.stdin!.end(input);
	});
}

interface Commit {
	sha: string;
	merge: boolean;
	/** Its author date, in ms: a rebase keeps it. */
	at: number;
	subject: string;
}

/** The commits of `range`, oldest first. */
async function commits(cwd: string, range: string): Promise<Commit[]> {
	const format = "--format=%H%x1f%P%x1f%at%x1f%s";
	const out = await git(
		cwd,
		"log",
		"-z",
		"--reverse",
		"--topo-order",
		"--no-show-signature",
		"--encoding=UTF-8",
		format,
		range,
	);
	return out
		.split("\0")
		.filter(Boolean)
		.map((line) => {
			const [sha = "", parents = "", at = "0", ...subject] = line.split("\x1f");
			return { sha, merge: parents.includes(" "), at: Number(at) * 1000, subject: subject.join("\x1f") };
		});
}

/**
 * What git writes in the log of a worktree's HEAD for a commit made there. Its other lines are moves
 * to a commit that exists: a checkout, a reset, a fast-forward, the start and the end of a rebase.
 */
const MADE =
	/^commit\b|^(cherry-pick|revert|am): (?!fast-forward$)|\((pick|reword|edit|squash|fixup|continue|merge)\): (?!fast-forward$)|^(merge|pull)\b.*: Merge made by /;

/** Which member made each commit, by the logs of their worktrees. */
async function makers(places: Workplace[]): Promise<Map<string, MemberId>> {
	const by = new Map<string, MemberId>();
	const logs = places.map(async ({ id, worktree }) => {
		if (!worktree) return;
		const log = await git(worktree, "reflog", "show", "-z", "--format=%H%x1f%gs", "HEAD").catch(() => "");
		for (const line of log.split("\0")) {
			const [sha = "", what = ""] = line.split("\x1f");
			if (MADE.test(what)) by.set(sha, id);
		}
	});
	await Promise.all(logs);
	return by;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * The files each commit adds or changes, by its SHA, and those it touches that are not served. For a
 * merge, they are the ones it changed itself, against all its parents: the rest is others' work.
 */
async function changes(root: string, shas: string[]): Promise<Map<string, { files: DeliveredFile[]; left: Left[] }>> {
	const out = new Map(shas.map((sha) => [sha, { files: [] as DeliveredFile[], left: [] as Left[] }]));
	if (!shas.length) return out;
	const args = ["diff-tree", "--stdin", "-r", "-z", "-c", "--root", "--no-renames"];
	const raw = await gitBytes(root, args, `${shas.join("\n")}\n`);
	const found: { sha: string; path: string; mode: string; blob: string }[] = [];
	// Fields that each end in NUL: a commit's SHA and then, for each of its files, a line of modes and
	// ids, with one more of each for a merge's second parent and so on, and the file's path.
	let sha = "";
	let line = "";
	for (let from = 0, end = raw.indexOf(0); end >= 0; from = end + 1, end = raw.indexOf(0, from)) {
		const field = raw.subarray(from, end);
		if (!line) {
			if (field[0] === 0x3a) line = field.toString("latin1");
			else sha = field.toString("latin1");
			continue;
		}
		const parents = line.lastIndexOf(":") + 1;
		const cols = line.slice(parents).split(" ");
		line = "";
		const mode = cols[parents]!;
		const { left } = out.get(sha)!;
		let path: string;
		try {
			path = utf8.decode(field);
		} catch {
			left.push({ what: field.toString("utf8"), why: "its name is not UTF-8, as the names of files are here" });
			continue;
		}
		if (mode === "000000") left.push({ what: path, why: "the commit removes it" });
		else if (mode === "120000") left.push({ what: path, why: "a symbolic link; body says where to" });
		else if (mode === "160000") left.push({ what: path, why: "a submodule; body says at which commit" });
		else found.push({ sha, path, mode, blob: cols[2 * parents + 1]! });
	}
	const input = `${found.map((f) => f.blob).join("\n")}\n`;
	const sizes = found.length ? await gitBytes(root, ["cat-file", "--batch-check=%(objectsize)"], input) : EMPTY;
	sizes
		.toString("latin1")
		.split("\n")
		.forEach((line, i) => {
			const f = found[i];
			if (!f) return;
			const { files, left } = out.get(f.sha)!;
			if (!/^\d+$/.test(line)) left.push({ what: f.path, why: "the repository does not have its content" });
			else
				files.push({
					path: f.path,
					size: Number(line),
					exec: f.mode === "100755",
					open: () => gitOutput(root, ["cat-file", "blob", f.blob]),
				});
		});
	return out;
}

/** A commit as a mail message with its patch, which git am takes; a merge's shows what the merge itself changed. */
const bodyArgs = (c: Commit): string[] => [
	"diff-tree",
	"--always",
	"--root",
	"--pretty=email",
	"--encoding=UTF-8",
	"--no-renames",
	"--no-ext-diff",
	"--no-textconv",
	...(c.merge ? ["-p", "-c"] : ["--patch-with-stat", "--binary"]),
	c.sha,
];

const named = (c: Commit) => `${c.sha.slice(0, 7)} ${c.subject}`;

/** At most `n` of these said one by one, then how many more there are. */
const some = (all: Left[], n = 20): Left[] =>
	all.length > n ? [...all.slice(0, n), { what: `${all.length - n} more like these`, why: all[n]!.why }] : all;

interface Landed {
	head: string;
	commits: Delivered[];
	left: Left[];
}

/** The commits the team branch has at `head` that its base has not, each with the member that made it. */
async function landed(team: Team, head: string, places: Workplace[]): Promise<Landed> {
	const all = await commits(team.root, `${team.base}..${head}`);
	const by = await makers(places);
	const known = all.filter((c) => by.has(c.sha));
	const files = await changes(
		team.root,
		known.map((c) => c.sha),
	);
	return {
		head,
		commits: known.map((c) => ({
			id: c.sha,
			name: c.subject,
			by: by.get(c.sha)!,
			at: c.at,
			body: () => gitOutput(team.root, bodyArgs(c)),
			...files.get(c.sha)!,
		})),
		left: some(
			all
				.filter((c) => !by.has(c.sha))
				.map((c) => ({
					what: named(c),
					why: "on the team branch, but in no member's git log, so whose it is is not known",
				})),
		),
	};
}

/** A commit that a member made, if a member's git log has it, and the files that it touches. */
export interface MadeCommit {
	sha: string;
	by?: MemberId;
	/** Its author date, in ms. */
	at: number;
	files: string[];
}

/**
 * Who made what, for the reviews (reviews.ts): the commits the team branch has at `head` that its base
 * has not, oldest first, and those that members made `beside` them. One of these may be in the team's
 * work under another SHA, since another member picked, squashed or rebased it.
 */
export async function history(
	team: Team,
	head: string,
	places: Workplace[],
): Promise<{ landed: MadeCommit[]; beside: MadeCommit[] }> {
	const [all, by] = await Promise.all([commits(team.root, `${team.base}..${head}`), makers(places)]);
	const here = new Set(all.map((c) => c.sha));
	const others = [...by.keys()].filter((sha) => !here.has(sha));
	const touched = await changes(team.root, [...here]);
	// Git may have dropped one that no branch has any more.
	const beside = others.length ? await changes(team.root, others).catch(() => undefined) : undefined;
	const made = (sha: string, at: number): MadeCommit => {
		const { files, left } = touched.get(sha) ?? beside?.get(sha) ?? { files: [], left: [] };
		const id = by.get(sha);
		return { sha, ...(id ? { by: id } : {}), at, files: [...files.map((f) => f.path), ...left.map((l) => l.what)] };
	};
	return { landed: all.map((c) => made(c.sha, c.at)), beside: others.map((sha) => made(sha, 0)) };
}

/** Whether git keeps the log of what a member makes in its worktree. Without it, nobody knows what it made. */
export const keepsLog = (worktree: string): Promise<boolean> =>
	git(worktree, "reflog", "exists", "HEAD").then(
		() => true,
		() => false,
	);

// ── Folders ──────────────────────────────────────────────────────────────────

/** A member's folder as it is now, as one artifact; none when it holds no file. */
async function folderNow(id: MemberId, folder: string, closed: DeliverySource["closed"]): Promise<Delivery> {
	const files: DeliveredFile[] = [];
	const left: Left[] = [];
	const unread = (path: string, err: unknown) => {
		const code = (err as NodeJS.ErrnoException).code;
		if (path.includes("\ufffd"))
			left.push({ what: path, why: "its name is not UTF-8, as the names of files are here" });
		else if (code !== "ENOENT") left.push({ what: path || "the folder", why: `it cannot be read (${code})` });
	};
	const walk = async (rel: string): Promise<void> => {
		const entries = await readdir(join(folder, rel), { withFileTypes: true }).catch((err) => {
			unread(rel, err);
			return [];
		});
		for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const path = rel ? `${rel}/${e.name}` : e.name;
			if (generated(e.name, e.isDirectory())) left.push({ what: path, why: "a cache or an installed dependency" });
			else if (e.isDirectory()) await walk(path);
			else if (e.isSymbolicLink()) left.push({ what: path, why: "a symbolic link" });
			else if (!e.isFile()) left.push({ what: path, why: "not a regular file" });
			else {
				const st = await lstat(join(folder, path)).catch((err) => unread(path, err));
				if (!st) continue;
				const exec = (st.mode & 0o111) !== 0;
				files.push({ path, size: st.size, exec, at: st.mtimeMs, open: () => folderFile(folder, path) });
			}
		}
	};
	await walk("");
	if (!files.length) return { artifacts: [], left };
	const at = Math.max(...files.map((f) => f.at!));
	return {
		artifacts: [
			{
				id: `folder-${id}`,
				name: `@${id}'s folder as it is now`,
				by: id,
				at,
				files,
				left,
				...(closed ? { closed: (reader: string) => closed(id, reader) } : {}),
			},
		],
		left: [],
	};
}

// ─────────────────────────────────────────────────────────────────────────────

/** What members delivered in their shares of a task, asked anew each time. */
export function deliveries(src: DeliverySource): (shares: Share[]) => Promise<Delivery> {
	/** The team branch's commits, kept until it moves: they are read again on each walk. */
	let kept: Landed | undefined;

	async function inGit(team: Team, shares: Share[]): Promise<Delivery> {
		const places = src.places();
		const head = await git(team.root, "rev-parse", "--verify", "-q", `${team.branch}^{commit}`).catch(() => undefined);
		if (!head) return { artifacts: [], left: [{ what: "every commit", why: "the team branch is gone" }] };
		if (kept?.head !== head) kept = await landed(team, head, places);
		const { commits: all, left } = kept;
		const shareOf = (at: number) => (s: Share) => at > s.from && at <= s.until;
		const waiting = shares.map(async (s): Promise<Left[]> => {
			const { worktree } = places.find((p) => p.id === s.id) ?? {};
			if (!worktree)
				return [
					{
						what: `@${s.id}'s commits`,
						why: "it works in the shared checkout, whose git log does not say whose they are",
					},
				];
			const own = await commits(worktree, `${head}..HEAD`).catch(() => []);
			return some(
				own
					.filter((c) => shareOf(c.at)(s))
					.map((c) => ({ what: named(c), why: `in @${s.id}'s checkout, not on the team branch` })),
			);
		});
		return {
			artifacts: all.filter((c) => shares.filter(shareOf(c.at!)).some((s) => s.id === c.by)),
			left: [...(await Promise.all(waiting)).flat(), ...left],
		};
	}

	return async (shares) => {
		const team = src.team();
		if (team) return inGit(team, shares);
		const places = src.places();
		const all = await Promise.all(
			shares.map(({ id }) => {
				const folder = places.find((p) => p.id === id)?.folder;
				return folder ? folderNow(id, folder, src.closed) : { artifacts: [], left: [] };
			}),
		);
		return { artifacts: all.flatMap((d) => d.artifacts), left: all.flatMap((d) => d.left) };
	};
}
