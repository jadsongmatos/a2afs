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
//	<n>/checked        of a review only: what was checked, once it is answered: the commit, or without
//	                   git a line for each file, "<fingerprint>  <path>"
//
// A task is a view of the board, never a record of its own. A brief asks for work, so each brief is a
// task, and its post number is the task's. The other posts belong to the tasks of who wrote them and
// of whom they are for, so tasks/<seq> of any of them finds its author's task too. Only a member's
// posts, and how the member stands, decide a task's state (stateOf). A brief for an agent outside the
// run (outside.ts) is a task here too, and one more on that agent's own board: here, its posts decide.
//
// An agent that has a task may ask others for work of its own, with a brief whose Ref leads to that
// task (work.ts): a task that is a part of it, or, handed on, the whole of it. Both say so in status.
// An agent that waits for a part is working all the same. Whoever has the whole now does the task for
// the one that had it, so its result is the result of both.
//
// A review (review.ts) is a task too. Its result says what was found, delivers nothing, and wakes
// whoever asked for it.
//
// The run's folder keeps them, in tasks/: ndb at each change, for a run that is cut off, and at the end of
// the run all the files, as they were served then (keep). What was delivered is only said there, in
// artifacts/ndb: the team branch has it or, without git, the members' folders.
//
// Waits are a Hoare monitor's (Condition in ../ninep/tree.ts): the post, the board read or the
// controller's event that changes a state hands the new one to the reads that wait for it, before
// its own answer, and they do not look again.
import { isTerminal, type Message, type Task, type TaskState, taskToJson } from "../a2a.ts";
import { ndbText } from "../card.ts";
import { entryToA2a } from "../message.ts";
import { formatEntry, type Pair } from "../ndb.ts";
import { Condition, dir, eachFile, type Node, textFile } from "../ninep/tree.ts";
import { type BoardEntry, type MemberId, USER } from "../types.ts";
import { artifactsDir, type Delivery, deliveryToA2a, laterFile, readFile, slice } from "./artifacts.ts";
import { subjectOf, verdictOf } from "./review.ts";
import type { BoardWork, Held, LocalBoard } from "./store.ts";
import { workOf } from "./work.ts";

/** How a member stands now, as far as its tasks go. */
export interface Standing {
	/** The last post it was told of: it read it, or a turn of its started since it was made. */
	told: number;
	/** It goes on by itself: it is in a turn, or one is on its way. */
	busy: boolean;
	/**
	 * Its session is over: the user stopped it, or revoked its key, or its process ended, as `activity`
	 * says, and is not started again.
	 */
	over?: "stopped" | "revoked" | "exited";
	/** What it does now, in words, as its status file says. */
	activity: string;
	/** It is the agent of the user's session: no prompt of the run's gave it a brief at its start. */
	session?: true;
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
	/** Whether the run of this host in which `id` has the post `seq` is over. */
	isOver(seq: number, id: string): boolean;
}

/** What the tasks need besides the board. */
export interface TaskSource {
	/** The run's id, A2A's context. */
	run: string;
	/** Who gives out the run's work: the coordinator or, in a run without one, the user. */
	lead: MemberId;
	/** The clock the board's posts are dated with. */
	now(): number;
	/** How a member stands; undefined for one that is not in the run. */
	standing(id: MemberId): Standing | undefined;
	/** Whether a member is there to check the others' work, all of it: a verifier. */
	verifies?(id: MemberId): boolean;
	outside?: OutsideAgents | undefined;
	/** What members delivered in their shares of a task (../controller/deliveries.ts). */
	delivered(shares: Share[]): Promise<Delivery>;
	/** The files that the review of the post `seq` was made on, by path, for a run without git (../controller/reviews.ts). */
	checked?(seq: number): Record<string, string> | undefined;
}

/** The work of a task, as a review of it sees it: who does it, for how long, and in which tasks. */
export interface TaskWork {
	/** The number of the task. */
	n: number;
	/** It is itself a review. */
	review: boolean;
	shares: Share[];
}

/** A review that an agent was asked for. */
export interface AskedReview {
	/** The number of its task, who asked, and what is to be checked (review.ts). */
	n: number;
	by: string;
	review: string;
	/** It is still to be answered. */
	open: boolean;
}

/** Work that an agent can check: a task, by its number, and the agents that have it. */
export interface Work {
	n: number;
	ids: string[];
}

/** What the reviews of a run ask of its tasks (../controller/reviews.ts). */
export interface ReviewTasks {
	/** The work of the task that the post `seq` belongs to, with that of its parts; undefined for a post about none. */
	workOn(seq: number): TaskWork | undefined;
	/** The reviews that `id` still has to answer, the oldest first. */
	openReviews(id: string): AskedReview[];
	/**
	 * The review that a result of `id`'s is about, before it is posted. One that says what was `found`
	 * answers it. Any other only seems to: its Ref leads there, or `id` has nothing else to answer.
	 */
	reviewFor(id: string, result: { ref?: number; found: boolean }): AskedReview | undefined;
	/**
	 * What a result on the board says that its author has checked (review.ts): what it was asked to, and
	 * by whom, or, when nobody had asked, the work that its Ref leads to. Undefined for a verifier's sign-off.
	 */
	checked(e: BoardEntry): { review: string; by?: string; unasked?: Work } | undefined;
	/**
	 * The work that `id` may mean when it says that it has checked some: what the post `ref` is about or,
	 * without one, all that others have.
	 */
	works(id: string, ref?: number): Work[];
	/** Whether `id` was asked for work of its own: not only for reviews, nor for what it has handed on. */
	owes(id: string): boolean;
}

/** Work of the run's own that has no result yet, and who has it (`unfinished`). */
export interface Unfinished {
	/** The task's number. */
	n: number;
	id: MemberId;
	/** Who asked for it. */
	from: string;
	state: TaskState;
	/** It is with an agent outside the run. */
	outside: boolean;
	/** The post in which it was refused, while that has no answer. */
	refusal?: number;
	/** It is a review, of this (review.ts). */
	review?: string;
}

/** What came of a task (`results`): whose result it is, or whose check of it that nobody had asked for. */
export interface Came {
	n: number;
	id: string;
	text: string;
	/** What the check found. */
	found?: "good" | "fault";
}

interface State {
	state: TaskState;
	why?: string;
}

/** A member's part in a task. */
interface Part {
	/** Its name here: "" for one outside the run while this host knows none for it (partsOf). */
	readonly id: MemberId;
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

/**
 * The answers to `r`, which refused a request of `asker`'s: a post of `asker`'s with its Ref, a later
 * brief of `asker`'s for the one that refused, or a corrected brief from anyone, with its Ref. The user
 * sets no Ref: whatever they write to the one that refused is an answer.
 */
export const answersTo = (r: BoardEntry, asker: string, posts: readonly BoardEntry[]): BoardEntry[] =>
	posts.filter(
		(e) =>
			e.seq > r.seq &&
			(e.kind === "brief" || e.from === asker) &&
			(e.ref === r.seq || (e.from === asker && e.to.includes(r.from) && (e.kind === "brief" || asker === USER))),
	);

interface TaskRecord extends State {
	/** The brief's post number. */
	n: number;
	brief: BoardEntry;
	/** The members it is for: one, unless the brief's To names more. */
	parts: Part[];
	/** The task that its author has it from: this one is a part of that, or with `whole` all of it. */
	parent?: TaskRecord;
	whole: boolean;
	/** The tasks that its own agents made of it, the same way. */
	children: TaskRecord[];
	/** By when it is needed, in ms, and that this time is over. */
	due?: number;
	late: boolean;
	posts: BoardEntry[];
	since: number;
	log: Log;
	changed: Condition<TaskState>;
	/** What was delivered, once the run is over and nothing is any more. */
	delivery?: Promise<Delivery>;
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

	/**
	 * Answer the reads that wait at the end with what was added, and say whether anything was; with
	 * `ended`, those left get end of file.
	 */
	hand(ended = false): boolean {
		const more = this.bytes.length > this.handed;
		if (more) this.more.signalAll(this.bytes);
		this.handed = this.bytes.length;
		if (ended) this.more.signalAll(EMPTY);
		return more;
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

const isOpen = (t: TaskRecord) => !isTerminal(together(t.parts).state);
const who = (p: Part) => (p.id ? `@${p.id}` : "an agent elsewhere");
/** Who has a task, as others say it: its agents and its number. */
const whoHas = (t: TaskRecord) => `${t.parts.map(who).join(" and ")} (task ${t.n})`;

/** The task that `p` made of all of `t` when it handed it on, if it did: the last one. */
const handedOn = (t: TaskRecord, p: Part): TaskRecord | undefined =>
	t.children.filter((c) => c.whole && c.brief.from === p.id).at(-1);

/** Whether another has the whole of `p`'s task now: it is at work on it, or still to start. */
const isElsewhere = (t: TaskRecord, p: Part): boolean => {
	const other = handedOn(t, p);
	return other !== undefined && isOpen(other);
};

/** The last result or refusal of each of its members, and the results of those it was handed on to, oldest first. */
const words = (t: TaskRecord): BoardEntry[] =>
	[
		...t.parts.flatMap((p) => p.word ?? []),
		...t.children.filter((c) => c.whole && together(c.parts).state === "completed").flatMap(words),
	].sort((a, b) => a.seq - b.seq);

const lastWord = (t: TaskRecord): BoardEntry | undefined => words(t).at(-1);

/** A task, and those it was handed on from: what is about it is about them too. */
const lineage = (t: TaskRecord): TaskRecord[] => [t, ...(t.whole && t.parent ? lineage(t.parent) : [])];

/** What a review found, by its last word. */
const verdictOn = (t: TaskRecord) => (t.brief.review ? verdictOf(lastWord(t)?.review) : undefined);

/** The first line of a brief, short enough for a list: what mail calls the subject. */
function subject(e: BoardEntry): string {
	const line = ndbText(e.text.split("\n")[0]!);
	return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

function statusOf(t: TaskRecord): string {
	const last = lastWord(t);
	const { review } = t.brief;
	const found = verdictOn(t);
	const p = (attr: string, val: string): Pair => ({ attr, val: ndbText(val) });
	return formatEntry([
		[
			p("task", String(t.n)),
			...t.parts.filter((x) => x.id).map((x) => p("agent", x.id)),
			p("from", t.brief.from),
			...(t.parent ? [p("parent", String(t.parent.n))] : []),
			...(t.whole ? [p("whole", "yes")] : []),
			...t.children.map((c) => p(c.whole ? "handed" : "part", String(c.n))),
			...(t.due === undefined ? [] : [p("due", new Date(t.due).toISOString())]),
			...(review ? [p("review", review)] : []),
			...(found ? [p("found", found.good ? "good" : "fault"), ...(found.at ? [p("at", found.at)] : [])] : []),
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
	/** Rings when the time of the next task to run out of it is over. */
	let alarm: NodeJS.Timeout | undefined;

	/**
	 * The agents a brief is for, members or not: those its author named in To, whom its signature covers
	 * (its `p` tags). The board adds to `to` whoever the text mentions, who is not asked for the work.
	 * Only when To names no agent is it for the first one mentioned. The user, whom a post may be for
	 * too, is no agent, and takes no task. A brief that hands on a task elsewhere (`parent`) also comes
	 * here when who asked for that is here: its agent may be one that this host knows only by its key.
	 */
	function partsOf(e: BoardEntry, parent: TaskRecord | undefined): Part[] {
		const own = new Map(keys());
		const named = new Set((e.nostr?.tags ?? []).flatMap(([tag, key]) => (tag === "p" && key ? key : [])));
		named.delete(own.get(USER) ?? "");
		const agents = e.to.flatMap((id) => {
			const outside = !src.standing(id);
			const key = outside ? src.outside?.keyOf(id) : own.get(id);
			if (outside && !key) return [];
			// A member has one key under its second name too (outside.ts): the post says which of the two is only told.
			const isAsked = named.has(key ?? "") && !e.told?.includes(id);
			return { part: { id, outside, told: false, now: { state: "submitted" as const } }, asked: isAsked };
		});
		const asked = agents.filter((a) => a.asked);
		if (named.size && !asked.length)
			return [...(e.whole && parent ? named : [])].map((key) => ({
				get id() {
					return board.outside?.nameOf(key, e.seq) ?? "";
				},
				outside: true,
				told: false,
				now: { state: "submitted" },
			}));
		return (asked.length ? asked : agents.slice(0, 1)).map((a) => a.part);
	}

	/**
	 * The tasks `id` knows it has, oldest first. A member's first is in its prompt; it is told of the
	 * others by a wake or a read, as the session's agent is of all of its own. One outside the run knows of
	 * each brief that reached it.
	 */
	function known(id: string): TaskRecord[] {
		const { told = 0, session } = src.standing(id) ?? {};
		return tasks
			.filter((t) => partOf(t, id))
			.filter((t, i) => {
				const p = partOf(t, id)!;
				if (p.outside) return !src.outside?.missedBy(t.n, id);
				return (i === 0 && !session) || p.told || t.n <= told;
			});
	}

	/** Those of them that it still has to answer: not those that are with another, or whose time is over. */
	const left = (id: string): TaskRecord[] =>
		known(id).filter((t) => {
			const p = partOf(t, id)!;
			return !p.word && !t.late && !isElsewhere(t, p) && !isDone(t, p);
		});
	/** Whether the one that `p` handed the task on to has done it. */
	const isDone = (t: TaskRecord, p: Part): boolean => {
		const other = handedOn(t, p);
		return other !== undefined && together(other.parts).state === "completed";
	};

	/** The task of `id`'s that a post's Ref leads to, up the chain of Refs; with `is`, the first such one. */
	function referred(
		e: Pick<BoardEntry, "ref">,
		id: string,
		is: (t: TaskRecord) => boolean = () => true,
	): TaskRecord | undefined {
		const seen = new Set<number>();
		let ref = e.ref;
		while (ref && !seen.has(ref)) {
			seen.add(ref);
			const t = holding.get(ref)?.find((x) => partOf(x, id) && is(x));
			if (t) return t;
			ref = board.entries.find((x) => x.seq === ref)?.ref;
		}
		return undefined;
	}

	/**
	 * The task that a result is given for by another than its agents: its Ref is the number of a brief that
	 * asks nothing of its author. What a review found is about that task, and no result of it.
	 */
	const inStead = (e: BoardEntry): TaskRecord | undefined =>
		e.kind === "result" && !verdictOf(e.review) && !holding.get(e.ref ?? 0)?.some((t) => partOf(t, e.from))
			? tasks.find((t) => t.n === e.ref)
			: undefined;

	/**
	 * Who asked for the work of a task, and waits for its result: its brief's author, or, once it is
	 * handed on, whoever asked for it first; and those who handed it on, who have nothing left to do.
	 * When that began on another board, whoever asked first is not one of the run's own.
	 */
	function askers(t: TaskRecord): { first?: string; between: string[] } {
		if (!t.whole) return { first: t.brief.from, between: [] };
		const all = lineage(t);
		const top = all.at(-1)!;
		const key = workOf(t.brief.nostr?.tags ?? []).asker;
		const first = top.whole ? key && board.outside?.nameOf(key) : top.brief.from;
		return { ...(first ? { first } : {}), between: all.flatMap((x) => (x.whole ? x.brief.from : [])) };
	}

	/** Whether there is anything to check in a task: it is no review itself, nor a verifier's, nor done outside the run. */
	const isWork = (t: TaskRecord): boolean =>
		!t.brief.review && t.parts.some((p) => !p.outside && !src.verifies?.(p.id));

	/**
	 * The work that the post `ref` is about, as `id` reads it: the task that it is the brief of; else its
	 * author's own; else that of the others it is for, as when the coordinator asks two members to check
	 * each other's work.
	 */
	function workIn(id: string, ref: number): TaskRecord[] {
		const held = holding.get(ref) ?? [];
		const itself = held.find((t) => t.n === ref);
		if (itself) return isWork(itself) ? [itself] : [];
		const by = board.entries.find((x) => x.seq === ref)?.from ?? "";
		const work = held.filter(isWork);
		const its = work.find((t) => partOf(t, by));
		return its ? [its] : work.filter((t) => !partOf(t, id));
	}

	/**
	 * The work that a member's result is about, when it says what it found there: what its Ref leads to,
	 * if that is one task. A verifier's is about all the work, whatever its Ref.
	 */
	function workFound(e: Pick<BoardEntry, "from" | "ref">): TaskRecord | undefined {
		if (!e.ref || !board.roster.includes(e.from) || src.verifies?.(e.from)) return undefined;
		const [t, more] = workIn(e.from, e.ref);
		return more ? undefined : t;
	}

	/** Whether a review is of this work, or of a part of it. One of a commit, or of all the work, may be. */
	function isOf(review: TaskRecord, work: TaskRecord): boolean {
		const s = subjectOf(review.brief.review);
		const of = s && "task" in s ? holding.get(s.task)?.[0] : undefined;
		return !of || within(of).includes(work) || within(work).includes(of);
	}

	/**
	 * What each result answers, by its post. It is worked out before the post is made, to tell those who
	 * wait for it, and holds from then on.
	 */
	const answers = new WeakMap<BoardEntry, TaskRecord[]>();
	/** The work of others that a result says its author has checked, though nobody had asked it to: such a one answers nothing. */
	const unasked = new WeakMap<BoardEntry, TaskRecord>();

	/**
	 * What a member's result answers: the task its Ref leads to. Members often leave the Ref out. A
	 * result then stands for all that its author still has to answer: to those it names, if they asked it
	 * for something; else to the run's lead; else to anyone. With nothing left to answer, it is a
	 * further result of the last one. A member's does not answer a task that another has now: that one
	 * will. The coordinator ends the run with a result, which is its summary: one of its own answers a
	 * task only by its Ref. One that is given for the task of another (inStead) answers none of its author's.
	 *
	 * A result that says what a review found answers that review (reviewOf), and no other result does:
	 * that work is done says nothing of work that is to be checked.
	 */
	function answered(e: BoardEntry): TaskRecord[] {
		const had = answers.get(e);
		if (had) return had;
		const review = e.review ? reviewOf(e) : undefined;
		const work = verdictOf(e.review) && !review ? workFound(e) : undefined;
		if (work && !partOf(work, e.from)) {
			unasked.set(e, work);
			answers.set(e, []);
			return [];
		}
		const mine = left(e.from).filter((x) => !x.brief.review);
		const askedBy = (is: (id: string) => boolean) =>
			mine.filter((x) => [askers(x).first ?? "", ...askers(x).between].some(is));
		const one = review ?? referred(e, e.from);
		const some = one
			? [one]
			: e.from === "coordinator" || inStead(e)
				? []
				: ([askedBy((id) => e.to.includes(id)), askedBy((id) => id === src.lead), mine].find((x) => x.length) ??
					known(e.from)
						.filter((x) => !x.brief.review)
						.slice(-1));
		const got = some.filter((t) => {
			const p = partOf(t, e.from)!;
			return (p.outside || !isElsewhere(t, p)) && (!t.brief.review || verdictOf(e.review) !== undefined);
		});
		answers.set(e, got);
		return got;
	}

	/**
	 * The review that a post which says what was found is the answer to: the one its Ref leads to; else
	 * the last that its author still has to answer; else the last that it answered, of which it is a
	 * further result. There is none when nobody asked for one of what the post is about.
	 */
	function reviewOf(e: Pick<BoardEntry, "from" | "ref">): TaskRecord | undefined {
		const work = workFound(e);
		const is = (t: TaskRecord) => t.brief.review !== undefined && (!work || isOf(t, work));
		const word = (t: TaskRecord) => partOf(t, e.from)?.word?.seq ?? 0;
		const last = () =>
			known(e.from)
				.filter(is)
				.sort((x, y) => word(x) - word(y))
				.at(-1);
		return referred(e, e.from, is) ?? left(e.from).filter(is).at(-1) ?? last();
	}

	/** Whom a post about work concerns, whether it names them or not (BoardWork in store.ts). */
	function concerns(e: BoardEntry): { waiting: string[]; told: string[] } {
		const waiting = new Set<string>();
		const told = new Set<string>();
		if (e.kind === "result")
			for (const t of [...answered(e), ...[inStead(e) ?? []].flat()]) {
				const { first, between } = askers(t);
				for (const id of between) told.add(id);
				// The coordinator reads the answers to its own briefs when they name it or no one, or it is
				// woken: a worker hands its work to the verifier, and what a verifier tells others alone, the
				// owner of a failure say, is no sign-off. The answer to a review is for whoever asked, always.
				const reads = t.parent || t.whole || t.brief.review || !e.to.length;
				if (first && (first !== "coordinator" || reads)) waiting.add(first);
			}
		// A check that nobody asked for is for whoever has the work.
		const work = unasked.get(e);
		for (const { p } of work ? doers(work) : []) if (!p.outside) waiting.add(p.id);
		// Whoever asked for a task hears who has it now, or that it is back with the one that had it.
		const from = e.kind === "brief" && e.whole ? referred(e, e.from) : undefined;
		const back = e.kind === "reject" ? tasks.find((t) => t.n === e.ref && t.whole)?.parent : undefined;
		for (const t of [from ?? [], back ?? []].flat()) {
			const { first, between } = askers(t);
			for (const id of [...between, ...(first ? [first] : [])]) told.add(id);
		}
		return { waiting: [...waiting], told: [...told].filter((id) => !waiting.has(id)) };
	}

	/**
	 * The task of `id`'s that a post leads to, for a brief about it (Held in store.ts). Without a post, it
	 * is the one task that `id` has to answer; with more than one, whoever asks must say which. A review
	 * that `id` was asked for does not count next to work of its own, which is what it needs others for.
	 */
	function held(id: string, ref?: number): Held | undefined {
		const open = ref ? [] : left(id);
		const own = open.filter((t) => !t.brief.review);
		const mine = own.length === 1 ? own : open;
		if (mine.length > 1)
			throw new Error(
				`Post not sent: a brief asks for work, and you have ${mine.length} open tasks that it may be for, ${mine.map((t) => `#${t.n}`).join(" and ")}. To tell or ask something, such as for a copy, leave kind out. To ask for work, set ref to the number of the task that it is for.`,
			);
		const t = ref ? referred({ ref }, id) : mine[0];
		const p = t && partOf(t, id);
		if (!t || !p) return undefined;
		const { had = [], asker } = workOf(t.brief.nostr?.tags ?? []);
		const from = t.brief.nostr?.pubkey;
		const gone =
			p.word?.kind === "result"
				? `you answered it in #${p.word.seq}`
				: isElsewhere(t, p)
					? `${whoHas(handedOn(t, p)!)} has it now`
					: isDone(t, p)
						? `${whoHas(handedOn(t, p)!)} has done it`
						: undefined;
		return {
			n: t.n,
			text: t.brief.text,
			had: [...had, ...(from ? [from] : [])],
			...((asker ?? from) ? { asker: asker ?? from! } : {}),
			...(t.due === undefined ? {} : { due: t.due }),
			...(t.brief.review ? { review: t.brief.review } : {}),
			...(gone ? { gone } : {}),
		};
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

	/** File a post that is not a brief: with its author's task, or the one its result is about, and with those of the members it is for. */
	function file(e: BoardEntry): void {
		const about = (id: string) => referred(e, id) ?? known(id).at(-1) ?? [];
		const answer = e.kind === "result" ? answered(e) : [];
		const mine = answer.length ? answer : [inStead(e) ?? unasked.get(e) ?? about(e.from)].flat();
		for (const t of new Set([...mine, ...mine.flatMap(lineage), ...e.to.flatMap(about)])) keep(t, e);
		for (const t of e.kind === "result" ? answer : mine) {
			const p = partOf(t, e.from)!;
			if (p.outside) p.told = true;
			if (e.kind === "result" || (e.kind === "reject" && e.ref === t.n)) p.word = e;
		}
	}

	/** Where an agent's part in a task stands: the first of these that holds. */
	function stateOf(t: TaskRecord, p: Part, s: Standing | undefined): State {
		const other = handedOn(t, p);
		if (p.word && !(other && other.n > p.word.seq))
			return { state: p.word.kind === "reject" ? "rejected" : "completed" };
		if (isDone(t, p)) return { state: "completed" };
		if (closing) return p.now;
		if (t.late)
			return {
				state: "canceled",
				why: `it was needed by ${new Date(t.due!).toISOString()}, and no result came by then`,
			};
		if (isElsewhere(t, p)) return { state: "working", why: `${who(p)} handed it on to ${whoHas(other!)}` };
		if (p.outside) {
			const missed = src.outside?.missedBy(t.n, p.id);
			if (missed) return { state: "failed", why: `the brief did not reach @${p.id}: ${missed}` };
			if (src.outside?.isOver(t.n, p.id))
				return { state: "failed", why: `the run that @${p.id} had it in is over, and no result came` };
			return { state: p.told ? "working" : "submitted" };
		}
		if (s?.over === "stopped") return { state: "canceled", why: `the user stopped @${p.id}` };
		// Its work was not called off: someone else may do it.
		if (s?.over === "revoked") return { state: "failed", why: `the user revoked the key of @${p.id}` };
		if (s?.over === "exited")
			return { state: "failed", why: `@${p.id}'s ${s.activity}: a post that names it gives it one more try` };
		if (!s || !p.told) return { state: "submitted" };
		if (s.busy) return { state: "working" };
		const waits = t.children.filter((c) => c.brief.from === p.id && !c.whole && isOpen(c));
		if (waits.length) return { state: "working", why: `@${p.id} waits for ${waits.map(whoHas).join(", ")}` };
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
		// A task depends on those its agents made of it, which are younger: the youngest first.
		for (const t of [...tasks].reverse())
			for (const p of t.parts) {
				const s = p.outside ? undefined : standing(p.id);
				p.told ||= s !== undefined && s.told >= t.n;
				p.now = stateOf(t, p, s);
			}
		for (const t of tasks) {
			settle(t, at);
			t.log.hand();
		}
		if (all.hand()) keepNdb();
	}

	const ndb = (): string => tasks.map(statusOf).join("");
	function keepNdb(): void {
		try {
			board.write("tasks/ndb", ndb());
		} catch {
			// Only a run that is cut off needs it: a disk that is full keeps no member from going on.
		}
	}

	/** Set the alarm for the next task whose time will be over. */
	function setAlarm(): void {
		clearTimeout(alarm);
		const next = Math.min(...tasks.map((t) => (t.late ? undefined : t.due) ?? Number.POSITIVE_INFINITY));
		if (closing || ended || !Number.isFinite(next)) return;
		// A timer holds at most 2^31 - 1 ms: for a later time, it is set again when it rings.
		alarm = setTimeout(timeUp, Math.min(Math.max(1, next - src.now()), 2 ** 31 - 1));
		alarm.unref();
	}

	/**
	 * The time of one or more tasks is over. Those still open are canceled, and one post tells who asked
	 * for them and who had them. That post itself changes the states (onPost), once it has woken those it
	 * is for: else the task of the one that asked would look, for a moment, as if that one stood still.
	 */
	function timeUp(): void {
		const now = src.now();
		const over = tasks.filter((t) => !t.late && t.due !== undefined && t.due <= now);
		const open = over.filter((t) => !isTerminal(t.state));
		for (const t of over) t.late = true;
		setAlarm();
		if (!open.length) return;
		const here = (id: string) => id === USER || board.roster.includes(id);
		const said = open.map((t) => `#${t.n}, which @${t.brief.from} asked of ${t.parts.map(who).join(" and ")}`);
		board.postSync("system", {
			kind: "system",
			to: [...new Set(open.flatMap((t) => [t.brief.from, ...t.parts.map((p) => p.id)]))].filter(here),
			ref: open[0]!.n,
			mentionsOnly: true,
			text: `Time is up, with no result, for ${said.join(", and for ")}. ${open.length > 1 ? "They are" : "It is"} canceled: whoever was doing it can stop, and whoever asked for it does without it, or asks again with more time.`,
		});
	}

	function onPost(e: BoardEntry): void {
		if (ended) return;
		// A brief for no one asks no one: it is a post like the others.
		const parent = e.kind === "brief" ? referred(e, e.from) : undefined;
		const parts = e.kind === "brief" ? partsOf(e, parent) : [];
		if (parts.length) {
			const t: TaskRecord = {
				n: e.seq,
				brief: e,
				parts,
				...(parent ? { parent } : {}),
				whole: e.whole === true,
				children: [],
				...(e.due === undefined ? {} : { due: e.due }),
				late: false,
				posts: [],
				state: "submitted",
				since: e.ts,
				log: new Log(),
				changed: new Condition(),
			};
			tasks.push(t);
			keep(t, e);
			if (parent) {
				parent.children.push(t);
				keep(parent, e);
				const p = partOf(parent, e.from)!;
				if (p.outside) p.told = true;
			}
			say(t, "state submitted");
			if (t.due !== undefined) setAlarm();
		} else if (e.kind !== "system" && e.kind !== "alert") file(e);
		check(e.ts);
	}

	/**
	 * When `id` worked on `t`: from its brief to the next one for that member. What it did before its
	 * second brief is its first task's. A review takes no part of it: whoever checks work makes none.
	 */
	function share(t: TaskRecord, id: MemberId): Share {
		const mine = tasks.filter((x) => partOf(x, id) && !x.brief.review);
		const i = mine.indexOf(t);
		return { id, from: i > 0 ? t.brief.ts : 0, until: mine[i + 1]?.brief.ts ?? Number.POSITIVE_INFINITY };
	}
	/**
	 * The members that wait for work that `id` was asked for, as a sentence to add to a notice that it
	 * does not go on. The coordinator, who is told of its members, is not among them.
	 */
	function waitingFor(id: string): string {
		const open = tasks.filter((t) => {
			const p = partOf(t, id);
			const { from } = t.brief;
			return p && !isTerminal(p.now.state) && !handedOn(t, p) && from !== "coordinator" && board.roster.includes(from);
		});
		const said = [...new Set(open.map((t) => t.brief.from))].map((from) => {
			const its = open.filter((t) => t.brief.from === from).map((t) => `#${t.n}`);
			return `@${from} waits for its result of ${its.join(" and ")}`;
		});
		return said.length ? ` ${said.join(", ")}: go on without it, or ask another agent.` : "";
	}

	/** The results that others than its agents gave for a task. */
	const byOthers = (t: TaskRecord): BoardEntry[] => t.posts.filter((e) => inStead(e) === t);

	/**
	 * The tasks that the run's lead and its members gave out, but not those made as a part of another:
	 * whoever asked for the part answers for the whole.
	 */
	const given = () =>
		tasks.filter((t) => !t.parent && (t.brief.from === src.lead || board.roster.includes(t.brief.from)));

	/**
	 * What of that has no result yet: for each such task who has it or, while that one waits for others,
	 * who has what it waits for. One that was canceled was given up, and one whose refusal was answered was
	 * too, or is another task now; but its agent goes on with it when all that the user did was write to it.
	 * One that its agent refused, or cannot do any more, is done once another has given its result.
	 */
	function unfinished(): Unfinished[] {
		const lacking = (t: TaskRecord): Unfinished[] =>
			t.parts.flatMap((p) => {
				const { state } = p.now;
				if (state === "completed" || state === "canceled") return [];
				if (isTerminal(state) && byOthers(t).length) return [];
				const answers = state === "rejected" ? answersTo(p.word!, t.brief.from, board.entries) : [];
				if (answers.some((e) => e.from !== USER || e.kind === "brief")) return [];
				const others = t.children.filter((c) => c.brief.from === p.id && isOpen(c));
				if (others.length) return others.flatMap(lacking);
				const refusal = state === "rejected" && !answers.length ? { refusal: p.word!.seq } : {};
				const review = t.brief.review ? { review: t.brief.review } : {};
				return [{ n: t.n, id: p.id, from: t.brief.from, state, outside: p.outside, ...refusal, ...review }];
			});
		return given().flatMap(lacking);
	}

	/** What came of the work that was given out: the results of each task, and what others found in it unasked. */
	const results = (): Came[] =>
		given().flatMap((t) => [
			...[...words(t), ...byOthers(t)]
				.filter((e) => e.kind === "result")
				.map((e) => ({ n: t.n, id: e.from, text: e.text })),
			...within(t).flatMap((x) =>
				x.posts
					.filter((e) => unasked.get(e) === x)
					.map((e) => ({
						n: x.n,
						id: e.from,
						text: e.text,
						found: verdictOf(e.review)!.good ? ("good" as const) : ("fault" as const),
					})),
			),
		]);

	/** The agents of a task and, once it was handed on, those who had it then. */
	const doers = (t: TaskRecord): { t: TaskRecord; p: Part }[] => [
		...t.parts.map((p) => ({ t, p })),
		...t.children.filter((c) => c.whole).flatMap(doers),
	];
	const deliveryOf = (t: TaskRecord): Promise<Delivery> => {
		if (!ended) return deliveredFor(t);
		t.delivery ??= deliveredFor(t);
		return t.delivery;
	};
	async function deliveredFor(task: TaskRecord): Promise<Delivery> {
		if (task.brief.review) return { artifacts: [], left: [] };
		const all = doers(task);
		const got = await src.delivered(all.filter(({ p }) => !p.outside).map(({ t, p }) => share(t, p.id)));
		const far = all.filter(({ p }) => p.outside);
		const why = "it works outside this run, whose files do not have it";
		return { ...got, left: [...far.map(({ p }) => ({ what: `${who(p)}'s work`, why })), ...got.left] };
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
				if (p.outside || t.brief.review) continue;
				const got = await src.delivered([share(t, p.id)]).catch(() => undefined);
				if (got?.artifacts.length) done.add(p);
			}
		// The youngest first: one that was handed on ends as the task it became. One may have been answered meanwhile.
		for (const { t, p } of open.reverse()) {
			if (isTerminal(p.now.state)) continue;
			if (isDone(t, p)) p.now = together(handedOn(t, p)!.parts);
			else
				p.now = done.has(p)
					? { state: "completed", why: `the run was finished with ${who(p)}'s work in it` }
					: { state: "canceled", why: `the run ended with no result from ${who(p)}` };
		}
		ended = true;
		const at = src.now();
		for (const t of tasks) {
			settle(t, at);
			t.log.hand(true);
		}
		all.hand(true);
	}

	/** A task, those it was handed on as and those that are a part of it, but for the reviews among them. */
	const within = (t: TaskRecord): TaskRecord[] => [t, ...t.children.filter((c) => !c.brief.review).flatMap(within)];

	function workOn(seq: number): TaskWork | undefined {
		const t = holding.get(seq)?.[0];
		if (!t) return undefined;
		const shares = within(t).flatMap((x) => x.parts.filter((p) => !p.outside).map((p) => share(x, p.id)));
		return { n: t.n, review: t.brief.review !== undefined, shares };
	}

	const asReview = (t: TaskRecord, id: string): AskedReview => ({
		n: t.n,
		by: t.brief.from,
		review: t.brief.review!,
		open: left(id).includes(t),
	});
	const openReviews = (id: string): AskedReview[] =>
		left(id)
			.filter((t) => t.brief.review)
			.map((t) => asReview(t, id));
	function reviewFor(id: string, { ref, found }: { ref?: number; found: boolean }): AskedReview | undefined {
		const mine = left(id);
		const only = mine.every((t) => t.brief.review) ? mine.at(-1) : undefined;
		const t = found ? reviewOf({ from: id, ...(ref ? { ref } : {}) }) : ref ? referred({ ref }, id) : only;
		return t?.brief.review ? asReview(t, id) : undefined;
	}
	const asWork = (t: TaskRecord): Work => ({ n: t.n, ids: t.parts.map((p) => p.id) });
	const works = (id: string, ref?: number): Work[] =>
		(ref ? workIn(id, ref) : tasks.filter((t) => isWork(t) && !partOf(t, id))).map(asWork);
	function checkedIn(e: BoardEntry): { review: string; by?: string; unasked?: Work } | undefined {
		const work = unasked.get(e);
		if (work) return { review: String(work.n), unasked: asWork(work) };
		const brief = answers.get(e)?.find((t) => t.brief.review)?.brief;
		return brief && { review: brief.review!, by: brief.from };
	}
	const owes = (id: string): boolean =>
		tasks.some((t) => {
			const p = partOf(t, id);
			return p !== undefined && !t.brief.review && !isElsewhere(t, p) && !isDone(t, p);
		});

	const idOf = (t: TaskRecord) => `${src.run}/${t.n}`;

	/** A task's post as an A2A message: the task's members are the agents, and everyone else the client. */
	function message(t: TaskRecord, e: BoardEntry): Message {
		const earlier = e === t.brief && e.ref ? holding.get(e.ref)?.[0] : undefined;
		return {
			...entryToA2a(e, src.run),
			role: doers(t).some(({ p }) => p.id === e.from) ? "ROLE_AGENT" : "ROLE_USER",
			taskId: idOf(t),
			...(earlier ? { referenceTaskIds: [idOf(earlier)] } : {}),
		};
	}

	async function json(t: TaskRecord): Promise<string> {
		const got = await deliveryOf(t);
		const last = lastWord(t);
		const found = verdictOn(t);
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
				agents: t.parts.flatMap((p) => p.id || []),
				...(t.parent ? { parent: idOf(t.parent) } : {}),
				...(t.due === undefined ? {} : { due: new Date(t.due).toISOString() }),
				...(t.brief.review ? { review: t.brief.review } : {}),
				...(found ? { found: found.good ? "good" : "fault", ...(found.at ? { at: found.at } : {}) } : {}),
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

	/** What a review was made on: its commit, or the files, as sha256sum lists them. */
	function checked(t: TaskRecord): string {
		const found = verdictOn(t);
		if (!found) return "";
		if (found.at) return `${found.at}\n`;
		const files = Object.entries(src.checked?.(lastWord(t)!.seq) ?? {});
		return files.map(([path, print]) => `${print}  ${path}\n`).join("");
	}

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
			...(t.brief.review ? [textFile(`${path}/checked`, () => checked(t))] : []),
		]);
	}

	const ndbFile = textFile("/tasks/ndb", ndb);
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
	const close = () => {
		closing = true;
		clearTimeout(alarm);
	};
	return {
		node,
		onPost,
		check,
		held,
		waitingFor,
		unfinished,
		results,
		reviews: { workOn, openReviews, reviewFor, checked: checkedIn, works, owes } satisfies ReviewTasks,
		/** What the board asks of the tasks. */
		work: { held, concerns } satisfies BoardWork,
		/** The run is being shut down: from here on only a result or a refusal changes a task, until end(). */
		closing: close,
		/** The run is over: `finished`, or stopped, or finished early for a blocker. */
		end(finished: boolean): Promise<void> {
			close();
			ending ??= endAll(finished);
			return ending;
		},
		/** The run is over, and its files are served no more: its folder keeps them. Returns what went wrong. */
		keep: (signal: AbortSignal): Promise<Error[]> =>
			eachFile(node, (path, bytes) => board.write(`tasks/${path}`, bytes), {
				uname: USER,
				signal,
				leave: (path) => /^\d+\/artifacts\/\d+\/(body|files)$/.test(path),
			}),
	};
}
