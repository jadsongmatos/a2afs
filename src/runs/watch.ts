// The runs that are up on this host, and the agents of other computers, followed through the files
// they serve (docs/files.md). The registry says who is up and where each run answers; everything else
// is read there over 9P as the user `none`, who reads every file and posts nothing. This Pi's own run
// is read the same way as any other, and never from its controller's memory.
//
// A read at the end of board/log waits for the next post, one at the end of tasks/events for the next
// change of a task, and both end with the run. What a member is doing has no file that waits, so the
// statuses are read again every couple of seconds. Every other read has a time limit: a run that hangs
// is shown as not answering, and holds up no one but itself.
import { isAgentId } from "../a2a.ts";
import { parseEntry } from "../message.ts";
import { attrValue, attrValues, type Entry, parseNdb } from "../ndb.ts";
import { Client } from "../ninep/client.ts";
import { OREAD } from "../ninep/fcall.ts";
import { NONE } from "../ninep/server.ts";
import type { Registry } from "../registry.ts";
import { plainText } from "../suggestion.ts";
import type { BoardEntry, PostKind } from "../types.ts";

/** How an agent stands, by its status file. */
export interface Standing {
	state: string;
	activity: string;
	/** The tokens in its context. */
	tokens: number;
	/** What it has cost, in dollars. */
	cost: number;
	/** The number of its last post. */
	lastPost?: number;
}

export interface Agent {
	id: string;
	role: string;
	/** What it does, by its card in the registry. */
	about: string;
	standing?: Standing;
	/** Why its status could not be read. */
	down?: string;
}

/** One line of a run's tasks/ndb. */
export interface Task {
	/** Its number, which is its brief's post number. */
	n: number;
	agents: string[];
	from: string;
	state: string;
	/** When it came to that state. */
	since?: number;
	subject: string;
	why?: string;
}

/** A run, as its files say. */
export interface Run {
	id: string;
	/** The folder that its Pi is open in, which is its project. None when the registry does not have it. */
	folder?: string;
	/** The process that serves it. */
	pid?: number;
	startedAt?: number;
	goal: string;
	/** Its members. */
	agents: Agent[];
	tasks: Task[];
	/** How many posts its board has. */
	posts: number;
	/** Its latest posts and its tasks' briefs in full, by number, while it is open (RunsWatch.open). */
	texts: Map<number, BoardEntry>;
	/** Whether its files have answered at least once: until then there is only what the registry says. */
	read: boolean;
	/** Why it does not answer now. */
	down?: string;
	/** When it was seen to end. */
	endedAt?: number;
}

/** Another computer, by the name it has here, and those of its agents that this host may use. */
export interface Computer {
	name: string;
	agents: Agent[];
	down?: string;
}

/** How long a read may take and how often things are looked at, in milliseconds. */
export interface Timing {
	/** A read of a run's files, before the run counts as not answering. */
	limit: number;
	/** The same for another computer's agents, whose status is asked there: that has 10 seconds of its own. */
	farLimit: number;
	/** Between two looks at the statuses of a run's members, and at those of another computer's agents. */
	again: number;
	farAgain: number;
	/** Before what did not answer is asked again. */
	retry: number;
	/** Between two looks at the registry. */
	look: number;
	/** How long a run that has ended is still listed. */
	linger: number;
}

export const TIMING: Timing = {
	limit: 5_000,
	farLimit: 12_000,
	again: 2_000,
	farAgain: 10_000,
	retry: 3_000,
	look: 1_000,
	linger: 10_000,
};

/** How many of a run's latest posts are read in full while it is open. */
export const LATEST = 50;

/** The most bytes of one file: a post has at most one mebibyte of text (POST_MAX in ../board/files.ts). */
const MOST = 4 * 1024 * 1024;

/** Text of another run or computer, for one line of the user's screen. */
export const inLine = (text: string): string => plainText(text).replace(/\s+/g, " ").trim();

/** A post of another run, for the user's screen. */
export const plainPost = ({ seq, ts, from, to, told, kind, text, ref }: BoardEntry): BoardEntry => ({
	seq,
	ts,
	from: inLine(from),
	to: to.map(inLine),
	...(told?.length ? { told: told.map(inLine) } : {}),
	kind: inLine(kind) as PostKind,
	text: plainText(text),
	...(ref ? { ref } : {}),
});

/** When a run started, by its id: the controller ends it with the time in UTC and four digits of chance. */
export function startOf(id: string): number | undefined {
	const m = /-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-[0-9a-f]{4}$/.exec(id);
	const at = m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : Number.NaN;
	return Number.isNaN(at) ? undefined : at;
}

const number = (s: string | undefined): number => (Number.isFinite(Number(s)) ? Number(s) : 0);

/** The tasks of a tasks/ndb. A program may add attributes of its own to a line. */
export function tasksOf(text: string): Task[] {
	return parseNdb(text).flatMap((e) => {
		const n = number(attrValue(e, "task"));
		if (!n) return [];
		const since = Date.parse(attrValue(e, "since") ?? "");
		const why = inLine(attrValue(e, "why") ?? "");
		return {
			n,
			agents: attrValues(e, "agent").map(inLine),
			from: inLine(attrValue(e, "from") ?? ""),
			state: inLine(attrValue(e, "state") ?? ""),
			...(Number.isNaN(since) ? {} : { since }),
			subject: inLine(attrValue(e, "subject") ?? ""),
			...(why ? { why } : {}),
		};
	});
}

/** Put what a status line says on its agent. The role is there too: a card can have skills of another name. */
function stand(a: Agent, text: string): void {
	const [e] = parseNdb(text);
	const state = e && attrValue(e, "state");
	if (!state) throw new Error("its status says nothing");
	const lastPost = number(attrValue(e, "lastpost"));
	a.role = inLine(attrValue(e, "role") ?? "") || a.role;
	a.standing = {
		state: inLine(state),
		activity: inLine(attrValue(e, "activity") ?? ""),
		tokens: number(attrValue(e, "tokens")),
		cost: number(attrValue(e, "cost")),
		...(lastPost ? { lastPost } : {}),
	};
	a.down = undefined;
}

/** The agent an entry of the registry is about, and where it answers. */
function agentIn(e: Entry): { agent: Agent; addr: string } | undefined {
	const id = attrValue(e, "agent");
	const addr = e
		.find((l) => l.some((p) => p.attr === "addr") && !l.some((p) => p.attr === "skill"))
		?.find((p) => p.attr === "addr")?.val;
	if (!id || !isAgentId(id) || !addr) return undefined;
	const skill = e.find((l) => l.some((p) => p.attr === "skill"));
	const said = (attr: string) => skill?.find((p) => p.attr === attr)?.val ?? "";
	const about = said("description") || (attrValue(e, "description") ?? "");
	return { agent: { id, role: inLine(said("skill")), about: inLine(about) }, addr };
}

/** An error, in words for the user. */
function inWords(err: unknown, limit: number): string {
	const { code, message } = err as NodeJS.ErrnoException;
	if (message === "interrupted") return noAnswer(limit);
	if (code === "ENOENT" || code === "ECONNREFUSED") return "nothing answers at its address";
	if (code === "ECONNRESET" || code === "EPIPE" || message === "9P connection closed")
		return "it closed the connection";
	return inLine(message);
}

const noAnswer = (ms: number) => `no answer in ${ms / 1000} seconds`;

/** What `job` gives, or an error once `ms` have passed. Then the connection is closed: a 9P request has no limit. */
async function inTime<T>(c: Client, ms: number, job: Promise<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_, rej) => {
		timer = setTimeout(() => {
			rej(new Error(noAnswer(ms)));
			c.close();
		}, ms);
	});
	try {
		return await Promise.race([job, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** A file that waits at its end, read from its start in whole lines. */
class Tail {
	private readonly c: Client;
	private readonly fid: number;
	private at = 0;
	private rest = "";
	private readonly decoder = new TextDecoder();

	private constructor(c: Client, fid: number) {
		this.c = c;
		this.fid = fid;
	}

	/** Open `path`, with the lines it has already. */
	static async open(c: Client, path: string): Promise<{ tail: Tail; lines: string[] }> {
		const { length } = await c.stat(path);
		const fid = await c.walk(path);
		await c.open(fid, OREAD);
		const tail = new Tail(c, fid);
		const lines: string[] = [];
		while (tail.at < length) {
			const more = await tail.next();
			if (!more) break;
			lines.push(...more);
		}
		return { tail, lines };
	}

	/** The lines that follow, once there are any; undefined at the end of the file, which is the end of its run. */
	async next(): Promise<string[] | undefined> {
		const b = await this.c.read(this.fid, this.at);
		if (!b.length) return undefined;
		this.at += b.length;
		const lines = (this.rest + this.decoder.decode(b, { stream: true })).split("\n");
		this.rest = lines.pop() ?? "";
		return lines;
	}

	/** Give `act` the lines as they come, until the file ends. */
	async each(act: (lines: string[]) => Promise<void>): Promise<void> {
		for (let lines = await this.next(); lines; lines = await this.next()) if (lines.length) await act(lines);
	}
}

/** What a follower has from the watch it is part of. */
interface Hooks {
	t: Timing;
	changed(): void;
	failed(): void;
}

/** One connection to one address, made again when it fails, until what is there has ended or `close`. */
abstract class Follower {
	/** What it follows: a run, or another computer. */
	protected readonly of: { agents: Agent[]; down?: string };
	protected client: Client | undefined;
	protected readonly t: Timing;
	protected readonly changed: () => void;
	/** Its connection failed, or could not be made. */
	private readonly failed: () => void;
	private readonly addr: string;
	private readonly limit: number;
	private readonly stop = new AbortController();
	/** Whether the connection is gone. */
	private lost = false;
	private wake: () => void = () => {};
	private settle: () => void = () => {};
	/** Settles once it has answered, or failed to, for the first time. */
	readonly tried = new Promise<void>((r) => {
		this.settle = r;
	});
	/** Settles once nothing of it is left waiting. */
	done: Promise<void> = Promise.resolve();

	constructor(of: { agents: Agent[]; down?: string }, addr: string, limit: number, o: Hooks) {
		this.of = of;
		this.addr = addr;
		this.limit = limit;
		this.t = o.t;
		this.changed = o.changed;
		this.failed = o.failed;
	}

	/** Read what is there, call `answered`, and stay with it. Returns once there is nothing more to follow. */
	protected abstract follow(c: Client): Promise<void>;

	start(): void {
		this.done = this.keepOn();
	}

	private async keepOn(): Promise<void> {
		while (!this.stop.signal.aborted) {
			try {
				const c = await Client.dial(this.addr, {
					uname: NONE,
					signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(this.limit)]),
					most: MOST,
				});
				this.client = c;
				this.lost = false;
				c.onHangup(() => {
					this.lost = true;
				});
				if (!this.stop.signal.aborted) await this.follow(c);
				return;
			} catch (err) {
				if (this.stop.signal.aborted) return;
				this.of.down = inWords(err, this.limit);
				this.failed();
			} finally {
				this.client?.close();
				this.client = undefined;
				// What waited to read again finds the connection closed, and ends.
				this.wake();
				this.settle();
			}
			if (!this.stop.signal.aborted) await this.pause(this.t.retry);
		}
	}

	protected answered(): void {
		this.of.down = undefined;
		this.settle();
		this.changed();
	}

	/** What `job` gives, if it does in time. */
	protected inTime<T>(c: Client, job: Promise<T>): Promise<T> {
		return inTime(c, this.limit, job);
	}

	/** The agents' statuses now, `each` after every one. One that cannot be read says why on its agent. */
	protected async readStandings(c: Client, each: () => void = () => {}): Promise<void> {
		await Promise.all(
			this.of.agents.map(async (a) => {
				try {
					stand(a, await c.readText(`agents/${a.id}/status`));
				} catch (err) {
					// That the connection is gone is not the agent's to say.
					if (this.lost) throw err;
					a.down = inLine((err as Error).message);
				}
				each();
			}),
		);
	}

	/** Wait `ms`, or until `soon`. */
	protected pause(ms: number): Promise<void> {
		return new Promise((res) => {
			const timer = setTimeout(res, ms);
			this.wake = () => {
				clearTimeout(timer);
				res();
			};
		});
	}

	/** Look again now, not when the pause is over. */
	protected soon(): void {
		this.wake();
	}

	/** Take the agents that the registry has now, each with what is known of it. Whether any is new, or gone. */
	meet(now: Agent[]): boolean {
		const known = new Map(this.of.agents.map((a) => [a.id, a]));
		const same = now.length === known.size && now.every((a) => known.has(a.id));
		if (same) return false;
		this.of.agents = now.map((a) => known.get(a.id) ?? a);
		this.soon();
		return true;
	}

	/** Leave it: its connection is closed, and nothing of it is left waiting. */
	close(): void {
		this.stop.abort();
		this.client?.close();
		this.wake();
	}
}

class RunFollower extends Follower {
	readonly run: Run;
	/** Its files have said that it is over. */
	over = false;
	private isOpen = false;

	constructor(run: Run, addr: string, o: Hooks) {
		super(run, addr, o.t.limit, o);
		this.run = run;
	}

	protected async follow(c: Client): Promise<void> {
		const { run } = this;
		const { log, events } = await this.inTime(c, this.first(c));
		run.read = true;
		this.answered();
		const posts = log
			.each((lines) => this.inTime(c, this.posted(c, lines)))
			.then(() => {
				this.over = true;
				run.endedAt = Date.now();
				this.changed();
			});
		// The end of tasks/events comes after its tasks' last states: a run ends its tasks last.
		const tasks = events?.each((lines) => this.inTime(c, this.tasked(c, lines)));
		try {
			await Promise.race([Promise.all([posts, tasks]), this.keepStandings(c)]);
			await this.inTime(c, this.readStandings(c));
		} catch (err) {
			// A run that is over closes its files soon, whatever is still being read.
			if (!this.over) throw err;
		}
		this.changed();
	}

	/** All there is now. The files that wait come first, so that what changes meanwhile is read again. */
	private async first(c: Client): Promise<{ log: Tail; events: Tail | undefined }> {
		const { run } = this;
		const [goal, log, events] = await Promise.all([
			c.readText("goal"),
			Tail.open(c, "board/log"),
			// A tree without tasks has no such file.
			Tail.open(c, "tasks/events").catch(() => undefined),
		]);
		run.goal = plainText(goal).trim();
		this.count(log.lines);
		await Promise.all([events && this.readTasks(c), this.readStandings(c)]);
		if (run.startedAt === undefined && run.posts) run.startedAt = parseEntry(await c.readText("board/1")).ts;
		if (this.isOpen) await this.readTexts(c);
		return { log: log.tail, events: events?.tail };
	}

	/** Lines of board/log: `<seq> <from> <kind> <to>…`. */
	private count(lines: string[]): void {
		this.run.posts = Math.max(this.run.posts, number(lines.at(-1)?.split(" ")[0]));
	}

	private async posted(c: Client, lines: string[]): Promise<void> {
		this.count(lines);
		if (this.isOpen) await this.readTexts(c);
		this.changed();
		// Whoever posted is likely to do something else now.
		this.soon();
	}

	/** Lines of tasks/events: `<n> post …` or `<n> state <state>`. */
	private async tasked(c: Client, lines: string[]): Promise<void> {
		// What a run's tasks came to as it ended is in these lines alone: the run closes its files at once.
		for (const [, n, state] of lines.map((l) => /^(\d+) state (\S+)/.exec(l)).filter((m) => m !== null)) {
			const task = this.run.tasks.find((t) => t.n === Number(n));
			if (!task || task.state === state) continue;
			task.state = inLine(state!);
			task.since = Date.now();
			// It was why the task was in the state it has left.
			delete task.why;
		}
		await this.readTasks(c);
		if (this.isOpen) await this.readTexts(c);
		this.changed();
	}

	private async readTasks(c: Client): Promise<void> {
		this.run.tasks = tasksOf(await c.readText("tasks/ndb"));
	}

	private async keepStandings(c: Client): Promise<never> {
		for (;;) {
			await this.pause(this.t.again);
			await this.inTime(c, this.readStandings(c));
			this.changed();
		}
	}

	/** The latest posts and the tasks' briefs in full, those that are not here yet. */
	private async readTexts(c: Client): Promise<void> {
		const { run } = this;
		const wanted = new Set(run.tasks.map((t) => t.n));
		for (let n = Math.max(1, run.posts - LATEST + 1); n <= run.posts; n++) wanted.add(n);
		for (const n of run.texts.keys()) if (!wanted.has(n)) run.texts.delete(n);
		await Promise.all(
			[...wanted].map(async (n) => {
				if (run.texts.has(n)) return;
				try {
					run.texts.set(n, plainPost(parseEntry(await c.readText(`board/${n}`))));
				} catch {
					// A post that cannot be read is left out. If the run is what is gone, its log says so.
				}
			}),
		);
	}

	/** Read the latest posts and the tasks' briefs too, from now on, or no longer. */
	open(yes: boolean): void {
		this.isOpen = yes;
		const c = this.client;
		if (!yes) this.run.texts.clear();
		// If this fails, so does the connection, and the run is shown as not answering.
		else if (c) void this.inTime(c, this.readTexts(c)).then(this.changed, () => {});
	}
}

class ComputerFollower extends Follower {
	readonly computer: Computer;

	constructor(computer: Computer, addr: string, o: Hooks) {
		super(computer, addr, o.t.farLimit, o);
		this.computer = computer;
	}

	protected async follow(c: Client): Promise<never> {
		for (;;) {
			await this.inTime(c, this.readStandings(c, this.changed));
			this.answered();
			await this.pause(this.t.farAgain);
		}
	}
}

/** All that is up, kept as it is now until `close`. */
export class RunsWatch {
	private readonly registry: Registry;
	private readonly hooks: Hooks;
	private readonly ups = new Map<string, RunFollower>();
	private readonly others = new Map<string, ComputerFollower>();
	private readonly timer: NodeJS.Timeout;
	private readonly left: Promise<void>[] = [];
	private opened: string | undefined;

	/** It starts at once, and calls `changed` after each change from then on. */
	constructor(registry: Registry, changed: () => void, timing: Partial<Timing> = {}) {
		this.registry = registry;
		const t = { ...TIMING, ...timing };
		// A run closes its connections once it has left the registry: then it has ended, not failed.
		const failed = () => {
			this.look();
			changed();
		};
		this.hooks = { t, changed, failed };
		this.look();
		this.timer = setInterval(() => {
			if (this.look()) changed();
		}, t.look);
	}

	/** The runs up, newest first, and those that ended a moment ago. */
	get runs(): Run[] {
		return [...this.ups.values()]
			.map((f) => f.run)
			.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.id.localeCompare(b.id));
	}

	get computers(): Computer[] {
		return [...this.others.values()].map((f) => f.computer).sort((a, b) => a.name.localeCompare(b.name));
	}

	/** When all that are up now have answered, or failed to. */
	async tried(): Promise<void> {
		await Promise.all([...this.ups.values(), ...this.others.values()].map((f) => f.tried));
	}

	/** Read the latest posts and the tasks' briefs of this run too, and of no other. */
	open(id: string | undefined): void {
		if (id === this.opened) return;
		this.opened = id;
		for (const f of this.ups.values()) f.open(f.run.id === id);
	}

	/** Close every connection. Settles once nothing is left waiting. */
	async close(): Promise<void> {
		clearInterval(this.timer);
		for (const map of [this.ups, this.others]) for (const key of [...map.keys()]) this.leave(map, key);
		await Promise.all(this.left);
	}

	private leave(map: Map<string, Follower>, key: string): void {
		const f = map.get(key);
		if (!f) return;
		map.delete(key);
		f.close();
		this.left.push(f.done);
	}

	/** Who is up, by the registry: follow what is new, and leave what is gone. Whether anything is. */
	private look(): boolean {
		const runs = new Map<string, { id: string; addr: string; pid: number; folder: string; agents: Agent[] }>();
		const computers = new Map<string, { name: string; addr: string; agents: Agent[] }>();
		for (const e of this.registry.entries()) {
			const found = agentIn(e);
			const id = attrValue(e, "run");
			const name = attrValue(e, "sys");
			if (!found) continue;
			const { agent, addr } = found;
			// An agent of the registry's `local` has neither: it is not up.
			const key = `${id ?? name} ${addr}`;
			if (id) {
				const folder = inLine(attrValue(e, "folder") ?? "");
				const run = runs.get(key) ?? { id, addr, pid: number(attrValue(e, "pid")), folder, agents: [] };
				run.agents.push(agent);
				runs.set(key, run);
			} else if (name) {
				const computer = computers.get(key) ?? { name, addr, agents: [] };
				computer.agents.push(agent);
				computers.set(key, computer);
			}
		}
		let news = false;
		for (const [key, { id, addr, pid, folder, agents }] of runs) {
			const f = this.ups.get(key);
			if (f) {
				if (f.meet(agents)) news = true;
				continue;
			}
			const run: Run = {
				id: inLine(id),
				...(folder ? { folder } : {}),
				...(pid ? { pid } : {}),
				startedAt: startOf(id),
				goal: "",
				agents,
				tasks: [],
				posts: 0,
				texts: new Map(),
				read: false,
			};
			const added = new RunFollower(run, addr, this.hooks);
			if (run.id === this.opened) added.open(true);
			this.ups.set(key, added);
			added.start();
			news = true;
		}
		for (const [key, { name, addr, agents }] of computers) {
			const f = this.others.get(key);
			if (f) {
				if (f.meet(agents)) news = true;
				continue;
			}
			const added = new ComputerFollower({ name: inLine(name), agents }, addr, this.hooks);
			this.others.set(key, added);
			added.start();
			news = true;
		}
		const now = Date.now();
		for (const [key, f] of [...this.ups]) {
			if (runs.has(key)) continue;
			// It has left the registry, so it has ended, or its process is gone.
			const { run } = f;
			if (run.down !== undefined) {
				f.close();
				run.down = undefined;
			}
			if (run.endedAt === undefined) run.endedAt = now;
			else if (now - run.endedAt < this.hooks.t.linger) continue;
			else this.leave(this.ups, key);
			news = true;
		}
		for (const key of [...this.others.keys()]) {
			if (computers.has(key)) continue;
			this.leave(this.others, key);
			news = true;
		}
		return news;
	}
}
