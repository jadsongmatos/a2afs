// The bash guardrail for swarm members: a best-effort read of a bash command that refuses what
// would leave the member's workspace or move the user's checkout. The session's agent has one too: what is
// another agent's, and while a run goes what is the members' to do. It reads the command's words, not
// what they do at run time, so a script in a file, a variable it cannot expand or another program's own
// file writes are not caught. The controller also pins git to the member's worktree (GIT_DIR and
// GIT_WORK_TREE), so a git command the guard misses still acts on the member's own checkout.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { asTheUserRuns, inProject, inside, landsAt, ownCopy } from "./paths.ts";

export interface GuardContext {
	/** The member's workspace: its worktree, or its own folder. */
	cwd: string;
	/** Its private scratch folder ($TMPDIR). */
	scratch?: string;
	/**
	 * The run's branch namespace (`swarm/<run-id>/`): the only branches a member may create, move or
	 * push to. Unset for a member without a worktree of its own, which gets no git rules.
	 */
	refs?: string;
	/** The member's own branch; unset for a read-only member, whose checkout stays detached. */
	own?: string;
	/** The run's team branch, `swarm/<run-id>/main`. */
	team?: string;
	/**
	 * Every member's own branch in this run. Only its owner may check it out, reset or delete it.
	 * When unset, every existing branch of the run other than the member's own counts as a teammate's.
	 */
	branches?: string[];
	env?: NodeJS.ProcessEnv;
	/** Whether `name` is a local branch (refs/heads/<name>). Defaults to asking git in `cwd`. */
	isBranch?: (name: string) => boolean;
	/** The member's own folder (home.ts), where it may also write: its SOUL.md and memory.md. */
	home?: string;
	/** The top of the user's checkout or project folder, whose files have their place in the workspace too. */
	project?: string;
	/** Why a path is another agent's alone (home.ts othersFiles, ns.ts closedWork); no command may name one. */
	others?: (abs: string) => string | undefined;
	/** Why a git command, its subcommand first, shows work that a teammate has not opened (ns.ts closedCommits). */
	commits?: (words: readonly string[]) => string | undefined;
	/** The folders of the spaces that it shares with teammates, where it may also write (ns.ts). */
	spaces?: readonly string[];
}

/**
 * One simple command: its words (quotes removed), the files its redirections write and read, what its
 * here-documents say, and the subshells it runs in (outermost first; empty in the command's own
 * shell). A `cd` changes the folder only for later commands of the same subshell.
 */
interface Simple {
	words: Word[];
	writes: Word[];
	reads: Word[];
	texts: string[];
	shell: number[];
}

/**
 * A word after quote removal. `dynamic`: it has a command substitution or a variable not expanded, and
 * `known` is its text before the first of them.
 */
interface Word {
	text: string;
	dynamic: boolean;
	known?: string;
}

const SEPARATORS = new Set(["&&", "||", ";", "\n", ";;"]);

/**
 * Split a bash command into simple commands, in the order bash runs them. Handles quotes, escapes,
 * comments, redirections, here-documents (kept as text), and `$(...)` / backticks (their inner commands
 * come first, as they run first). `( ... )`, command substitutions and each side of a pipe or `&`
 * run in a subshell of their own, which each command's `shell` records. Variables are expanded
 * from `vars` when known; others leave the word dynamic.
 */
export function parseBash(
	src: string,
	vars: Record<string, string | undefined> = {},
	ids = { next: 0 },
	outer: number[] = [],
): Simple[] {
	const out: Simple[] = [];
	const stack = [...outer];
	const simple = (): Simple => ({ words: [], writes: [], reads: [], texts: [], shell: [] });
	let cur = simple();
	let i = 0;
	const heredocs: { tag: string; of: Simple }[] = [];
	let pendingWrite = false;
	let pendingRead = false;
	let pendingSkip = false;
	let pendingHeredoc: "" | "<<" | "<<-" = "";
	/** The command now ending is the right side of a pipe: it runs in a subshell. */
	let piped = false;
	const sub = () => [...stack, ++ids.next];
	/**
	 * End the current command; true when it had words. `then`: what follows it. A pipe runs both
	 * sides in subshells; `&` runs the command before it in one, and the next in this shell.
	 */
	const flush = (then?: "pipe" | "background"): boolean => {
		const had = cur.words.length + cur.writes.length + cur.reads.length > 0;
		if (had) {
			cur.shell = piped || then ? sub() : [...stack];
			out.push(cur);
		}
		cur = simple();
		piped = then === "pipe";
		// A redirection with no word before an operator: `<(cmd)` and `>(cmd)` are process substitutions.
		pendingWrite = false;
		pendingRead = false;
		pendingSkip = false;
		return had;
	};
	const nested = (inner: string) => out.push(...parseBash(inner, vars, ids, sub()));
	const push = (w: Word) => {
		if (pendingHeredoc) {
			heredocs.push({ tag: `${pendingHeredoc === "<<-" ? "-" : ""}${w.text}`, of: cur });
			pendingHeredoc = "";
		} else if (pendingWrite) {
			cur.writes.push(w);
			pendingWrite = false;
		} else if (pendingRead) {
			cur.reads.push(w);
			pendingRead = false;
		} else if (pendingSkip) pendingSkip = false;
		else cur.words.push(w);
	};
	const expand = (name: string): string | undefined => vars[name];
	// Read the inside of $( ... ) from j (just after the opening paren), returning its end.
	const subst = (j: number): number => {
		let depth = 1;
		let k = j;
		while (k < src.length && depth > 0) {
			const c = src[k]!;
			if (c === "\\") k += 2;
			else if (c === "'") {
				const e = src.indexOf("'", k + 1);
				k = e < 0 ? src.length : e + 1;
			} else {
				if (c === "(") depth++;
				else if (c === ")") depth--;
				k++;
			}
		}
		nested(src.slice(j, k - 1));
		return k;
	};
	while (i < src.length) {
		const c = src[i]!;
		if (c === "\n") {
			flush();
			i++;
			// The bodies of here-documents that started on the line just ended are text, not commands.
			while (heredocs.length) {
				const { tag, of } = heredocs.shift()!;
				const strip = tag.startsWith("-");
				const delim = strip ? tag.slice(1) : tag;
				const from = i;
				for (;;) {
					const e = src.indexOf("\n", i);
					const line = src.slice(i, e < 0 ? src.length : e);
					i = e < 0 ? src.length : e + 1;
					if ((strip ? line.replace(/^\t+/, "") : line) === delim || e < 0) break;
				}
				of.texts.push(src.slice(from, i));
			}
			continue;
		}
		if (c === " " || c === "\t") {
			i++;
			continue;
		}
		if (c === "#") {
			const e = src.indexOf("\n", i);
			i = e < 0 ? src.length : e;
			continue;
		}
		// Operators and redirections.
		const two = src.slice(i, i + 2);
		const three = src.slice(i, i + 3);
		if (three === "<<<") {
			pendingSkip = true;
			i += 3;
			continue;
		}
		if (three === "<<-" || two === "<<") {
			pendingHeredoc = three === "<<-" ? "<<-" : "<<";
			i += pendingHeredoc.length;
			continue;
		}
		if (two === "&&" || two === "||" || two === ";;") {
			flush();
			i += 2;
			continue;
		}
		if (two === "|&") {
			flush("pipe");
			i += 2;
			continue;
		}
		const fd = /^(\d*|&)(>>?|>\||<>?)(&)?/.exec(src.slice(i));
		if (fd && (fd[1] === "" || fd[1] === "&" || /^\d+$/.test(fd[1]!)) && (fd[1] !== "" || c === ">" || c === "<")) {
			i += fd[0].length;
			if (fd[3]) {
				// >&2, 2>&1, <&0: a descriptor, not a file.
				pendingSkip = true;
				continue;
			}
			if (fd[2]!.startsWith(">")) pendingWrite = true;
			else pendingRead = true;
			continue;
		}
		if (c === "|" || c === "&") {
			flush(c === "|" ? "pipe" : "background");
			i++;
			continue;
		}
		if (c === "(") {
			flush();
			stack.push(++ids.next);
			i++;
			continue;
		}
		if (c === ")") {
			flush();
			if (stack.length > outer.length) stack.pop();
			i++;
			continue;
		}
		if (SEPARATORS.has(c)) {
			flush();
			i++;
			continue;
		}
		// A word.
		let text = "";
		/** Its text up to the first part that only bash can tell. */
		let known: string | undefined;
		while (i < src.length) {
			const ch = src[i]!;
			if (" \t\n;&|()<>".includes(ch)) break;
			if (ch === "\\") {
				if (src[i + 1] === "\n") i += 2;
				else {
					text += src[i + 1] ?? "";
					i += 2;
				}
			} else if (ch === "'") {
				const e = src.indexOf("'", i + 1);
				text += src.slice(i + 1, e < 0 ? src.length : e);
				i = e < 0 ? src.length : e + 1;
			} else if (ch === '"') {
				i++;
				while (i < src.length && src[i] !== '"') {
					const d = src[i]!;
					if (d === "\\" && i + 1 < src.length && '$`"\\\n'.includes(src[i + 1]!)) {
						text += src[i + 1];
						i += 2;
					} else if (d === "$" && src[i + 1] === "(") {
						i = subst(i + 2);
						known ??= text;
					} else if (d === "`") {
						const e = src.indexOf("`", i + 1);
						nested(src.slice(i + 1, e < 0 ? src.length : e));
						i = e < 0 ? src.length : e + 1;
						known ??= text;
					} else if (d === "$") {
						const m = /^\$(?:\{(\w+)\}|(\w+))/.exec(src.slice(i));
						const v = m ? expand(m[1] ?? m[2]!) : undefined;
						if (m && v !== undefined) text += v;
						else {
							if (m) known ??= text;
							text += m ? m[0] : "$";
						}
						i += m ? m[0].length : 1;
					} else {
						text += d;
						i++;
					}
				}
				i++;
			} else if (ch === "$" && src[i + 1] === "(") {
				i = subst(i + 2);
				known ??= text;
			} else if (ch === "`") {
				const e = src.indexOf("`", i + 1);
				nested(src.slice(i + 1, e < 0 ? src.length : e));
				i = e < 0 ? src.length : e + 1;
				known ??= text;
			} else if (ch === "$") {
				const m = /^\$(?:\{(\w+)\}|(\w+))/.exec(src.slice(i));
				const v = m ? expand(m[1] ?? m[2]!) : undefined;
				if (m && v !== undefined) text += v;
				else {
					if (m) known ??= text;
					text += m ? m[0] : "$";
				}
				i += m ? m[0].length : 1;
			} else {
				text += ch;
				i++;
			}
		}
		push(known === undefined ? { text, dynamic: false } : { text, dynamic: true, known });
	}
	flush();
	return out;
}

/** Stands for $PWD in a parsed word until the folder the command runs in is known. */
const PWD_MARK = "\u0000PWD\u0000";

/** Devices a command may write to wherever it runs. */
const DEVICES = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/** Wrappers that run the rest of their words as a command. */
const WRAPPERS = new Set(["command", "builtin", "exec", "nohup", "time", "nice", "sudo", "doas", "stdbuf"]);
/** Shell words that may come before a command: `if cd x; then ...`, `{ cd x; }`, `! git ...`. */
const RESERVED = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
/** Commands whose every operand is a file they change. */
const CHANGES_ALL = new Set(["rm", "rmdir", "mkdir", "touch", "truncate", "shred", "unlink"]);
/** Commands whose last operand (or -t DIR) is the file or folder they write. */
const CHANGES_LAST = new Set(["cp", "ln", "install", "rsync"]);
/** Git's own variables that say which repository and checkout it works on. */
const GIT_PIN = /^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY)$/;

/**
 * The paths a word may name: itself; what follows its first `=`, as in `--name=value` and `NAME=value`;
 * what follows the letter of an option, as in `-I<path>`; each part of a list with colons, such as
 * PYTHONPATH; and the socket of a 9P dial string written `unix!<path>` (plan9port's 9p -a). Of a path
 * with a wildcard, or with a part that only bash can tell, the folder that it is in, as far as it is known.
 */
function* named(w: Word): Generator<string> {
	/** A path as far as it is known. `more`: what follows it is not. */
	const sure = (path: string, more: boolean): string => {
		const wild = path.search(/[*?[{$]/);
		if (wild < 0 && !more) return path;
		const start = wild < 0 ? path : path.slice(0, wild);
		return start.slice(0, start.lastIndexOf("/") + 1);
	};
	const text = w.known ?? w.text;
	const values = [/^[\w.-]+=(.+)$/s, /^-\w((?:~|\.\.?)?\/.+)$/s].flatMap((re) => re.exec(text)?.[1] ?? []);
	for (const t of [text, ...values]) {
		const whole = t.replace(/^unix!/, "");
		const parts = whole.split(":");
		yield* parts.map((p, i) => sure(p, w.dynamic && i === parts.length - 1));
		if (parts.length > 1 && !w.dynamic && isOnePath(whole)) yield whole;
	}
}

/**
 * Whether a text with a colon in it is a path, not a list: there is something with the name that has the
 * colon. The folder that it is in says so, since this process may be the one that serves the thing itself (mount.ts).
 */
function isOnePath(text: string): boolean {
	const [, dir = "", name = ""] = /^((?:[^/:]*\/)*)([^/]*)/.exec(text) ?? [];
	try {
		return readdirSync(dir || ".").includes(name);
	} catch {
		return false;
	}
}

/** Programs that run a script that a command gives them, in a word of its own or as their input. */
const RUNS_SCRIPTS = /^(?:python[\d.]*|pypy3?|node|deno|bun|perl|ruby|php|bash|sh|zsh|dash|ksh)$/;

/** Every path that a command names: in its words, in its redirections, and in quotes in a script that it runs from there. */
function* namesOf({ words, writes, reads, texts }: Simple): Generator<string> {
	for (const w of [...words, ...writes, ...reads]) yield* named(w);
	if (!words.some((w) => RUNS_SCRIPTS.test(basename(w.text)))) return;
	for (const script of [...words.map((w) => w.text), ...texts])
		for (const [, , text] of script.matchAll(/(["'])((?:~|\.\.?)?\/[^"'\n]*)\1/g))
			yield* named({ text: text!, dynamic: false });
}

/** Why a command names another agent's private files, or work of a teammate that is closed, by `others`. */
function othersIn(
	s: Simple,
	pathOf: (w: Word) => string | undefined,
	others: (abs: string) => string | undefined,
): string | undefined {
	for (const text of namesOf(s)) {
		const abs = text ? pathOf({ text, dynamic: false }) : undefined;
		const why = abs === undefined ? undefined : others(abs);
		if (why) return `Refused: ${why}`;
	}
	return undefined;
}

const said = (words: Word[]): string[] => words.filter((w) => !w.dynamic).map((w) => w.text);

/** Words as far as they are known: one that only bash can tell the rest of ends in `*`. */
const asFar = (words: Word[]): string[] =>
	words.flatMap((w) => (w.known === undefined ? w.text : w.known ? `${w.known}*` : []));

/** The subcommand of a git command and what follows it; undefined when no word of the command is git. */
function gitWords(words: Word[]): string[] | undefined {
	let k = words.findIndex((w) => /^(.*\/)?git$/.test(w.text)) + 1;
	if (!k) return undefined;
	while (words[k]?.text.startsWith("-"))
		k += /^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(words[k]!.text) ? 2 : 1;
	return asFar(words.slice(k));
}

/**
 * The user's commands about keys (keys/session.ts) and the one that makes an agent (clone.ts), as a command that
 * starts a Pi of its own could give them.
 */
const USERS_COMMAND = /\/swarm[\s\\'"]+(revoke|new-key|clone)\b/;

/** Why a command names what only the user does, whichever agent runs it, or undefined. */
function usersCommand(command: string): string | undefined {
	const named = USERS_COMMAND.exec(command)?.[1];
	if (!named) return undefined;
	return named === "clone"
		? "Refused: /swarm clone is the user's: only they make a new agent of another, in their own session, and no agent's command names it."
		: "Refused: /swarm revoke and /swarm new-key are the user's: only they say whose key is believed, in their own session, and no agent's command names them.";
}

/**
 * For a session that is not a member's, such as the coordinator's: why a bash command names
 * another agent's private files (home.ts othersFiles) or work that it has not opened (ns.ts), or a
 * command that is the user's, or undefined.
 * Like bashRefusal, it reads the command's words: a script or program it runs is not checked.
 */
export function othersRefusal(
	command: string,
	cwd: string,
	others: (abs: string) => string | undefined,
	env: NodeJS.ProcessEnv = process.env,
	commits?: GuardContext["commits"],
): string | undefined {
	const usersOnly = usersCommand(command);
	if (usersOnly) return usersOnly;
	const home = env.HOME ?? homedir();
	const vars = { HOME: home, TMPDIR: env.TMPDIR, TMP: env.TMP, TEMP: env.TEMP, PWD: cwd };
	const pathOf = (w: Word): string | undefined => {
		if (w.dynamic) return undefined;
		let p = w.text;
		if (p === "~") p = home;
		else if (p.startsWith("~/")) p = home + p.slice(1);
		else if (p.startsWith("~")) return undefined;
		return resolve(cwd, p);
	};
	for (const s of parseBash(command, vars)) {
		const why = othersIn(s, pathOf, others);
		if (why) return why;
		const git = commits && gitWords(s.words);
		const closed = git && commits(git);
		if (closed) return `Refused: ${closed}`;
		const name = s.words[0]?.text.replace(/^.*\//, "");
		const k = s.words.findIndex((a) => a.text === "-c" || /^-\w*c$/.test(a.text));
		const script = name && SHELLS.has(name) && k > 0 ? s.words[k + 1]?.text : undefined;
		const inner = script === undefined ? undefined : othersRefusal(script, cwd, others, env, commits);
		if (inner) return inner;
	}
	return undefined;
}

/** What a guard says of each thing that a bash command does, as far as its words tell. A reason refuses the command. */
interface BashRules {
	/** What it names, in its words, its redirections and its here-documents. */
	names?: (s: Simple) => string | undefined;
	/** A file or folder that it writes, and what it does to it. */
	writes: (w: Word, what: string) => string | undefined;
	/** The folder that it goes to, which `w` names; the home folder when nothing does. */
	enters?: (abs: string, w: Word | undefined) => string | undefined;
	/** It says itself which repository or checkout git works on. */
	pins?: () => string | undefined;
	/** A git command: its words after `git`. */
	git: (args: Word[]) => string | undefined;
}

const operands = (words: Word[]) => {
	const out: Word[] = [];
	let opts = true;
	for (const w of words) {
		if (opts && w.text === "--") opts = false;
		else if (opts && w.text.startsWith("-") && w.text !== "-") continue;
		else out.push(w);
	}
	return out;
};

/** Reads bash commands word by word, starting in the folder `cwd`, and keeps track of the folder that each runs in. */
function bashReader(cwd: string, env: NodeJS.ProcessEnv) {
	const home = env.HOME ?? homedir();
	/** The folder the command being checked runs in; undefined when it cannot be told (`cd -`). */
	let at: string | undefined = cwd;
	// $PWD is resolved when each command runs, not when the whole line is read.
	const vars = {
		HOME: home,
		TMPDIR: env.TMPDIR,
		TMP: env.TMP,
		TEMP: env.TEMP,
		SWARMFS_SCRATCH: env.SWARMFS_SCRATCH,
		PWD: PWD_MARK,
	};
	const shown = (w: Word) => w.text.replaceAll(PWD_MARK, "$PWD");
	/** The absolute path a word names, or undefined when it cannot be told (a variable, `cd -`). */
	const pathOf = (w: Word): string | undefined => {
		if (w.dynamic) return undefined;
		let p = w.text;
		if (p.includes(PWD_MARK)) {
			if (at === undefined) return undefined;
			p = p.replaceAll(PWD_MARK, at);
		}
		if (p === "~") p = home;
		else if (p.startsWith("~/")) p = home + p.slice(1);
		else if (p.startsWith("~")) return undefined;
		if (isAbsolute(p)) return resolve(p);
		return at === undefined ? undefined : resolve(at, p);
	};
	/** The folder that a git command works in, and its words from the subcommand on. `pins`: it names a repository itself. */
	const gitIn = (args: Word[]) => {
		let k = 0;
		let dir = at;
		let pins = false;
		/** The folders that it names with -C. */
		const to: Word[] = [];
		while (k < args.length && args[k]!.text.startsWith("-")) {
			const t = args[k]!.text;
			if (t === "-C") {
				const w = args[k + 1];
				if (w) to.push(w);
				dir = w ? pathOf(w) : undefined;
				k += 2;
			} else if (t === "-c") k += 2;
			else {
				if (/^--(git-dir|work-tree)(=|$)/.test(t)) pins = true;
				k += /^--(git-dir|work-tree|namespace|config-env)$/.test(t) ? 2 : 1;
			}
		}
		return { dir, pins, to, words: args.slice(k) };
	};

	/**
	 * Check a command line run by the current shell. Each subshell starts in the folder its parent
	 * was in when it started, and its cd never changes its parent's folder.
	 */
	const read = (src: string, rules: BashRules): string | undefined => {
		const folders = new Map<string, string | undefined>([["", at]]);
		for (const s of parseBash(src, vars)) {
			const key = s.shell.join(".");
			if (!folders.has(key)) {
				let up = s.shell.slice(0, -1);
				while (!folders.has(up.join("."))) up = up.slice(0, -1);
				folders.set(key, folders.get(up.join(".")));
			}
			at = folders.get(key);
			const why = readSimple(s, rules);
			folders.set(key, at);
			if (why) return why;
		}
		at = folders.get("");
		return undefined;
	};

	const readSimple = (s: Simple, rules: BashRules): string | undefined => {
		const names = rules.names?.(s);
		if (names) return names;
		for (const w of s.writes) {
			const why = rules.writes(w, "writing to");
			if (why) return why;
		}
		let words = s.words;
		// Leading assignments, then wrappers such as env and command.
		for (;;) {
			const w = words[0];
			if (!w) return undefined;
			if (RESERVED.has(w.text)) {
				words = words.slice(1);
				continue;
			}
			const assign = /^(\w+)=/.exec(w.text);
			if (assign) {
				const why = GIT_PIN.test(assign[1]!) ? rules.pins?.() : undefined;
				if (why) return why;
				words = words.slice(1);
				continue;
			}
			if (w.text === "env") {
				let k = 1;
				while (k < words.length && (words[k]!.text.startsWith("-") || /^\w+=/.test(words[k]!.text))) {
					const t = words[k]!.text;
					const unset = t === "-u" || t === "--unset";
					const pins = /^\w+=/.test(t)
						? GIT_PIN.test(t.split("=")[0]!)
						: unset && GIT_PIN.test(words[k + 1]?.text ?? "");
					const why = pins ? rules.pins?.() : undefined;
					if (why) return why;
					k += unset || t === "-C" || t === "--chdir" ? 2 : 1;
				}
				words = words.slice(k);
				continue;
			}
			if (w.text === "timeout") {
				let k = 1;
				while (k < words.length && words[k]!.text.startsWith("-")) k++;
				words = words.slice(k + 1);
				continue;
			}
			if (WRAPPERS.has(w.text)) {
				words = words.slice(1);
				while (words[0]?.text.startsWith("-")) words = words.slice(1);
				continue;
			}
			break;
		}
		const name = words[0]!.text.replace(/^.*\//, "");
		const args = words.slice(1);
		if ((name === "unset" || name === "export") && args.some((a) => GIT_PIN.test(a.text.split("=")[0]!)))
			return rules.pins?.();
		if (SHELLS.has(name) || name === "eval") {
			const k = args.findIndex((a) => a.text === "-c" || /^-\w*c$/.test(a.text));
			const script = name === "eval" ? args.map((a) => a.text).join(" ") : k >= 0 ? args[k + 1]?.text : undefined;
			if (script === undefined) return undefined;
			// A child shell's cd ends with it; eval runs in this shell.
			const parent = at;
			const why = read(script, rules);
			if (name !== "eval") at = parent;
			return why;
		}
		if (name === "cd" || name === "pushd") {
			const target = operands(args)[0];
			if (target?.text === "-") {
				at = undefined;
				return undefined;
			}
			const abs = target ? pathOf(target) : home;
			if (abs === undefined) {
				at = undefined;
				return undefined;
			}
			const why = rules.enters?.(abs, target);
			if (why) return why;
			at = abs;
			return undefined;
		}
		if (name === "popd") {
			at = undefined;
			return undefined;
		}
		if (name === "tee") {
			for (const w of operands(args)) {
				const why = rules.writes(w, "writing to");
				if (why) return why;
			}
			return undefined;
		}
		if (CHANGES_ALL.has(name)) {
			for (const w of operands(args)) {
				const why = rules.writes(w, `${name}`);
				if (why) return why;
			}
			return undefined;
		}
		if (name === "mv") {
			const t = args.findIndex((a) => a.text === "-t" || a.text === "--target-directory");
			for (const w of [...operands(args), ...(t >= 0 && args[t + 1] ? [args[t + 1]!] : [])]) {
				const why = rules.writes(w, "mv");
				if (why) return why;
			}
			return undefined;
		}
		if (name === "sed" && args.some((a) => /^(-[nErsuz]*i|--in-place)/.test(a.text))) {
			// The files it edits in place come after its script, unless an option gave that.
			const given = args.map((a) => /^(-[nErsuz]*[ef]|--expression|--file)$/.test(a.text));
			const files = operands(args.filter((a, i) => a.text && !given[i - 1]));
			const scripted = given.includes(true) || args.some((a) => /^--(expression|file)=/.test(a.text));
			for (const w of scripted ? files : files.slice(1)) {
				const why = rules.writes(w, "sed -i");
				if (why) return why;
			}
			return undefined;
		}
		if (CHANGES_LAST.has(name)) {
			const t = args.findIndex((a) => a.text === "-t" || a.text === "--target-directory");
			const dest = t >= 0 ? args[t + 1] : operands(args).at(-1);
			return dest ? rules.writes(dest, name) : undefined;
		}
		if (name === "git") return rules.git(args);
		return undefined;
	};

	return { shown, pathOf, gitIn, read };
}

/**
 * Why a member's bash command is refused, or undefined when the guard sees nothing wrong. It
 * refuses: changing folder (cd, pushd, git -C) out of the workspace and scratch folder; writing
 * files outside them (redirections, tee, cp, mv, rm, mkdir, touch and the like); overriding where
 * git works (GIT_DIR, --git-dir, --work-tree); and, for a member with a worktree, git commands that
 * put its checkout on any branch but its own (a read-only member's stays detached), create, reset
 * or delete the team's, a teammate's or a branch outside the run, push anything but a fast-forward
 * to the team branch, write the shared config (git config, remotes, upstreams, submodule init),
 * use the stash (shared with the user's checkout), or change worktrees. A read-only member pushes
 * nothing.
 */
export function bashRefusal(command: string, ctx: GuardContext): string | undefined {
	const usersOnly = usersCommand(command);
	if (usersOnly) return usersOnly;
	const env = ctx.env ?? process.env;
	const spaces = ctx.spaces ?? [];
	const roots = [ctx.cwd, ...(ctx.scratch ? [ctx.scratch] : []), ...(ctx.home ? [ctx.home] : []), ...spaces].map(
		(r) => landsAt(r) ?? r,
	);
	const where = `your workspace (${ctx.cwd})${ctx.scratch ? ` or your scratch folder ($TMPDIR, ${ctx.scratch})` : ""}${spaces.length ? ` or a space you share (${spaces.join(", ")})` : ""}`;
	const isBranch =
		ctx.isBranch ??
		((name: string) => {
			try {
				execFileSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], {
					cwd: ctx.cwd,
					env,
					stdio: "ignore",
				});
				return true;
			} catch {
				return false;
			}
		});
	const { shown, pathOf, gitIn, read } = bashReader(ctx.cwd, env);
	const allowed = (abs: string) => {
		if (DEVICES.test(abs)) return true;
		const real = landsAt(abs);
		return real !== undefined && roots.some((r) => inside(r, real));
	};
	/** Whether `dir` is in a git repository nested in the workspace or scratch folder. */
	const nested = (dir: string) => {
		const real = landsAt(dir);
		if (real === undefined) return false;
		for (const r of roots) {
			if (!inside(r, real)) continue;
			for (let p = real; p !== r && inside(r, p); p = dirname(p)) if (existsSync(join(p, ".git"))) return true;
		}
		return false;
	};
	const writeRefusal = (w: Word, what: string): string | undefined => {
		const abs = pathOf(w);
		if (abs === undefined || allowed(abs)) return undefined;
		const rule =
			"Write files only there: put temporary files in $TMPDIR, not /tmp, and name project files by their path relative to your workspace.";
		return `Refused: ${what} ${shown(w)} is outside ${where}. ${ownCopy(abs, ctx.cwd, ctx.project) ?? rule}`;
	};

	const pinRefusal = () =>
		`Refused: git is pinned to your own checkout (${ctx.cwd}) for this run; do not override GIT_DIR, GIT_WORK_TREE, --git-dir or --work-tree. Run git in your workspace.`;

	const nameOf = (ref: string) => ref.replace(/^\+/, "").replace(/^refs\/heads\//, "");
	const inRun = (ref: string) => {
		const b = nameOf(ref);
		return ctx.refs !== undefined && b.startsWith(ctx.refs) && b.length > ctx.refs.length;
	};
	/** The team branch or a teammate's: only landing pushes (fast-forwards) may move the team branch. */
	const theirs = (b: string) =>
		b === ctx.team || (inRun(b) && b !== ctx.own && (ctx.branches ? ctx.branches.includes(b) : isBranch(b)));
	/** A branch this member may create, reset or delete: its own, or another of the run's that is nobody else's. */
	const mine = (ref: string) => {
		const b = nameOf(ref);
		return b === ctx.own || (inRun(b) && !theirs(b));
	};
	const team = ctx.team ?? `${ctx.refs}main`;
	const detachCmd = `git checkout --detach ${team}`;
	const branchRule = () =>
		ctx.own
			? `Stay on your branch ${ctx.own}`
			: `Keep your checkout detached: you check commits, you do not commit. To test the team's latest commit, run ${detachCmd} (${team} is a branch, not a folder), run the tests, then sign off naming the SHA that git rev-parse HEAD prints`;
	/** For a read-only member: the one way to test what the team landed. */
	const latestHint = () =>
		ctx.refs && !ctx.own
			? ` To test the team's latest commit, run ${detachCmd} in your workspace: ${team} is a branch, not a folder.`
			: "";
	const lookRule = "to look at another commit use git show <sha>:<file>, or git checkout --detach <sha>";
	const notMine = (what: string, b: string) =>
		`Refused: ${what} would change ${b}, which is ${
			b === ctx.team
				? "the team branch: work lands on it only by git push . HEAD:<it>, which fast-forwards"
				: theirs(b)
					? "a teammate's branch"
					: `not one of this run's branches (${ctx.refs}…)`
		}. ${branchRule()}.`;
	/** Putting the checkout on branch `b` (creating or resetting it first, perhaps): only the member's own. */
	const attach = (sub: string, b: string): string | undefined => {
		const name = nameOf(b);
		if (ctx.own && name === ctx.own) return undefined;
		const why = ctx.own
			? `would move your checkout off your branch ${ctx.own}`
			: "would put your detached checkout on a branch";
		return `Refused: git ${sub} ${b} ${why}${inRun(name) ? "" : `, and ${name} is not one of this run's branches (${ctx.refs}…)`}. ${branchRule()}; ${lookRule}.${name === ctx.team ? ` Never check out ${ctx.team}: a checked-out branch refuses everyone's pushes.` : ""}`;
	};
	const sharedConfig = (what: string) =>
		`Refused: ${what} writes the repository's config, which the user's checkout shares. Leave git's settings, remotes and upstreams as they are: land work with git push . HEAD:${team}, and if the push is refused, rebase and try again, or ask on the board.`;

	const cdRefusal = (abs: string, w: Word | undefined): string | undefined => {
		if (allowed(abs)) return undefined;
		const elsewhere = "Run every command there; to read files elsewhere, name them by path (cat <path>)";
		const how = ctx.refs
			? `${elsewhere}, and to see another commit use git show <sha>:<file> or git checkout --detach <sha> in your own workspace.${latestHint()}`
			: `${elsewhere}.${ctx.project && (inProject(abs, ctx.project) || landsAt(abs) === landsAt(ctx.project)) ? ` ${asTheUserRuns(ctx.project)}` : ""}`;
		return `Refused: cd ${w ? `${shown(w)} ` : ""}leaves ${where}. ${how}`;
	};

	const gitRefusal = (all: Word[]): string | undefined => {
		const { dir, pins, to, words } = gitIn(all);
		for (const w of to) {
			const abs = pathOf(w);
			if (abs !== undefined && !allowed(abs))
				return `Refused: git -C ${shown(w)} is outside ${where}. Git works only on your own checkout in this run: read other commits with git show <ref>:<file> or git log <ref>.`;
		}
		if (pins) return pinRefusal();
		const sub = words[0]?.text;
		const args = words.slice(1);
		if (!sub || ctx.refs === undefined) return undefined;
		// In a repository nested in the workspace (a submodule, a test's own repository), git works on
		// that repository, not the run's: its branches and config are not the ones these rules keep.
		if (dir !== undefined && nested(dir)) return undefined;
		const closed = ctx.commits?.(asFar(words));
		if (closed) return `Refused: ${closed}`;
		const ops = operands(args).map((w) => w.text);
		const has = (...flags: string[]) =>
			args.some((a) => flags.includes(a.text) || flags.some((f) => f.endsWith("=") && a.text.startsWith(f)));

		if (sub === "checkout" || sub === "switch") {
			const dd = args.findIndex((a) => a.text === "--");
			const before = dd >= 0 ? args.slice(0, dd) : args;
			// Restoring files (`git checkout [<tree-ish>] -- <paths>`) leaves HEAD where it is.
			if (sub === "checkout" && dd >= 0) return undefined;
			if (before.some((a) => a.text === "--detach" || (sub === "switch" && a.text === "-d"))) return undefined;
			// -b/-B/-c/-C/--orphan create (or reset) a branch and check it out.
			const create = before.findIndex((a) => ["-b", "-B", "-c", "-C", "--orphan"].includes(a.text));
			if (create >= 0) return attach(`${sub} ${before[create]!.text}`, before[create + 1]?.text ?? "");
			const target = operands(before)[0]?.text;
			// --track makes a local branch named after the remote one and checks it out.
			if (target && before.some((a) => a.text === "-t" || a.text === "--track"))
				return attach(sub, target.replace(/^(refs\/remotes\/)?[^/]+\//, ""));
			if (!target || target === ctx.own) return undefined;
			if (target === "-" || sub === "switch" || isBranch(nameOf(target))) return attach(sub, target);
			return undefined;
		}
		if (sub === "rebase") {
			// `git rebase <upstream> <branch>` checks out <branch> first.
			const valued = new Set(["--onto", "-s", "--strategy", "-X", "--strategy-option", "-x", "--exec"]);
			const names: string[] = [];
			for (let j = 0; j < args.length; j++) {
				const t = args[j]!.text;
				if (valued.has(t)) j++;
				else if (!t.startsWith("-")) names.push(t);
			}
			const target = has("--root") ? names[0] : names[1];
			if (target && target !== ctx.own && isBranch(nameOf(target))) return attach(sub, target);
			return undefined;
		}
		if (sub === "branch") {
			if (
				has(
					"-u",
					"--set-upstream-to",
					"--set-upstream-to=",
					"--unset-upstream",
					"--edit-description",
					"-t",
					"--track",
					"--track=",
				)
			)
				return sharedConfig("git branch --set-upstream-to, --unset-upstream, --track or --edit-description");
			const listing = has("--list", "-l", "-a", "-r", "--all", "--remotes", "--show-current");
			const valued = new Set([
				"--contains",
				"--no-contains",
				"--merged",
				"--no-merged",
				"--points-at",
				"--format",
				"--sort",
			]);
			const names: string[] = [];
			for (let j = 0; j < args.length; j++) {
				const t = args[j]!.text;
				if (valued.has(t)) j++;
				else if (!t.startsWith("-")) names.push(t);
			}
			const deletes = has("-d", "-D", "--delete");
			const moves = has("-m", "-M", "--move");
			const copies = has("-c", "-C", "--copy");
			const force = has("-f", "--force");
			if (!deletes && !moves && !copies && !force && (listing || names.length === 0)) return undefined;
			if ((moves || force) && names.length === 0)
				return `Refused: git branch ${moves ? "-m" : "-f"} with no branch name changes the branch you are on. ${branchRule()}.`;
			// The branches changed: every name deleted; for a move, the old (the current one when only one
			// name is given) and the new; for a copy, the new; otherwise the one created or reset.
			const changed = deletes
				? names
				: moves
					? names.length === 1
						? [ctx.own ?? "HEAD", names[0]!]
						: names.slice(0, 2)
					: copies
						? names.slice(-1)
						: names.slice(0, 1);
			for (const b of changed) {
				if (!mine(b) || ((deletes || moves) && b === ctx.own)) return notMine("git branch", nameOf(b));
			}
			return undefined;
		}
		if (sub === "update-ref" || sub === "symbolic-ref") {
			if (sub === "update-ref" && has("--stdin"))
				return `Refused: git update-ref --stdin changes refs this guard cannot see. ${branchRule()}.`;
			if (sub === "symbolic-ref" && ops.length < 2 && !has("-d", "--delete")) return undefined;
			if (sub === "symbolic-ref")
				return `Refused: git symbolic-ref would repoint ${ops[0]}. ${branchRule()}; ${lookRule}.`;
			const ref = ops.find((o) => o.startsWith("refs/") || o === "HEAD");
			if (!ref || ref === "HEAD") return undefined;
			if (!ref.startsWith("refs/heads/"))
				return `Refused: git update-ref may change only this run's branches (refs/heads/${ctx.refs}…), not ${ref}. ${branchRule()}.`;
			return mine(ref) ? undefined : notMine("git update-ref", nameOf(ref));
		}
		if (sub === "push" || sub === "fetch" || sub === "pull") {
			if ((sub === "push" && has("-u")) || has("--set-upstream")) return sharedConfig(`git ${sub} --set-upstream`);
			if (sub === "pull") return undefined;
			if (has("--all", "--mirror", "--branches", "--prune", "--prune-tags", "-p"))
				return `Refused: git ${sub} with --all, --mirror or --prune changes branches outside this run. Name the branch: git push . HEAD:${team}.`;
			if (sub === "push" && !ctx.own)
				return `Refused: you check commits; you do not land them. Post failing cases to the commit's owner, or sign off naming the SHA you tested. ${branchRule()}.`;
			const forced = has("-f", "--force", "--force-with-lease", "--force-with-lease=", "--force-if-includes");
			const deleting = has("--delete", "-d");
			for (const spec of ops.slice(1)) {
				if (sub === "fetch" && !spec.includes(":")) continue;
				const dst = spec.includes(":") ? spec.slice(spec.lastIndexOf(":") + 1) : spec;
				if (!dst || dst === "HEAD" || dst.startsWith("refs/tags/") || dst.startsWith("refs/remotes/")) continue;
				if (sub === "push" && !spec.includes(":") && /^[0-9a-f]{7,40}$/.test(dst)) continue;
				const b = nameOf(dst);
				if (!inRun(b))
					return `Refused: git ${sub} would update ${dst}, which is not one of this run's branches (${ctx.refs}…). Land work with git push . HEAD:${team}; if the push is refused, rebase and try again, or ask on the board.`;
				// Landing on the team branch: a fast-forward only, never forced or deleted.
				if (b === ctx.team && !forced && !deleting && !spec.startsWith("+") && !spec.startsWith(":")) continue;
				if (!mine(b) || (b === ctx.own && deleting))
					return b === ctx.team
						? `Refused: git ${sub} would force, delete or rewrite ${b}, and landed work would be lost. Land work only with git push . HEAD:${b}; if it is refused, rebase onto ${b} and push again.`
						: notMine(`git ${sub}`, b);
			}
			return undefined;
		}
		if (sub === "remote") {
			const verb = ops[0];
			if (verb === undefined || ["show", "get-url"].includes(verb)) return undefined;
			return sharedConfig(`git remote ${verb}`);
		}
		if (sub === "submodule") {
			const verb = ops[0];
			if (verb === undefined || ["status", "summary", "foreach"].includes(verb)) return undefined;
			if (verb === "update" && !has("--init")) return undefined;
			return sharedConfig(`git submodule ${verb}${verb === "update" ? " --init" : ""}`);
		}
		if (sub === "sparse-checkout") {
			if (ops[0] === undefined || ops[0] === "list") return undefined;
			return sharedConfig(`git sparse-checkout ${ops[0]}`);
		}
		if (sub === "config") {
			const reads = has(
				"--get",
				"--get-all",
				"--get-regexp",
				"--get-urlmatch",
				"--list",
				"-l",
				"--show-origin",
				"--show-scope",
				"--name-only",
			);
			const writes = has(
				"--unset",
				"--unset-all",
				"--add",
				"--replace-all",
				"--remove-section",
				"--rename-section",
				"--edit",
				"-e",
			);
			const verb = ops[0];
			if (verb === "get" || verb === "list") return undefined;
			if (!writes && (reads || ops.length <= 1)) return undefined;
			return sharedConfig("git config");
		}
		if (sub === "stash") {
			const verb = ops[0];
			if (verb === "list" || verb === "show") return undefined;
			return "Refused: the git stash is shared with the user's checkout. Commit work in progress on your own branch instead.";
		}
		if (sub === "worktree") {
			const verb = ops[0];
			if (verb === undefined || verb === "list") return undefined;
			return `Refused: git worktree ${verb} changes the run's checkouts. Work in your own workspace; ${lookRule}.`;
		}
		return undefined;
	};

	return read(command, {
		names: (s) => ctx.others && othersIn(s, pathOf, ctx.others),
		writes: writeRefusal,
		enters: cdRefusal,
		pins: pinRefusal,
		git: gitRefusal,
	});
}

/** Git commands that change the files, the branch or the index of the checkout that they run in. */
const CHANGES_CHECKOUT = new Set(
	"add am apply checkout cherry-pick clean commit init merge mv pull rebase reset restore revert rm stash switch".split(
		" ",
	),
);
/** Whether one of them, with these words after it, only looks. */
const onlyLooks = (sub: string, words: readonly string[]): boolean =>
	sub === "stash"
		? words[0] === "list" || words[0] === "show"
		: words.some((w) => (sub === "apply" ? /^--(check|stat|numstat|summary)$/ : /^--dry-run$/).test(w));

/**
 * For the session's agent: why it does not run a bash command that by its own words changes what is not its own to
 * change now, or undefined. `theirs` says why of a file. `git`, if given, says it of a git command, by its name, that
 * changes a checkout whose files are `theirs`. A script or program that the command runs is not checked.
 */
export function changesRefusal(
	command: string,
	cwd: string,
	theirs: (abs: string) => string | undefined,
	git: ((sub: string) => string) | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const { pathOf, gitIn, read } = bashReader(cwd, env);
	return read(command, {
		writes: (w) => {
			const abs = pathOf(w);
			return abs === undefined ? undefined : theirs(abs);
		},
		git: (args) => {
			const { dir, words } = gitIn(args);
			const [sub, ...rest] = said(words);
			if (!git || !sub || !CHANGES_CHECKOUT.has(sub) || onlyLooks(sub, rest)) return undefined;
			return dir !== undefined && theirs(join(dir, ".git")) ? git(sub) : undefined;
		},
	});
}
