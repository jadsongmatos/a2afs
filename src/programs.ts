// The programs that agents start with bash and leave running in the background, such as a server or a
// file watcher. When Pi closes, nothing else keeps running. Pi itself ends the command that is running
// then, but it forgets a command once that returns, and with it whatever the command left behind.
//
// Pi gives each agent's commands its session's id, in PI_SESSION_ID, and a program hands its
// environment on to those it starts. So that id marks every program an agent left, wherever it went:
// in the background, under nohup, or in a session of its own. What it does not mark is not an agent's:
// the user's own `!` commands, and what another program that was running already started for a command.
//
// A watch ends them: a small bash process per agent, from its first command on. Its input comes from
// the agent's Pi process, so it ends when that process does, whichever way: closed, killed or crashed.
import { type ChildProcess, spawn } from "node:child_process";
import type { Socket } from "node:net";

/** Pi's variable for the session whose agent started a command. */
export const SESSION_MARK = "PI_SESSION_ID";
/** How long a program has to end by itself, once asked to, in tenths of a second. */
const GRACE_TENTHS = 20;
/** The most that end() waits: the grace above, and the time to look for them. */
const PATIENCE_MS = 4_000;

/**
 * Its input: the mark, as NAME=value, on the first line; then nothing until the end of the input, or
 * a line `end`. Then every program with the mark is asked to end, with those it started, and killed
 * if it has not within the grace. On Linux the marks are read from /proc; elsewhere from ps -E.
 */
const WATCH = `
trap '' TERM HUP INT
grace=$1
IFS= read -r mark || exit
while IFS= read -r line; do [ "$line" = end ] && break; done
marked() {
	if [ -e /proc/self/environ ]; then
		for p in /proc/[0-9]*; do
			[ -O "$p" ] || continue
			while IFS= read -r -d '' v; do
				[ "$v" = "$mark" ] && { echo "\${p#/proc/}"; break; }
			done < "$p/environ"
		done
	else
		ps -axwwE -o pid= -o command= | awk -v m=" $mark " '{ if (index($0 " ", m)) print $1 }'
	fi 2> /dev/null
}
left() {
	roots=$(marked | tr '\\n' ' ')
	[ -n "$roots" ] || return
	ps -A -o pid= -o ppid= | awk -v roots="$roots" '
		BEGIN { n = split(roots, r, " "); for (i = 1; i <= n; i++) ours[r[i]] = 1 }
		{ parent[$1] = $2 }
		END {
			do {
				more = 0
				for (p in parent) if (!(p in ours) && (parent[p] in ours)) { ours[p] = 1; more = 1 }
			} while (more)
			for (p in ours) print p
		}'
}
n=0
while programs=$(left) && [ -n "$programs" ]; do
	if [ $n -eq 0 ]; then kill -TERM $programs; fi
	if [ $n -ge $grace ]; then kill -KILL $programs; fi
	n=$((n + 1))
	[ $n -gt $((grace + 10)) ] && break
	sleep 0.1
done 2> /dev/null
`;

export interface ProgramsOpts {
	env?: NodeJS.ProcessEnv;
	graceTenths?: number;
}

/** Whether `tool` runs commands, which can leave a program running. */
export const runsCommands = (tool: string): boolean => tool === "bash" || tool === "powershell";

/** Ends what one agent process's commands left running, when that process ends. */
export class Programs {
	/** The watch of each session of this process: a process can go from one to another (/new, /resume). */
	private watches = new Map<string, ChildProcess>();

	constructor(private opts: ProgramsOpts = {}) {}

	/** Watch over what the commands of the agent of this session leave running, from now on. */
	watch(session: string): void {
		if (this.watches.has(session) || process.platform === "win32") return;
		const grace = String(this.opts.graceTenths ?? GRACE_TENTHS);
		const p = spawn("bash", ["-c", WATCH, "swarmfs-programs", grace], {
			cwd: "/",
			detached: true,
			stdio: ["pipe", "ignore", "ignore"],
			env: this.opts.env ?? process.env,
		});
		this.watches.set(session, p);
		// Without bash there is no watch, and no command of the agent's either.
		p.on("error", () => {});
		p.stdin.on("error", () => {});
		p.stdin.write(`${SESSION_MARK}=${session}\n`);
		p.unref();
		(p.stdin as Socket).unref();
	}

	/** End them now, and wait until they have ended, for a few seconds at most. */
	async end(): Promise<void> {
		const watches = [...this.watches.values()];
		this.watches.clear();
		await Promise.all(
			watches.map((p) => {
				if (p.pid === undefined || p.exitCode !== null || p.signalCode !== null) return undefined;
				return new Promise<void>((resolve) => {
					const t = setTimeout(resolve, PATIENCE_MS);
					p.once("exit", () => {
						clearTimeout(t);
						resolve();
					});
					p.ref();
					p.stdin?.end("end\n");
				});
			}),
		);
	}
}
