// The run's tasks as files: tasks/ in the run's tree (files.ts), in A2A's terms (../a2a.ts).
//
//	ndb                every task's status line
//	events             one line per change of any task: "<n> post <seq> <from> <kind>" and
//	                   "<n> state <state>"; a read at its end waits for the next, and it ends with the run
//	<n>/status         whom the task is for, its state and since when, one ndb line
//	<n>/wait           read: waits until the state changes, and gives the new one; at once when it has ended
//	<n>/events         the task's own lines of events, without <n>; it ends when the task does
//	<n>/in             what was asked: the brief's text
//	<n>/out            what came back: the text of the last result, or of the refusal
//	<n>/id             the task's A2A id, <run>/<n>
//	<n>/context        its A2A context: the run
//	<n>/json           the task in A2A's JSON form
//	<n>/history/<seq>  the task's posts: the same files as board/<seq>
//	<n>/artifacts/     what was delivered (artifacts.ts)
//
// A task is a view of the board, never a record of its own. A brief asks for work, so each brief is a
// task, and its post number is the task's. The other posts belong to the tasks of who wrote them and
// of whom they are for, so tasks/<seq> of any of them finds its author's task too. Only a member's
// posts, and how the member stands, decide a task's state (stateOf). A brief for an agent outside the
// run (outside.ts) is a task here too, and one more on that agent's own board: here, its posts decide.
//
// Waits are a Hoare monitor's (Condition in ../ninep/tree.ts): the post, the board read or the
// controller's event that changes a state hands the new one to the reads that wait for it, before
// its own answer, and they do not look again.
import { isTerminal, type Message, type Task, type TaskState, taskToJson } from "../a2a.ts";
import { ndbText } from "../card.ts";
import { entryToA2a } from "../message.ts";
import { formatEntry, type Pair } from "../ndb.ts";
import { Condition, dir, type Node, textFile } from "../ninep/tree.ts";
import type { BoardEntry, MemberId } from "../types.ts";
import { artifactsDir, type Delivery, deliveryToA2a, laterFile, readFile, slice } from "./artifacts.ts";
import type { LocalBoard } from "./store.ts";

/** How a member stands now, as far as its tasks go. */
export interface Standing {
	/** The last post it was told of: it read it, or a turn of its started since it was made. */
	told: number;
	/** It goes on by itself: it is in a turn, or one is on its way. */
	busy: boolean;
	/** Its session is over: the user stopped it, or its process ended, as `activity` says, and is not started again. */
	over?: "stopped" | "exited";
	/** What it does now, in words, as its status file says. */
	activity: string;
}

/** A member's part in a task, in time: from its brief to the next brief for that member, in ms. */
export interface Share {
	id: MemberId;
	from: number;
	until: number;
}

/** The agents outside the run (outside.ts), whom a brief may be for as well. */
export interface OutsideAgents {
	/** The public key of one, or undefined when there is no agent by that name. */
	keyOf(id: string): string | undefined;
	/** Why the post `seq` did not reach `id`, if it did not. */
	missedBy(seq: number, id: string): string | undefined;
}

/** What the tasks need besides the board. */
export interface TaskSource {
	/** The run's id, A2A's context. */
	run: string;
	/** The clock the board's posts are dated with. */
	now(): number;
	/** How a member stands; undefined for one that is not in the run. */
	standing(id: MemberId): Standing | undefined;
	outside?: OutsideAgents | undefined;
	/** What members delivered in their shares of a task (../controller/deliveries.ts). */
	delivered(shares: Share[]): Promise<Delivery>;
}

interface State {
	state: TaskState;
	why?: string;
}

/** A member's part in a task. */
interface Part {
	id: MemberId;
	/** It is an agent outside the run: how it stands is its own run's to know, and what it posts is all that this one has. */
	outside: boolean;
	/**
	 * It has been told of the brief. It stays so: a fresh session in its place reads the board again.
	 * One outside the run says so itself, with its first post about the task.
	 */
	told: boolean;
	/** Its last word on the task: a result, or its refusal of the brief. */
	word?: BoardEntry;
	now: State;
}

interface TaskRecord extends State {
	/** The brief's post number. */
	n: number;
	brief: BoardEntry;
	/** The members it is for: one, unless the brief's To names more. */
	parts: Part[];
	posts: BoardEntry[];
	since: number;
	log: Log;
	changed: Condition<TaskState>;
}

const EMPTY = Buffer.alloc(0);

/**
 * A log whose reads at its end wait for more, Hoare-style: whoever adds to it hands it to them. They
 * take what follows their own offset, and do not look again.
 */
class Log {
	private bytes: Buffer = EMPTY;
	private handed = 0;
	private more = new Condition<Buffer>();

	add(line: string): void {
		this.bytes = Buffer.concat([this.bytes, Buffer.from(`${line}\n`)]);
	}

	/** Answer the reads that wait at the end with what was added; with `ended`, those left get end of file. */
	hand(ended = false): void {
		if (this.bytes.length > this.handed) this.more.signalAll(this.bytes);
		this.handed = this.bytes.length;
		if (ended) this.more.signalAll(EMPTY);
	}

	node(path: string, over: () => boolean): Node {
		return readFile(path, {
			length: () => this.bytes.length,
			read: async (_fid, offset, count, signal) =>
				slice(offset < this.bytes.length || over() ? this.bytes : await this.more.wait(signal), offset, count),
		});
	}
}

const partOf = (t: TaskRecord, id: string): Part | undefined => t.parts.find((p) => p.id === id);

/**
 * The state of a task, from its members' parts. One for several members goes on while one of them
 * does, and ends once they all have, in the worst of their ends.
 */
function together(parts: Part[]): State {
	const [first] = parts;
	if (parts.length === 1) return first!.now;
	const is = (...s: TaskState[]) => parts.some((p) => s.includes(p.now.state));
	const why = parts.map((p) => `@${p.id}: ${p.now.state}`).join(", ");
	if (parts.every((p) => p.now.state === first!.now.state)) return { state: first!.now.state, why };
	if (is("submitted", "working")) return { state: "working", why };
	const end = (["input-required", "failed", "canceled", "rejected"] as const).find((s) => is(s));
	return { state: end ?? "completed", why };
}

/** The last result or refusal of any of its members. */
const lastWord = (t: TaskRecord): BoardEntry | undefined =>
	t.parts
		.flatMap((p) => p.word ?? [])
		.sort((a, b) => a.seq - b.seq)
		.at(-1);

/** The first line of a brief, short enough for a list: what mail calls the subject. */
function subject(e: BoardEntry): string {
	const line = ndbText(e.text.split("\n")[0]!);
	return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

function statusOf(t: TaskRecord): string {
	const last = lastWord(t);
	const p = (attr: string, val: string): Pair => ({ attr, val: ndbText(val) });
	return formatEntry([
		[
			p("task", String(t.n)),
			...t.parts.map((x) => p("agent", x.id)),
			p("from", t.brief.from),
			p("state", t.state),
			p("since", new Date(t.since).toISOString()),
			...(last ? [p("post", String(last.seq))] : []),
			...(t.brief.ref ? [p("ref", String(t.brief.ref))] : []),
			p("subject", subject(t.brief)),
			...(t.why ? [p("why", t.why)] : []),
		],
	]);
}

/**
 * The tasks of `board`, and their folder. `keys` gives the authors' public keys, by id, and
 * `postFile` the file of a post. The caller says when a post is made (onPost) and when a member may
 * stand differently (check, which costs little), and closes the tasks with the run (closing, end).
 */
export function taskFiles(
	board: LocalBoard,
	src: TaskSource,
	keys: () => [string, string][],
	postFile: (e: BoardEntry) => Node,
) {
	/** Oldest first. */
	const tasks: TaskRecord[] = [];
	/** The tasks a post belongs to, by its number: its author's first. */
	const holding = new Map<number, TaskRecord[]>();
	const all = new Log();
	/** The run is being shut down: a turn in progress may still answer, and nothing else changes a task. */
	let closing = false;
	let ended = false;
	let ending: Promise<void> | undefined;

	/**
	 * The agents a brief is for, members or not: those its author named in To, whom its signature covers
	 * (its `p` tags). The board adds to `to` whoever the text mentions, who is not asked for the work.
	 * Only when To names no agent is it for the first one mentioned. The user, whom a post may be for
	 * too, is no agent, and takes no task.
	 */
	function partsOf(e: BoardEntry): Part[] {
		const own = new Map(keys());
		const named = new Set((e.nostr?.tags ?? []).flatMap(([tag, key]) => (tag === "p" ? key : [])));
		const agents = e.to.flatMap((id) => {
			const outside = !src.standing(id);
			const key = outside ? src.outside?.keyOf(id) : own.get(id);
			if (outside && !key) return [];
			return { part: { id, outside, told: false, now: { state: "submitted" as const } }, asked: named.has(key) };
		});
		const asked = agents.filter((a) => a.asked);
		return (asked.length ? asked : agents.slice(0, 1)).map((a) => a.part);
	}

	/**
	 * The tasks `id` knows it has, oldest first. A member's first is in its prompt; it is told of the
	 * others by a wake or a read. One outside the run knows of each brief that reached it.
	 */
	function known(id: string): TaskRecord[] {
		const told = src.standing(id)?.told ?? 0;
		return tasks
			.filter((t) => partOf(t, id))
			.filter((t, i) => {
				const p = partOf(t, id)!;
				return p.outside ? !src.outside?.missedBy(t.n, id) : i === 0 || p.told || t.n <= told;
			});
	}

	/** The task of `id`'s that a post's Ref leads to, up the chain of Refs. */
	function referred(e: BoardEntry, id: string): TaskRecord | undefined {
		const seen = new Set<number>();
		let ref = e.ref;
		while (ref && !seen.has(ref)) {
			seen.add(ref);
			const t = holding.get(ref)?.find((x) => partOf(x, id));
			if (t) return t;
			ref = board.entries.find((x) => x.seq === ref)?.ref;
		}
		return undefined;
	}

	/**
	 * What a member's result answers: the task its Ref leads to. Members often leave the Ref out, and
	 * a result then stands for all that its author knows it was asked and has not answered. With
	 * nothing left to answer, it is a further result of the last one.
	 */
	function answered(e: BoardEntry): TaskRecord[] {
		const t = referred(e, e.from);
		if (t) return [t];
		const mine = known(e.from);
		const open = mine.filter((x) => !partOf(x, e.from)!.word);
		return open.length ? open : mine.slice(-1);
	}

	function say(t: TaskRecord, line: string): void {
		t.log.add(line);
		all.add(`${t.n} ${line}`);
	}

	function keep(t: TaskRecord, e: BoardEntry): void {
		t.posts.push(e);
		holding.set(e.seq, [...(holding.get(e.seq) ?? []), t]);
		say(t, `post ${e.seq} ${e.from} ${e.kind}`);
	}

	/** File a post that is not a brief: with its author's task, and with those of the members it is for. */
	function file(e: BoardEntry): void {
		const about = (id: string) => referred(e, id) ?? known(id).at(-1) ?? [];
		const mine = e.kind === "result" ? answered(e) : [about(e.from)].flat();
		for (const t of new Set([...mine, ...e.to.flatMap(about)])) keep(t, e);
		for (const t of mine) {
			const p = partOf(t, e.from)!;
			if (p.outside) p.told = true;
			if (e.kind === "result" || (e.kind === "reject" && e.ref === t.n)) p.word = e;
		}
	}

	/** Where an agent's part in a task stands: the first of these that holds. */
	function stateOf(t: TaskRecord, p: Part, s: Standing | undefined): State {
		if (p.word) return { state: p.word.kind === "reject" ? "rejected" : "completed" };
		if (closing) return p.now;
		if (p.outside) {
			const missed = src.outside?.missedBy(t.n, p.id);
			if (missed) return { state: "failed", why: `the brief did not reach @${p.id}: ${missed}` };
			return { state: p.told ? "working" : "submitted" };
		}
		if (s?.over === "stopped") return { state: "canceled", why: `the user stopped @${p.id}` };
		if (s?.over === "exited")
			return { state: "failed", why: `@${p.id}'s ${s.activity}: a post that names it gives it one more try` };
		if (!s || !p.told) return { state: "submitted" };
		if (s.busy) return { state: "working" };
		return {
			state: "input-required",
			why: `@${p.id}'s turn ended with no result and no refusal (${s.activity}): a post that names it wakes it`,
		};
	}

	/** Take a task's state from its parts, and hand it to the reads that wait for a change. */
	function settle(t: TaskRecord, at: number): void {
		const s = together(t.parts);
		t.why = s.why;
		if (s.state === t.state) return;
		t.state = s.state;
		t.since = at;
		say(t, `state ${s.state}`);
		t.changed.signalAll(s.state);
	}

	/** Members may stand differently: hand each state that changed to the reads that wait for it. */
	function check(at = src.now()): void {
		if (ended || !tasks.length) return;
		// Each member is asked once, however many tasks it has: this runs at every event of the run.
		const asked = new Map<string, Standing | undefined>();
		const standing = (id: string) => {
			if (!asked.has(id)) asked.set(id, src.standing(id));
			return asked.get(id);
		};
		for (const t of tasks) {
			for (const p of t.parts) {
				const s = p.outside ? undefined : standing(p.id);
				p.told ||= s !== undefined && s.told >= t.n;
				p.now = stateOf(t, p, s);
			}
			settle(t, at);
			t.log.hand();
		}
		all.hand();
	}

	function onPost(e: BoardEntry): void {
		if (ended) return;
		// A brief for no one asks no one: it is a post like the others.
		const parts = e.kind === "brief" ? partsOf(e) : [];
		if (parts.length) {
			const t: TaskRecord = {
				n: e.seq,
				brief: e,
				parts,
				posts: [],
				state: "submitted",
				since: e.ts,
				log: new Log(),
				changed: new Condition(),
			};
			tasks.push(t);
			keep(t, e);
			say(t, "state submitted");
		} else if (e.kind !== "system" && e.kind !== "alert") file(e);
		check(e.ts);
	}

	/**
	 * When `id` worked on `t`: from its brief to the next one for that member. What it did before its
	 * second brief is its first task's.
	 */
	function share(t: TaskRecord, id: MemberId): Share {
		const mine = tasks.filter((x) => partOf(x, id));
		const i = mine.indexOf(t);
		return { id, from: i > 0 ? t.brief.ts : 0, until: mine[i + 1]?.brief.ts ?? Number.POSITIVE_INFINITY };
	}
	async function deliveryOf(t: TaskRecord): Promise<Delivery> {
		const got = await src.delivered(t.parts.filter((p) => !p.outside).map((p) => share(t, p.id)));
		const far = t.parts.filter((p) => p.outside);
		const why = "it works outside this run, whose files do not have it";
		return { ...got, left: [...far.map((p) => ({ what: `@${p.id}'s work`, why })), ...got.left] };
	}

	/**
	 * The run is over, and with it every task still open. If the run was finished, which is accepted
	 * once the work is done, a task whose member delivered something is completed, result post or not.
	 * Any other is canceled: no one works on it any more. What each delivered is asked first, so that
	 * the tasks end together, and those that ended before stay as they are.
	 */
	async function endAll(finished: boolean): Promise<void> {
		const open = tasks.flatMap((t) => t.parts.filter((p) => !isTerminal(p.now.state)).map((p) => ({ t, p })));
		const done = new Set<Part>();
		if (finished)
			for (const { t, p } of open) {
				if (p.outside) continue;
				const got = await src.delivered([share(t, p.id)]).catch(() => undefined);
				if (got?.artifacts.length) done.add(p);
			}
		for (const { p } of open)
			if (!p.word)
				p.now = done.has(p)
					? { state: "completed", why: `the run was finished with @${p.id}'s work in it` }
					: { state: "canceled", why: `the run ended with no result from @${p.id}` };
		ended = true;
		const at = src.now();
		for (const t of tasks) {
			settle(t, at);
			t.log.hand(true);
		}
		all.hand(true);
	}

	const idOf = (t: TaskRecord) => `${src.run}/${t.n}`;

	/** A task's post as an A2A message: the task's members are the agents, and everyone else the client. */
	function message(t: TaskRecord, e: BoardEntry): Message {
		const earlier = e === t.brief && e.ref ? holding.get(e.ref)?.[0] : undefined;
		return {
			...entryToA2a(e, src.run),
			role: partOf(t, e.from) ? "ROLE_AGENT" : "ROLE_USER",
			taskId: idOf(t),
			...(earlier ? { referenceTaskIds: [idOf(earlier)] } : {}),
		};
	}

	async function json(t: TaskRecord): Promise<string> {
		const got = await deliveryOf(t);
		const last = lastWord(t);
		const task: Task = {
			id: idOf(t),
			contextId: src.run,
			status: {
				state: t.state,
				...(last ? { message: message(t, last) } : {}),
				timestamp: new Date(t.since).toISOString(),
			},
			artifacts: deliveryToA2a(got, `tasks/${t.n}/artifacts`),
			history: t.posts.map((e) => message(t, e)),
			metadata: {
				agents: t.parts.map((p) => p.id),
				...(t.why ? { why: t.why } : {}),
				...(got.left.length ? { left: got.left } : {}),
			},
		};
		return `${JSON.stringify(taskToJson(task), null, "\t")}\n`;
	}

	/** wait's open: the state then, and the answer once a read has it. */
	interface Wait {
		from: TaskState;
		said?: Buffer;
	}
	const waitFile = (t: TaskRecord): Node =>
		readFile(`/tasks/${t.n}/wait`, {
			open(fid) {
				fid.aux = { from: t.state } satisfies Wait;
			},
			async read(fid, offset, count, signal) {
				const w = fid.aux as Wait;
				if (!w.said) {
					const now = isTerminal(t.state) || t.state !== w.from;
					w.said = Buffer.from(`${now ? t.state : await t.changed.wait(signal)}\n`);
				}
				return slice(w.said, offset, count);
			},
		});

	function taskDir(t: TaskRecord): Node {
		const path = `/tasks/${t.n}`;
		return dir(path, () => [
			textFile(`${path}/status`, () => statusOf(t), { mtime: () => Math.floor(t.since / 1000) }),
			waitFile(t),
			t.log.node(`${path}/events`, () => isTerminal(t.state)),
			textFile(`${path}/in`, () => `${t.brief.text}\n`),
			textFile(`${path}/out`, () => {
				const last = lastWord(t);
				return last ? `${last.text}\n` : "";
			}),
			textFile(`${path}/id`, () => `${idOf(t)}\n`),
			textFile(`${path}/context`, () => `${src.run}\n`),
			laterFile(`${path}/json`, () => json(t)),
			dir(`${path}/history`, () => t.posts.map(postFile)),
			artifactsDir(`${path}/artifacts`, () => deliveryOf(t)),
		]);
	}

	const ndbFile = textFile("/tasks/ndb", () => tasks.map(statusOf).join(""));
	const eventsFile = all.node("/tasks/events", () => ended);
	const node: Node = {
		...dir("/tasks", () => [ndbFile, eventsFile, ...tasks.map(taskDir)]),
		lookup(name) {
			if (name === "ndb") return ndbFile;
			if (name === "events") return eventsFile;
			const t = /^[1-9]\d*$/.test(name) ? holding.get(Number(name))?.[0] : undefined;
			return t && taskDir(t);
		},
	};

	for (const e of board.entries) onPost(e);
	return {
		node,
		onPost,
		check,
		/** The run is being shut down: from here on only a result or a refusal changes a task, until end(). */
		closing(): void {
			closing = true;
		},
		/** The run is over: `finished`, or stopped, or finished early for a blocker. */
		end(finished: boolean): Promise<void> {
			closing = true;
			ending ??= endAll(finished);
			return ending;
		},
	};
}
