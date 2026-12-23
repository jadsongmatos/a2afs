// New agents for a run that is going. Any agent of the run may suggest one, and the user may ask for
// one; only the user's yes makes it. Until then there is nothing of it but what was asked, kept here,
// and a post that says so: no folder, no key, no process and no name on the roster.
//
// A member suggests through the run's file `suggest` (../suggestion.ts has its text), and the
// coordinator, whose process this is, through the same call. The file works as a post file does
// (board/files.ts): what one open writes is one suggestion, taken when the file is closed or read. A
// read waits for the user's answer, as in a Hoare monitor (Condition in ../ninep/tree.ts): the decision
// hands the answer to the reads that wait for it. The answer is also a post, which wakes whoever
// suggested, so an agent need not wait: a turn that waited for the user would hold a turn slot.
import { QTFILE } from "../ninep/fcall.ts";
import { NONE } from "../ninep/server.ts";
import { Condition, type Fid, type Node, qidPath } from "../ninep/tree.ts";
import { type AgentAsk, checkSuggestion, type Decision, parseSuggestion, type Suggestion } from "../suggestion.ts";
import type { BoardEntry, MemberId, PlanMember } from "../types.ts";

/** What the suggestions need of the run they are for. */
export interface SuggestionsHost {
	/** The most suggestions the run's agents may make (policy suggestAgents). */
	readonly most: number;
	/** Why no agent can join the run now, or undefined while one can. */
	closed(): string | undefined;
	/** The member it would be, in this run. Throws what to fix: a taken id, say. */
	member(s: Suggestion): PlanMember;
	/** Whether this host knows the agent. */
	known(id: MemberId): boolean;
	/** In a timed run, the minutes it has left. */
	minutesLeft(): number | undefined;
	/** Asks the user; undefined when they put it off. Not there without a screen to ask on. */
	readonly ask?: (ask: AgentAsk, signal: AbortSignal) => Promise<Decision | undefined>;
	/**
	 * Makes the agent, starts it, puts it on the team and gives it its brief, unless `signal` stops it
	 * first. Returns the brief's post; when it throws, nothing of the agent is left.
	 */
	join(member: PlanMember, signal: AbortSignal): Promise<BoardEntry>;
	/** A post by the system, which wakes only `wake`. */
	post(text: string, wake: MemberId[], ref?: number): BoardEntry;
	/** Something the user must know. */
	notice(text: string): void;
	/** What waits for the user, or who is joining, changed. */
	changed(): void;
}

/**
 * The other thing that agents ask of the user through a run: to accept the computer of an agent that a
 * post introduces (introductions.ts). It is a question like a suggestion, within the same limits.
 */
export interface AlsoAsked {
	/** The one that waits for the user's answer, in a few words. */
	readonly waiting: string | undefined;
	/** Put it on the user's screen again. */
	review(): Promise<void>;
	/** The user takes no more of these: it is answered no. */
	refuse(reason: string): void;
	/** The run is ending. */
	end(why: string): void;
}

/** What a suggestion came to: the answer, once there is one, and the reads that wait for it. */
interface Outcome {
	answer?: string;
	readonly answered: Condition<string>;
}

/** A suggestion, or a request of the user's own (no `by`), without an answer yet. */
interface Open extends Outcome {
	readonly by?: MemberId | "user";
	readonly asked: Suggestion;
	readonly member: PlanMember;
	/** The post that says it was suggested. */
	seq?: number;
	/** Takes the question off the screen, and stops an agent that is starting, when the run ends. */
	readonly stop: AbortController;
	/** The question is on the user's screen. */
	shown: boolean;
	/** The user said yes, and the agent is starting. */
	joining?: Promise<BoardEntry>;
}

/** Who suggests, in a sentence: without an @, so that the name wakes no one. */
export const named = (id: MemberId | "user") => (id === "coordinator" || id === "user" ? `the ${id}` : id);
/** An agent's words inside a sentence of a post: its names wake no one, and the sentence ends once. */
export const quoted = (s: string) => s.replace(/@([\w-]+)/g, "$1").replace(/[\s.]+$/, "");
/** What makes a suggestion the same as an earlier one: the work, whatever its name and reason are now. */
const work = (m: PlanMember) => `${m.role} ${m.brief.toLowerCase().replace(/\s+/g, " ")}`;

/** The most text one suggestion takes: more than any brief may have, and a bound for a file copied there by mistake. */
const TEXT_MAX = 64 * 1024;
const EMPTY = Buffer.alloc(0);

/** One open of the file: what was written to it since it was last taken, and what its reads give. */
interface Opened {
	text: Buffer;
	of?: Outcome;
	said?: Buffer;
	/** Where its last write ended, and where the answer starts: there for a reader that shares the writer's place in the file (`exec 3<>suggest`), else at 0. */
	end: number;
	start: number;
}

export class Suggestions {
	private readonly host: SuggestionsHost;
	private readonly open = new Set<Open>();
	/** What the user refused, by its work: the post it was, and their reason. */
	private readonly refused = new Map<string, { seq?: number; reason?: string }>();
	/** Per author, what became of its last suggestion through the file: a read of the file alone gives it. */
	private readonly last = new Map<string, Outcome>();
	/** How many suggestions of the run's agents reached the user. */
	private made = 0;
	private off: boolean;
	/** Why no agent joins any more, once the run is ending. */
	private over: string | undefined;
	/** The introductions that the user is asked about. */
	also: AlsoAsked | undefined;

	constructor(host: SuggestionsHost) {
		this.host = host;
		this.off = host.most === 0;
	}

	/** The agents' suggestion that waits for the user's answer, if one does. */
	get waiting(): AgentAsk | undefined {
		const o = this.theirs();
		return o && this.askOf(o);
	}

	/** What the user has to decide, a suggestion or an introduction, in a few words; undefined when nothing waits. */
	get question(): string | undefined {
		const o = this.theirs();
		return o ? `new agent @${o.member.id}?` : this.also?.waiting;
	}

	/**
	 * Why the user cannot be asked about an introduction now, or undefined when they can. It is said to an
	 * agent outside the run, so it tells nothing of what else they were asked.
	 */
	get barred(): string | undefined {
		if (this.over) return this.over;
		if (this.off) return "they take no suggestions";
		if (this.question) return "they have another question to decide first: try again later";
		if (this.made >= this.host.most) return "they were asked as often as this run may ask them";
		return undefined;
	}

	/** An introduction has reached the user: it counts as a suggestion does. */
	count(): void {
		this.made++;
	}

	/** Whether an agent may still come: the user has one to decide, their own request included, or one is starting. */
	get pending(): boolean {
		return this.open.size > 0;
	}

	/** The agents that are starting, because the user said yes. */
	get joining(): MemberId[] {
		return [...this.open].filter((o) => o.joining).map((o) => o.member.id);
	}

	/** Whether the run's agents may suggest. */
	get on(): boolean {
		return !this.off;
	}

	/** The most they may suggest in a run, and how many of those are left. */
	get most(): number {
		return this.host.most;
	}
	get left(): number {
		return Math.max(0, this.host.most - this.made);
	}

	private theirs(): Open | undefined {
		return [...this.open].find((o) => o.by && !o.joining);
	}

	private askOf(o: Open): AgentAsk {
		const left = this.host.minutesLeft();
		return {
			...(o.by ? { by: o.by } : {}),
			member: o.member,
			why: o.asked.why,
			known: this.host.known(o.member.id),
			...(o.seq ? { seq: o.seq } : {}),
			...(left === undefined ? {} : { minutesLeft: left }),
		};
	}

	/**
	 * Take a suggestion to the user: `by` an agent of the run, or the user through the file. Throws why it
	 * does not go to them; otherwise its answer comes as a post, and to the reads that wait for it.
	 */
	suggest(by: MemberId | "user", s: Suggestion): Outcome {
		const { host } = this;
		const closed = this.over ?? host.closed();
		if (closed) throw new Error(`no agent can join any more: ${closed}`);
		if (this.off) throw new Error("the user takes no suggestions of new agents in this run");
		if (!host.ask)
			throw new Error("the answer is no: only the user can add an agent, and there is no screen to ask them on");
		const asked = checkSuggestion(s);
		const other = this.theirs();
		if (other)
			throw new Error(
				`the user has one to decide already, ${other.member.id}, from ${other.by === by ? "you" : named(other.by!)}. One at a time: the board will say what became of it`,
			);
		if (this.also?.waiting)
			throw new Error(
				"the user has another question to decide first, of an agent that was introduced. One at a time: suggest this again once they have",
			);
		const member = this.member(asked);
		const before = this.refused.get(work(member));
		if (before)
			throw new Error(
				`the user refused this one already${before.seq ? ` (#${before.seq})` : ""}${before.reason ? `: ${before.reason}` : ""}. Go on with the team as it is`,
			);
		if (this.made >= host.most)
			throw new Error(
				`the agents of this run have made the ${host.most} suggestion${host.most === 1 ? "" : "s"} they may. Go on with the team as it is`,
			);
		this.made++;
		const o = this.take(asked, member, by);
		o.seq = host.post(
			`${named(by).replace(/^the /, "The ")} suggests a new agent for this run, ${member.id} (${member.role}): ${quoted(asked.why)}. The user decides.`,
			[],
		).seq;
		void this.show(o).catch((err: Error) => host.notice(`${member.id} was suggested, and then: ${err.message}`));
		return o;
	}

	/**
	 * The user's own request (/swarm add-agent): the same question and the same start, with no limit on
	 * how many. Settles once the agent has joined, or the user said no. Throws why it cannot be.
	 */
	async add(s: Suggestion): Promise<void> {
		const closed = this.over ?? this.host.closed();
		if (closed) throw new Error(`no agent can join any more: ${closed}`);
		if (!this.host.ask) throw new Error("there is no screen to ask you on");
		await this.show(this.take(s, this.member(s)));
	}

	/** The member it would be, if no one asks for the same agent already. */
	private member(s: Suggestion): PlanMember {
		const m = this.host.member(s);
		if ([...this.open].some((o) => o.member.id === m.id)) throw new Error(`${m.id} is asked for already`);
		return m;
	}

	private take(asked: Suggestion, member: PlanMember, by?: MemberId | "user"): Open {
		const o: Open = {
			...(by ? { by } : {}),
			asked,
			member,
			stop: new AbortController(),
			shown: false,
			answered: new Condition(),
		};
		this.open.add(o);
		return o;
	}

	/** Put the question that waits on the user's screen again. False when none waits. */
	async review(): Promise<boolean> {
		const o = this.theirs();
		const waits = this.question !== undefined;
		if (o) await this.show(o);
		else if (waits) await this.also?.review();
		return waits;
	}

	/**
	 * Whether the run's agents may suggest from now on: "no" answers the one that waits too, and "yes"
	 * lets them make as many again.
	 */
	set(on: boolean): void {
		this.off = !on || this.host.most === 0;
		const o = this.theirs();
		if (on) this.made = 0;
		else {
			if (o) this.refuse(o, "they take no more suggestions in this run");
			this.also?.refuse("they take no more suggestions in this run");
		}
		this.host.changed();
	}

	/**
	 * No agent joins any more, because the run is ending. Settles once an agent that was starting has
	 * joined after all or is gone again, so that whoever ends the run finds every member there is.
	 */
	async end(why: string): Promise<void> {
		this.over ??= why;
		this.also?.end(why);
		const all = [...this.open];
		for (const o of all) {
			o.stop.abort(new Error(why));
			if (!o.joining) this.answer(o, "no", `${o.member.id}${at(o)} is not added: ${why}.`);
		}
		await Promise.allSettled(all.map((o) => o.joining));
	}

	private async show(o: Open): Promise<void> {
		if (o.shown || o.joining || !this.open.has(o)) return;
		o.shown = true;
		let d: Decision | undefined;
		try {
			d = await this.host.ask!(this.askOf(o), o.stop.signal);
		} catch (err) {
			d = { add: false, reason: `the question could not be put to them, ${(err as Error).message}` };
		}
		o.shown = false;
		// The run may have ended, or suggestions been turned off, with the question on the screen.
		if (!this.open.has(o)) return;
		if (d?.add) await this.accept(o, d.brief);
		// The user's own request is not kept for later: without a yes it is gone.
		else if (!o.by) this.open.delete(o);
		else if (d) {
			this.refuse(o, d.reason || (d.noMore ? "they take no more suggestions in this run" : undefined));
			if (d.noMore) this.set(false);
		}
		this.host.changed();
	}

	private async accept(o: Open, brief: string | undefined): Promise<void> {
		const { id, role } = o.member;
		// One at a time, so that each agent starts knowing the one before it.
		const others = [...this.open].map((x) => x.joining);
		o.joining = Promise.allSettled(others).then(() =>
			this.host.join(brief ? this.host.member({ ...o.asked, brief }) : o.member, o.stop.signal),
		);
		this.host.changed();
		let has: BoardEntry;
		try {
			has = await o.joining;
		} catch (err) {
			const why = `could not join the run: ${(err as Error).message}`;
			this.answer(o, "no", `The user said yes to ${id}${at(o)}, but it ${why}`);
			this.host.notice(`${id} ${why}`);
			return;
		}
		const whose =
			o.by && o.by !== "user" ? `the user said yes to ${named(o.by)}'s suggestion${at(o)}` : "the user added it";
		const edited = brief && brief.trim() !== o.member.brief ? ", which the user edited" : "";
		this.answer(o, "yes", `${id} (${role}) has joined the run: ${whose}. Its brief is #${has.seq}${edited}.`);
		this.host.notice(`${id} (${role}) has joined the run.`);
	}

	private refuse(o: Open, reason: string | undefined): void {
		const why = reason && quoted(reason.trim());
		this.refused.set(work(o.member), { ...(o.seq ? { seq: o.seq } : {}), ...(why ? { reason: why } : {}) });
		const text = `The user said no to a new agent, ${o.member.id}${at(o)}${why ? `: ${why}` : ""}`;
		this.answer(o, "no", `${text}. Go on with the team as it is.`);
	}

	/**
	 * What became of it, for the reads that wait and for the board. The post wakes only the agent that
	 * suggested, and no one once the run is ending.
	 */
	private answer(o: Open, answer: "yes" | "no", text: string): void {
		this.open.delete(o);
		if (o.by || answer === "yes") this.host.post(text, !this.over && o.by && o.by !== "user" ? [o.by] : [], o.seq);
		o.answer = `Answer: ${answer}\n\n${text}\n`;
		o.answered.signalAll(o.answer);
	}

	/** The run's file `suggest`. */
	node(): Node {
		const { last } = this;
		const taken = (who: string, open: Opened): Outcome => {
			let of: Outcome;
			try {
				of = this.suggest(who, parseSuggestion(open.text.toString("utf8")));
			} catch (err) {
				of = { answer: `Refused: ${(err as Error).message}\n`, answered: new Condition() };
			}
			open.text = EMPTY;
			last.set(who, of);
			return of;
		};
		return {
			name: "suggest",
			qid: { type: QTFILE, vers: 0, path: qidPath("/suggest") },
			mode: 0o666,
			open(fid) {
				fid.aux = { text: EMPTY, end: 0, start: 0 } satisfies Opened;
			},
			write(fid, offset, data) {
				author(fid);
				const open = fid.aux as Opened;
				if (open.text.length + data.length > TEXT_MAX) throw new Error(`invalid suggestion: over ${TEXT_MAX} bytes`);
				open.text = Buffer.concat([open.text, data]);
				open.end = offset + data.length;
				delete open.of;
				delete open.said;
				return data.length;
			},
			async read(fid, offset, count, signal) {
				const open = fid.aux as Opened;
				if (open.text.length) {
					open.of = taken(author(fid), open);
					open.start = offset === open.end ? offset : 0;
				}
				const of = open.of ?? last.get(fid.uname);
				open.said ??= of ? Buffer.from(of.answer ?? (await of.answered.wait(signal))) : EMPTY;
				const from = Math.max(0, offset - open.start);
				return open.said.subarray(from, from + count);
			},
			clunk(fid, dropped) {
				const open = fid.aux as Opened;
				if (dropped || !open.text.toString("utf8").trim()) return;
				const { answer } = taken(author(fid), open);
				if (answer?.startsWith("Refused: ")) throw new Error(answer.trim());
			},
		};
	}
}

/** The post that says it was suggested, after its name. */
const at = (o: Open) => (o.seq ? ` (#${o.seq})` : "");

/** Only an agent of the run, or the user, suggests. */
function author(fid: Fid): string {
	if (fid.uname === NONE) throw new Error("permission denied: authenticate first, to suggest an agent");
	return fid.uname;
}
