// The runs of one project that are over. Nobody serves their files any more, so they are read from the
// folder that each leaves in the project, .pi/swarms/<run>/: results.json says how it ended, board.jsonl
// has its posts and tasks/ndb its tasks. A folder with no results.json is of a run that is up, or
// starting, or ending, or one that was cut off: its Pi was gone before it could end.
import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { plainText } from "../suggestion.ts";
import { type BoardEntry, DEFAULT_AGENT, type PostKind } from "../types.ts";
import { inLine, LATEST, plainPost, startOf, type Task, tasksOf } from "./watch.ts";

export type Outcome = "done" | "finished early" | "stopped" | "failed" | "cut off";

export interface FinishedRun {
	id: string;
	/** The run's folder. */
	dir: string;
	goal: string;
	outcome: Outcome;
	/** Why it was stopped, what was in its way, or what failed. */
	why?: string;
	/** What the coordinator said of it when it finished it or, in a run without one, what came of each task. */
	summary?: string;
	startedAt: number;
	endedAt?: number;
	/** In dollars. */
	cost?: number;
	posts?: number;
	/** The coordinator first, if the run had one. */
	members: FinishedMember[];
}

export interface FinishedMember {
	id: string;
	cost?: number;
	posts?: number;
}

/** What else a finished run left, which is read when it is opened. */
export interface Leftover {
	/** The members' roles, by id. */
	roles: Map<string, string>;
	/** Its latest posts. */
	posts: BoardEntry[];
	/** Its tasks, as they stood last; none are known of a run that did not keep them, as older ones did not. */
	tasks?: Task[];
	/** The posts that asked for them, by number. */
	briefs: Map<number, BoardEntry>;
}

/** How many finished runs are read, the newest ones; the rest are only counted. */
export const NEWEST = 50;

/**
 * How long, in milliseconds, a run's files may lie still with no results.json among them before the run
 * counts as cut off. A run has its folder a while before it is in the registry, and leaves the registry
 * a while before its results are written.
 */
const STILL = 60_000;

/** The end of board.jsonl that is read, in bytes: real runs leave some tens of kilobytes. */
const BOARD_END = 8 * 1024 * 1024;

type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields => (v && typeof v === "object" ? (v as Fields) : {});
const string = (v: unknown): string => (typeof v === "string" ? v : "");
const number = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const time = (v: unknown): number | undefined => number(Date.parse(string(v)));

/** Without the fields that have no value. */
const known = <T extends object>(o: T): { [K in keyof T]: Exclude<T[K], undefined> } =>
	Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as never;

const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));

/** How a run ended, by its results.json (RunResults in ../controller/controller.ts). */
function ending(r: Fields): Pick<FinishedRun, "outcome" | "why" | "summary"> {
	const summary = plainText(string(r.summary)).trim() || undefined;
	const why = (s: unknown) => inLine(string(s)) || undefined;
	if (r.outcome === "stopped") return known({ outcome: "stopped", why: why(fields(r.cannotGoOn).reason ?? summary) });
	if (r.outcome !== "done") return known({ outcome: "failed", why: why(summary) });
	if (!r.earlyFinish) return known({ outcome: "done", summary });
	return known({ outcome: "finished early", why: why(fields(r.earlyFinish).blocker), summary });
}

/** Whether a member is known by its name alone as the agent of the user's own session. */
export const isUsers = (id: string): boolean => id === "coordinator" || id === DEFAULT_AGENT;

function finished(id: string, dir: string, r: Fields): FinishedRun {
	return known({
		id,
		dir,
		goal: plainText(string(r.goal)).trim(),
		...ending(r),
		startedAt: time(r.startedAt) ?? startOf(id)!,
		endedAt: time(r.endedAt),
		cost: number(fields(r.totals).costUsd),
		posts: number(r.posts),
		members: Object.entries(fields(r.members))
			.map(([who, m]) => known({ id: inLine(who), cost: number(fields(m).costUsd), posts: number(fields(m).posts) }))
			.sort((a, b) => Number(isUsers(b.id)) - Number(isUsers(a.id))),
	});
}

/** The finished runs of a project, as its folder says at the last look. */
export class FinishedRuns {
	/** The newest first. */
	list: FinishedRun[] = [];
	/** How many older ones there are besides. */
	older = 0;
	/** Why the folder cannot be read. */
	problem: string | undefined;
	private readonly dir: string;
	/** Each run as it was read last, and the state its files were in: until that changes, it is the same object. */
	private readonly read = new Map<string, { stamp: string; run: FinishedRun }>();

	constructor(project: string) {
		this.dir = join(project, ".pi", "swarms");
	}

	/** Look at the folder again. `up` has the ids of the runs that are up. */
	async look(up: ReadonlySet<string>): Promise<void> {
		let problem: string | undefined;
		const names = await readdir(this.dir).catch((err: NodeJS.ErrnoException) => {
			// A project without runs has no such folder.
			if (err.code !== "ENOENT") problem = inLine(err.message);
			return [] as string[];
		});
		const ids = names
			.filter((n) => startOf(n) !== undefined)
			.sort((a, b) => startOf(b)! - startOf(a)! || a.localeCompare(b));
		const runs = await Promise.all(ids.slice(0, NEWEST).map((id) => this.one(id, up.has(id))));
		this.list = runs.filter((r) => r !== undefined);
		this.older = Math.max(0, ids.length - NEWEST);
		this.problem = problem;
	}

	private async one(id: string, up: boolean): Promise<FinishedRun | undefined> {
		const dir = join(this.dir, id);
		const path = join(dir, "results.json");
		const had = this.read.get(id);
		const st = await stat(path).catch(() => undefined);
		if (st) {
			const stamp = `${st.ino} ${st.size} ${st.mtimeMs}`;
			if (had?.stamp === stamp) return had.run;
			const r = await readJson(path).catch(() => undefined);
			if (r) return this.keep(stamp, finished(id, dir, fields(r)));
			// It is being written: the next look has it whole.
			if (had) return had.run;
		}
		return up ? undefined : this.cutOff(id, dir);
	}

	private keep(stamp: string, run: FinishedRun): FinishedRun {
		this.read.set(run.id, { stamp, run });
		return run;
	}

	/** A run that left no results, once its files have lain still for a while. */
	private async cutOff(id: string, dir: string): Promise<FinishedRun | undefined> {
		const touched = await Promise.all(
			["plan.json", "members.json", "board.jsonl", "tasks/ndb", "results.json"].map((f) =>
				stat(join(dir, f)).then(
					(s) => s.mtimeMs,
					() => 0,
				),
			),
		);
		const last = Math.max(...touched);
		if (!last || Date.now() - last < STILL) return undefined;
		const stamp = `cut off ${last}`;
		const had = this.read.get(id);
		if (had?.stamp === stamp) return had.run;
		const plan = fields(await readJson(join(dir, "plan.json")).catch(() => undefined));
		const members = Object.values(fields(plan.members)).map((m) => ({ id: inLine(string(fields(m).id)) }));
		return this.keep(stamp, {
			id,
			dir,
			goal: plainText(string(plan.goal)).trim(),
			outcome: "cut off",
			why: "it left no results: its Pi was gone before the run ended",
			startedAt: startOf(id)!,
			endedAt: last,
			// The plan has the monitor too, which is no agent.
			members: members.filter((m) => m.id && m.id !== "monitor"),
		});
	}
}

/** One line of board.jsonl, if it is a post. */
function postIn(line: string): BoardEntry | undefined {
	let e: Fields;
	try {
		e = fields(JSON.parse(line));
	} catch {
		return undefined;
	}
	const seq = number(e.seq);
	const ts = number(e.ts);
	if (seq === undefined || ts === undefined) return undefined;
	const to = Array.isArray(e.to) ? e.to.map(string) : [];
	const post = { seq, ts, from: string(e.from), to, kind: string(e.kind) as PostKind, text: string(e.text) };
	const told = Array.isArray(e.told) ? e.told.map(string) : undefined;
	return plainPost(known({ ...post, ref: number(e.ref), told }));
}

/** The posts in a board.jsonl, or in the end of a large one. */
async function postsIn(path: string): Promise<BoardEntry[]> {
	const file = await open(path).catch(() => undefined);
	if (!file) return [];
	try {
		const { size } = await file.stat();
		const from = Math.max(0, size - BOARD_END);
		const { buffer, bytesRead } = await file.read(Buffer.alloc(size - from), 0, size - from, from);
		const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
		// The first line may be the end of one that begins before.
		if (from) lines.shift();
		return lines.map(postIn).filter((p) => p !== undefined);
	} catch {
		// Nothing that can be read is there: how the run ended is shown without its posts.
		return [];
	} finally {
		await file.close();
	}
}

/** What else the run in `dir` left. What is missing is left out. */
export async function leftover(dir: string): Promise<Leftover> {
	const members = await readJson(join(dir, "members.json")).catch(() => undefined);
	const roles = Object.values(fields(members)).map(fields);
	const ndb = await readFile(join(dir, "tasks", "ndb"), "utf8").catch(() => undefined);
	const tasks = ndb === undefined ? undefined : tasksOf(ndb);
	const asked = new Set(tasks?.map((t) => t.n));
	const posts = await postsIn(join(dir, "board.jsonl"));
	return {
		roles: new Map(roles.map((m) => [inLine(string(m.id)), inLine(string(m.role))])),
		posts: posts.slice(-LATEST),
		...(tasks ? { tasks } : {}),
		briefs: new Map(posts.filter((p) => asked.has(p.seq)).map((p) => [p.seq, p])),
	};
}
