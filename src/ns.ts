// What an agent sees of its teammates' work. In Plan 9 each process has a namespace of its own: a file
// that was not bound into it is not there for it, and /proc/<n>/ns says what was. So it is in a run. An
// agent sees its own workspace, and nothing of a teammate's until that teammate opens it, with a post:
//
//	a copy     of its work, that it sends to those the post is to: a commit or, without git, the files
//	           of its folder as they were then
//	a space    a folder that agents agree to share: those that have agreed read and write there
//
// The run keeps what each agent has in a file, <run>/ns/<id>, one ndb entry with paths from the run's
// folder. It writes it before anyone hears of the post that opened something (controller/sharing.ts),
// the guards read it at each tool call (home.ts, guard.ts), and the run's files have it as agents/<id>/ns:
//
//	agent=worker-2
//		copy=worker-1 commit=3f2a9c1… post=14
//		copy=worker-3 files=9be1c0f… path=copies/worker-3/9be1c0ffee12 post=17
//		space=parser path=shared/parser with=worker-1 post=19
//		gone=worker-4
//
// What is on the team's branch is the team's, so everyone sees it. The work of an agent that is gone is
// open too, since nobody can ask for it any more. Like the other guards, this keeps a model from a
// mistake; it is no wall, since all agents run as the same user.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { type Entry, formatEntry, type Pair, pairsOf, parseNdb } from "./ndb.ts";
import { inside, landsAt } from "./paths.ts";
import type { BoardEntry, MemberId } from "./types.ts";

/** A copy of a teammate's work that an agent was sent. */
export interface Copy {
	by: MemberId;
	/** What it is, as the post says it (board/work.ts): "commit <sha>" or, without git, "files <hash>". */
	what: string;
	/** The post that sent it. */
	post: number;
}

/** A space that an agent shares. */
export interface Space {
	name: string;
	/** The others that have agreed to share it. */
	with: MemberId[];
	/** The post that opened it to the agent. */
	post: number;
}

export interface Namespace {
	agent: MemberId;
	/** The oldest first. */
	copies: Copy[];
	spaces: Space[];
	/** The teammates that do not run any more. */
	gone: MemberId[];
}

export const emptyNs = (agent: MemberId): Namespace => ({ agent, copies: [], spaces: [], gone: [] });

/** The file that says what an agent sees, in the folder of its run. */
export const nsFile = (run: string, id: MemberId): string => join(run, "ns", id);
/** The folder of the run that a namespace's file is of. */
const runOf = (file: string): string => dirname(dirname(file));

/** Where a run keeps a copy of an agent's files, from the run's folder. */
export const copyPath = (by: MemberId, hash: string): string => join("copies", by, hash.slice(0, 12));
/** Where a space is, from the run's folder. */
export const spacePath = (name: string): string => join("shared", name);
/** Where the files of a copy are, from the run's folder; undefined for a commit, which is in git. */
const pathOf = ({ by, what }: Copy): string | undefined =>
	what.startsWith("files ") ? copyPath(by, what.slice(6)) : undefined;

export function nsText({ agent, copies, spaces, gone }: Namespace): string {
	const line = (...pairs: [string, string | undefined][]): Pair[] =>
		pairs.flatMap(([attr, val]) => (val ? [{ attr, val }] : []));
	const entry: Entry = [
		line(["agent", agent]),
		...copies.map((c) => {
			const [kind = "", id = ""] = c.what.split(" ");
			return line(["copy", c.by], [kind, id], ["path", pathOf(c)], ["post", String(c.post)]);
		}),
		...spaces.map((s) =>
			line(["space", s.name], ["path", spacePath(s.name)], ...s.with.map((id): [string, string] => ["with", id]), [
				"post",
				String(s.post),
			]),
		),
		...gone.map((id) => line(["gone", id])),
	];
	return formatEntry(entry);
}

export function parseNs(text: string): Namespace {
	const entry = parseNdb(text)[0] ?? [];
	const ns = emptyNs(pairsOf(entry).find((p) => p.attr === "agent")?.val ?? "");
	for (const line of entry) {
		const get = (attr: string) => line.find((p) => p.attr === attr)?.val;
		const [first] = line;
		const post = Number(get("post"));
		if (first?.attr === "copy") {
			const kind = get("commit") ? "commit" : "files";
			ns.copies.push({ by: first.val, what: `${kind} ${get(kind) ?? ""}`, post });
		} else if (first?.attr === "space")
			ns.spaces.push({ name: first.val, with: line.flatMap((p) => (p.attr === "with" ? [p.val] : [])), post });
		else if (first?.attr === "gone") ns.gone.push(first.val);
	}
	return ns;
}

/** What an agent sees now, by its file. When that cannot be read, nothing was opened to it. */
export function readNs(file: string): Namespace {
	try {
		return parseNs(readFileSync(file, "utf8"));
	} catch {
		return emptyNs(basename(file));
	}
}

/** The folders of the spaces that an agent shares, where it may write too. */
export const spacesIn = (file: string): string[] =>
	readNs(file).spaces.map((s) => join(runOf(file), spacePath(s.name)));

// ── What is closed ───────────────────────────────────────────────────────────

/** How an agent gets to see a teammate's work. `landed`: the team's branch, in a run that has one. */
const askFor = (who: MemberId, landed: string | undefined): string =>
	`Ask @${who} on the board to ${landed ? `land its work on \`${landed}\`, to ` : ""}send you a copy, or to share a space with you.${landed ? ` A file that is on \`${landed}\` already may not be @${who}'s.` : ""}`;

/** The folders of a run that have one for each agent. */
const WORKPLACES: ReadonlySet<string> = new Set(["worktrees", "folders", "scratch", "kept"]);

const real = (p: string) => landsAt(p) ?? p;

/** The agents of a run, by its folder: those that have a namespace there. */
const agentsOf = (run: string): MemberId[] => {
	try {
		// The run writes one as <id>.new first.
		return readdirSync(dirname(nsFile(run, "any")))
			.filter((id) => !id.includes("."))
			.sort();
	} catch {
		return [];
	}
};

/**
 * For the agent whose namespace is in `file`: why a path is work that a teammate has not opened to it,
 * or undefined when it is not. Symbolic links are followed, so a link does not hide one.
 */
export function closedWork(file: string, landed?: string): (abs: string) => string | undefined {
	const run = real(runOf(file));
	const self = basename(file);
	return (abs) => {
		const p = real(abs);
		if (p !== dirname(run) && !inside(run, p)) return undefined;
		const [part = "", name = ""] = relative(run, p).split(sep);
		if (name === self && (WORKPLACES.has(part) || part === "copies")) return undefined;
		const ns = readNs(file);
		const paths = [...ns.copies.flatMap((c) => pathOf(c) ?? []), ...ns.spaces.map((s) => spacePath(s.name))];
		const opened = [...new Set(paths)].map((path) => join(run, path));
		if (opened.some((dir) => inside(dir, p))) return undefined;
		// A folder that has everyone's in it is closed as a whole: what a command does there cannot be told.
		const all = p === run || !inside(run, p) || (!name && (WORKPLACES.has(part) || /^(copies|shared)$/.test(part)));
		if (all) {
			const instead = opened.length
				? `Look in what is open to you: ${opened.join(", ")}.`
				: "Nothing of theirs is open to you yet: ask on the board for a copy.";
			return `${abs} has the work of every agent of the run in it, and each sees only its own and what others have opened to it. ${instead}`;
		}
		if (part === "ns") return `${abs} says what an agent sees of its teammates' work: only the run uses it.`;
		if (part === "shared") return `${abs} is a space that other agents share, and you have not agreed on it with them.`;
		// An agent's name right in the run's folder is a guess at where it works. What anyone has put there,
		// by the same mistake, is not its work.
		const guess = part !== self && existsSync(nsFile(run, part));
		if (!guess && !WORKPLACES.has(part) && part !== "copies") return undefined;
		const who = guess ? part : name;
		if (ns.gone.includes(who)) return undefined;
		const sent = ns.copies.findLast((c) => c.by === who);
		if (sent) {
			const sha = shortWhat(sent.what).replace("commit ", "");
			const see = sent.what.startsWith("commit ")
				? `see its files with git show ${sha}:<path>, or git checkout --detach ${sha}`
				: `its files are in ${join(run, pathOf(sent)!)}`;
			// The folder of its copies has those that it sent to others too.
			const what =
				part === "copies" ? `has what @${who} sent to anyone` : `is ${guess ? "not " : ""}where @${who} works`;
			return `${abs} ${what}. You see the copy that it sent you in #${sent.post}: ${see}. For its work as it is now, ask @${who} for another.`;
		}
		if (guess) return `${abs} is not where @${who} works, and nothing in it is its work. ${askFor(who, landed)}`;
		// A name that the agent made up: there is no one to ask.
		const agents = agentsOf(run);
		if (agents.length && !agents.includes(who))
			return `${abs} is no one's work, since there is no @${who} in this run. Its agents are ${agents.map((id) => `@${id}`).join(", ")}.`;
		return `${abs} is @${who}'s work, which no one else sees until @${who} opens it to them. ${askFor(who, landed)}`;
	};
}

/** What git has of a run, for the agent whose namespace is `ns`. */
export interface RunBranches {
	/** Where git runs. */
	cwd: string;
	/** What the names of the run's branches start with: `swarm/<run-id>/`. */
	refs: string;
	/** The agent's own branch, if it has one. */
	own?: string;
	/** The team's branch. */
	team: string;
	/** Every member's own branch. */
	branches: readonly string[];
	ns: Namespace;
	env?: NodeJS.ProcessEnv;
}

/** Git commands that give the names of commits, and nothing of what is in them. */
const NAMES_ONLY: ReadonlySet<string> = new Set([
	"branch",
	"describe",
	"for-each-ref",
	"merge-base",
	"name-rev",
	"push",
	"rev-list",
	"rev-parse",
	"show-branch",
	"show-ref",
	"status",
	"worktree",
]);

/** Git's options that print what a commit changed. */
const PATCH = /^(-p|-u|-c|--cc|--patch(-with-.*)?|-U\d*|--unified(=.*)?|-L.*|-m|--binary)$/;

/**
 * Why a git command would show, or take, commits that are on teammates' branches alone and that they have
 * not opened to the agent; undefined when it does not. `words` are the subcommand and its arguments.
 */
export function closedCommits(words: readonly string[], run: RunBranches): string | undefined {
	const [sub = "", ...args] = words;
	if (NAMES_ONLY.has(sub)) return undefined;
	const { refs, own, team, ns } = run;
	const git = (...argv: string[]): string | undefined => {
		try {
			return execFileSync("git", argv, {
				cwd: run.cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				...(run.env ? { env: run.env } : {}),
			}).trim();
		} catch {
			return undefined;
		}
	};
	const memberOf = (branch: string): MemberId => branch.slice(refs.length);
	const closed = run.branches.filter((b) => b !== own && b !== team && !ns.gone.includes(memberOf(b)));
	const every = args.find((a) => /^--(all|branches|glob)(=.*)?$/.test(a));
	if (
		every &&
		closed.length &&
		(/^(show|format-patch|bundle|fast-export)$/.test(sub) || args.some((a) => PATCH.test(a)))
	)
		return `git ${sub} ${every} shows the work of every agent of the run, and each sees only its own and what others have opened to it. Name the branch you need: ${own ? `yours, \`${own}\`, or ` : ""}\`${team}\`.`;
	/** Whether commit `a` is in the history of `b`. */
	const has = (b: string, a: string) => git("merge-base", "--is-ancestor", a, b) !== undefined;
	// The revisions that the words name: a..b, a...b, ^a, a~2, a:path, --source=a. One that ends in a variable,
	// as in a loop, may be any branch that begins so.
	const revs = args
		.flatMap((word) => word.replace(/^--?[\w-]+=/, "").split(/\.{2,3}|:/))
		.map((part) => part.replace(/^[\^+]?(refs\/heads\/)?/, ""))
		.flatMap((rev) =>
			rev.startsWith(refs) && rev.endsWith("*") ? run.branches.filter((b) => b.startsWith(rev.slice(0, -1))) : rev,
		);
	for (const rev of revs) {
		const name = rev.replace(/([~^]|@\{).*$/, "");
		if (!name.startsWith(refs) && !/^[0-9a-f]{7,64}$/i.test(name)) continue;
		// `a~2` is the commit that it says, which may be open when a itself is not. `a^!` and the like name several.
		const [sha] = [rev, name].flatMap((r) => git("rev-parse", "--verify", "-q", `${r}^{commit}`) || []);
		if (!sha) continue;
		const holders = (git("for-each-ref", "--contains", sha, "--format=%(refname)", `refs/heads/${refs}`) ?? "")
			.split("\n")
			.map((ref) => ref.replace(/^refs\/heads\//, ""));
		if (holders.includes(team) || (own && holders.includes(own))) continue;
		const its = closed.find((b) => holders.includes(b));
		if (!its || has("HEAD", sha)) continue;
		const sent = ns.copies.flatMap(({ what }) => (what.startsWith("commit ") ? [what.slice(7)] : []));
		if (sent.some((c) => c === sha || has(c, sha))) continue;
		const who = memberOf(its);
		return `${rev === its ? `${its} has commits that are` : `commit ${sha.slice(0, 7)} is`} @${who}'s work alone, which no one else sees until @${who} opens it to them. ${askFor(who, team)}`;
	}
	return undefined;
}

// ── In words ─────────────────────────────────────────────────────────────────

/** What a post opens, for the reader whose namespace is in `file`; none when it opens nothing. */
export function openedWords(e: Pick<BoardEntry, "seq" | "to" | "copy" | "share">, file: string | undefined): string[] {
	if (!e.copy && !e.share) return [];
	const ns = file ? readNs(file) : emptyNs("");
	const at = (path: string) => join(file ? runOf(file) : "", path);
	const words: string[] = [];
	if (e.copy) {
		const copy = ns.copies.find((c) => c.post === e.seq);
		const path = copy && pathOf(copy);
		if (path) words.push(`sends you a copy of its files: ${at(path)}`);
		else if (copy) words.push(`sends you a copy of its work: ${shortWhat(copy.what)}`);
		else words.push("with a copy of its work for those it is to");
	}
	if (e.share) {
		if (ns.spaces.some((s) => s.name === e.share)) words.push(`in the space ${e.share}: ${at(spacePath(e.share))}`);
		else if (e.to.includes(ns.agent))
			words.push(`offers you the space ${e.share}: to agree, answer it with share ${e.share}`);
		else words.push(`about the space ${e.share}`);
	}
	return words;
}

/** "commit 3f2a9c1", for "commit 3f2a9c1…" in full. */
export const shortWhat = (what: string): string => what.replace(/^(commit) ([0-9a-f]{7}).*/, "$1 $2");
