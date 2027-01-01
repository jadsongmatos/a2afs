// The local board. The controller is its only writer: it appends to board.jsonl and keeps
// plan.json, members.json, results.json and the tasks (tasks.ts) beside it. Members reach it through the run's files (files.ts).
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	cleanText,
	eventId,
	type NostrEvent,
	postKindOf,
	postTemplate,
	type Signer,
	SKEW_S,
	verifyEvent,
} from "../identity.ts";
import { checkIntroduction } from "../introduction.ts";
import type { Signed } from "../message.ts";
import type { BoardRules } from "../policy.ts";
import { ALL, type BoardEntry, type MemberId, type PostKind, type PostSignature, USER } from "../types.ts";
import { addressees, parseMentions } from "./mentions.ts";
import { NO_REVIEW, reviewIn, subjectWords } from "./review.ts";
import { agentsIn, DUE_MAX, dueBy, goesBack, ownWords, type Work, withTask, workOf } from "./work.ts";

export interface BoardDraft {
	to?: MemberId[];
	kind?: PostKind;
	text: string;
	ref?: number;
	/** An agent that this post introduces to those it is for, and that agent's signed card (introduction.ts). */
	introduces?: MemberId;
	card?: string;
	/** Of a brief whose ref leads to a task that its author has: it hands the whole of it on, not a part. */
	whole?: boolean;
	/** Of a brief: by when it is needed, in ms. A part gets no more time than is left of its task's. */
	due?: number;
	/** Of a brief: it asks for a review of this. Of a result: what a review found (review.ts). */
	review?: string;
	/** The copy of its author's work that it sends to those it is to, and the space that it shares with them (../ns.ts). */
	copy?: string;
	share?: string;
	/**
	 * The author's signature, for a post its author signed elsewhere (a member, through the files).
	 * The text is then taken as it is, since the signature covers it.
	 */
	signed?: Signed;
	/** Wakes only those it is for: the board's wake rules (threads, channel) add no one. */
	mentionsOnly?: boolean;
	/** It is for those in `to` and no one else: an @name in its text is only a name. */
	toOnly?: boolean;
	/** For the run's own posts: wakes exactly these, whoever its text mentions and whatever the wake rules. */
	wake?: MemberId[];
}

/** The most posts one read returns, when the reader does not say. */
export const PAGE = 50;

/**
 * The keys a board signs and checks posts with (identity.ts): every author's public key, and the
 * signers of the authors who post from this process (the system, the monitor, the coordinator and
 * the user). With keys, every post is signed: by its signer here, or by its author elsewhere.
 */
export interface BoardKeys {
	pubkeyOf(author: string): string | undefined;
	signer(author: string): Signer | undefined;
	/** Why nothing that is signed with a key counts here, once the user has revoked it (../keys/revoked.ts). */
	refused?(pubkey: string): string | undefined;
	/** The key that an agent has now, from one that it has or had (../keys/changes.ts). */
	latest?(pubkey: string): string;
}

/** The most characters a post to an agent outside the run may have: it goes to another board as one message (outside.ts). */
export const OUTSIDE_MAX = 32 * 1024;

/** The agents outside the run that a post may be to (outside.ts), by the names they have on this host. */
export interface OutsideNames {
	names(): string[];
	/** The public key of one, or undefined when there is no agent by that name. */
	keyOf(id: string): string | undefined;
	/** Whether it is an agent of this host that is not up. What is posted to it goes to its mailbox. */
	away(id: string): boolean;
	/** The name of the one with this key, or undefined when none here has it. `about` is a post that handed it work. */
	nameOf(key: string, about?: number): string | undefined;
}

/** A task that an agent has, for the brief that asks another for a part of it or hands it on (work.ts). */
export interface Held {
	/** The number of the post that asked for it, and its text. */
	n: number;
	text: string;
	/** Those who had the work before the agent, by public key, the first first: who asked, and whoever it went through. */
	had: string[];
	/** Who waits for its result, by public key: whoever asked for it, before anyone handed it on. */
	asker?: string;
	/** By when it is needed, in ms. */
	due?: number;
	/** It is a review, of this (review.ts). */
	review?: string;
	/** Why there is nothing of it left to hand on, if so. */
	gone?: string;
}

/** What the tasks (tasks.ts) tell the board of the work its posts are about. */
export interface BoardWork {
	/** The task of `id`'s that a post with this Ref is about. */
	held(id: string, ref: number): Held | undefined;
	/**
	 * Those a post that is about to be made concerns, whether it names them or not: those who wait for
	 * the work it answers, whom it wakes, and those it only tells, as they have nothing to do for it.
	 */
	concerns(e: BoardEntry): { waiting: string[]; told: string[] };
}

export interface BoardPage {
	entries: BoardEntry[];
	last: number;
}

export interface BoardStatus {
	posts: number;
	cursors: Record<MemberId, number>;
	unread: Record<MemberId, number[]>;
}

/** The board's storage seam: a hosted board can replace the local one later. */
export interface BoardBackend {
	post(author: BoardEntry["from"], message: BoardDraft): Promise<BoardEntry>;
	read(since: number, reader?: MemberId): Promise<BoardPage>;
	status(): Promise<BoardStatus>;
	subscribe(wake: (entry: BoardEntry) => void): () => void;
}

export class LocalBoard implements BoardBackend {
	readonly entries: BoardEntry[] = [];
	readonly cursors = new Map<MemberId, number>();
	private listeners = new Set<(e: BoardEntry) => void>();
	readonly file: string;
	/** The keys posts are signed and checked with; without them (as in some tests), posts are not signed. */
	keys: BoardKeys | undefined;
	/** The agents outside the run that posts may be to; without them, a post is only to the run's own. */
	outside: OutsideNames | undefined;
	/** The run's tasks; without them, a brief is part of no other, and an answer goes only to those it names. */
	work: BoardWork | undefined;

	constructor(
		readonly dir: string,
		readonly roster: MemberId[],
		private clock: () => number = Date.now,
		readonly rules: BoardRules = { wake: ["mention"] },
	) {
		mkdirSync(dir, { recursive: true });
		this.file = join(dir, "board.jsonl");
		if (existsSync(this.file)) {
			for (const line of readFileSync(this.file, "utf8").split("\n")) {
				if (line.trim()) this.entries.push(JSON.parse(line) as BoardEntry);
			}
		}
		for (const id of roster) this.cursors.set(id, 0);
	}

	get last(): number {
		return this.entries.at(-1)?.seq ?? 0;
	}

	/**
	 * Put a member that joins a run on the way on the roster, before the monitor: from the next post on,
	 * posts can be to it. It reads the board from after post `after`.
	 */
	join(id: MemberId, after = 0): void {
		if (this.roster.includes(id)) return;
		const monitor = this.roster.indexOf("monitor");
		this.roster.splice(monitor < 0 ? this.roster.length : monitor, 0, id);
		this.cursors.set(id, after);
	}

	/** Whether `author` is one of the two whose posts are the run's own notices. */
	private isNotice(author: BoardEntry["from"]): boolean {
		return author === "system" || author === "monitor";
	}

	/** Whether `id` is an agent outside the run that a post may be to. */
	private isOutside(id: string): boolean {
		return !this.roster.includes(id) && this.outside?.keyOf(id) !== undefined;
	}

	/**
	 * Whom a post is for: explicit recipients plus the members and the user that an @ in the text names,
	 * minus the author. An agent outside the run is taken from the text only when that begins with its
	 * @name and its author named no one (`named`): agents speak of one all the time, also to begin with, as in
	 * "@tester answered: …", and each such post would wake it in its own run. In two kinds of post it is not
	 * taken from the text at all: a brief, which is for those its author named, and the notices of the system
	 * and the monitor. Nor is the agent that a post introduces: the post is about it, not to it.
	 */
	recipients(
		entry: Pick<BoardEntry, "from" | "to" | "text" | "kind" | "introduces">,
		named: readonly MemberId[],
	): MemberId[] {
		const own = [...this.roster, USER];
		const stays = named.length > 0 || entry.kind === "brief" || this.isNotice(entry.from);
		const names = new Set(stays ? [] : [...own, ...(this.outside?.names() ?? [])]);
		const first = addressees(entry.text, (id) => names.has(id));
		const inText = [...first, ...parseMentions(entry.text, own)].filter((id) => id !== entry.introduces);
		const ids = [...entry.to, ...inText];
		return [...new Set(ids)].filter((id) => id !== entry.from && (own.includes(id) || this.isOutside(id)));
	}

	/** Members a post wakes: its recipients, plus its thread or every member under the wake rules. */
	wakeesFor(entry: Pick<BoardEntry, "from" | "to" | "ref">): MemberId[] {
		const ids = new Set(entry.to);
		if (this.rules.wake.includes("channel")) for (const id of this.roster) ids.add(id);
		if (this.rules.wake.includes("thread") && entry.ref) {
			const root = this.threadRoot(entry.ref);
			for (const e of this.entries) if (this.threadRoot(e.seq) === root) ids.add(e.from);
		}
		ids.delete(entry.from);
		return [...ids].filter((id) => this.roster.includes(id) && (id !== "monitor" || entry.to.includes(id)));
	}

	/** The first post of the thread `seq` belongs to, following `ref` links up (a reply to a reply included). */
	threadRoot(seq: number): number {
		const seen = new Set<number>();
		let cur = seq;
		for (;;) {
			const ref = this.entries.find((e) => e.seq === cur)?.ref;
			if (!ref || seen.has(ref)) return cur;
			seen.add(cur);
			cur = ref;
		}
	}

	/**
	 * The board rules for a member's own post, as an error the member can act on. The controller's
	 * posts (briefs, alerts) are not checked.
	 */
	checkRules(author: MemberId, text: string): void {
		this.checkLimits(author, text);
		const gap = this.gapLeft(author);
		if (gap > 0)
			throw new Error(
				`Post not sent: wait ${Math.ceil(gap / 1000)}s; the board allows one post every ${this.rules.minPostGapS}s per member.`,
			);
	}

	/**
	 * The posts of an author that the rules count. The briefs of the run's own coordinator are not among
	 * them, since the controller makes most of them, in its name; those of every other author are.
	 */
	private postsOf(author: MemberId): BoardEntry[] {
		const own = author === "coordinator" && this.roster.includes(author);
		return this.entries.filter((e) => e.from === author && !(own && e.kind === "brief"));
	}

	/** The rules that waiting does not change: how long a post may be, and how many a member has. */
	checkLimits(author: MemberId, text: string): void {
		const { maxLen, maxPosts } = this.rules;
		const len = text.trim().length;
		if (maxLen && len > maxLen)
			throw new Error(
				`Post not sent: it is ${len} characters and the board allows ${maxLen}. Shorten it and post again.`,
			);
		if (maxPosts && this.postsOf(author).length >= maxPosts)
			throw new Error(
				`Post not sent: you have used all ${maxPosts} of your posts in this run. Keep working without posting.`,
			);
	}

	/**
	 * Milliseconds until `author` may post again under board.minPostGapS, counted from its last post
	 * that the rules count (postsOf); 0 when it may post now.
	 */
	gapLeft(author: MemberId): number {
		const { minPostGapS } = this.rules;
		if (!minPostGapS) return 0;
		const last = this.postsOf(author).at(-1);
		return last ? Math.max(0, minPostGapS * 1000 - (this.clock() - last.ts)) : 0;
	}

	/** How many more posts `author` may make in this run under board.maxPosts (Infinity without it). */
	postsLeft(author: MemberId): number {
		const { maxPosts } = this.rules;
		if (!maxPosts) return Number.POSITIVE_INFINITY;
		return Math.max(0, maxPosts - this.postsOf(author).length);
	}

	/**
	 * Whom a draft is to: those its author named, whom its signature covers (`named`), and with them
	 * the author of a request it refuses, and one outside the run whose post it answers, who cannot read
	 * this board (`to`); a brief answers no one, and is for those it asks. And of a brief, what it says
	 * of its work, and the task that it is about. Throws when it names someone who is not there, or
	 * refuses no request, or is too long for someone outside the run, or asks for work that cannot be
	 * asked for so.
	 */
	addressed(
		author: BoardEntry["from"],
		draft: Omit<BoardDraft, "text"> & { text?: string },
	): { to: MemberId[]; named: MemberId[]; work: Work; task?: Held } {
		const to = (draft.to ?? []).map((t) => t.replace(/^@/, ""));
		if (to.includes(ALL))
			throw new Error(
				author === USER
					? "Post not sent: @all is for a post that this run signs for you. In one that you sign yourself, name each agent."
					: "Post not sent: only the user writes to @all. Name the agents you need in to, and post again.",
			);
		const unknown = to.filter((t) => t !== USER && !this.roster.includes(t) && !this.isOutside(t));
		if (unknown.length) throw new Error(`Unknown member ${unknown.map((u) => `@${u}`).join(", ")}`);
		const away = draft.kind === "brief" ? to.find((t) => !this.roster.includes(t) && this.outside?.away(t)) : undefined;
		if (away) {
			const join = author === USER ? "Add it with /swarm add-agent" : "Suggest it for the run";
			throw new Error(
				`Post not sent: @${away} is not up now, and a brief asks for work in this run. ${join}, or post it a message, which it has in its mailbox when it next joins one.`,
			);
		}
		const { introduces } = draft;
		if (introduces) {
			if (introduces === author) throw new Error("Post not sent: a post introduces someone else, not its author.");
			// The run itself says so of one that the user has just accepted (controller/introductions.ts), not up yet.
			if (author !== "system" && !this.roster.includes(introduces) && !this.isOutside(introduces))
				throw new Error(`Unknown member @${introduces}`);
		}
		const named = [...new Set(to)];
		const asked = draft.ref ? this.entries.find((e) => e.seq === draft.ref) : undefined;
		if (draft.kind === "reject") {
			// A refusal names the request it refuses, and goes to whoever made it, whatever their role.
			if (!asked)
				throw new Error(
					"Post not sent: a reject refuses one request. Set ref to the number of the post you refuse, and post again.",
				);
			if (asked.from === author)
				throw new Error(`Post not sent: #${asked.seq} is your own post; you cannot refuse it.`);
			if (asked.from === "system" || asked.kind === "system" || asked.kind === "alert")
				throw new Error(
					`Post not sent: #${asked.seq} is a ${asked.kind} post, not a request. Refuse a brief or a teammate's request.`,
				);
			if (!to.includes(asked.from)) to.push(asked.from);
		} else if (asked && draft.kind !== "brief" && !this.isNotice(author) && this.isOutside(asked.from)) {
			if (!to.includes(asked.from)) to.push(asked.from);
		}
		this.checkOutside(to, draft.text ?? "");
		return { to, named, ...this.workOf(author, draft, named) };
	}

	/**
	 * A post that the user writes, with their `@all`, in its To or its text, as whom it stands for: everyone on
	 * the roster but the monitor, which reads no posts. It is the user's alone, since it wakes them all, and
	 * each wake is a model's turn.
	 */
	withAll<T extends BoardDraft>(draft: T): T {
		const to = (draft.to ?? []).map((t) => t.replace(/^@/, ""));
		if (draft.signed || !(to.includes(ALL) || (!draft.toOnly && parseMentions(draft.text, [ALL]).length))) return draft;
		const all = this.roster.filter((id) => id !== "monitor");
		return { ...draft, to: [...new Set([...to.filter((id) => id !== ALL), ...all])] };
	}

	/**
	 * What a draft says of work: what it opens of its author's and, of the work it asks for, who had it
	 * before, whether it is all of a task, and by when.
	 */
	private workOf(
		author: BoardEntry["from"],
		draft: Pick<BoardDraft, "kind" | "ref" | "whole" | "due" | "review" | "copy" | "share">,
		named: MemberId[],
	): { work: Work; task?: Held } {
		const { whole, copy, share } = draft;
		const opens = { ...(copy ? { copy } : {}), ...(share ? { share } : {}) };
		const own = draft.review === undefined ? undefined : reviewIn(draft.kind, draft.review);
		if (draft.kind !== "brief") {
			if (!whole && draft.due === undefined) return { work: { ...(own ? { review: own } : {}), ...opens } };
			throw new Error(
				"Post not sent: only a post that asks for work has whole or due. Set kind to brief, or leave them out.",
			);
		}
		const task = draft.ref ? this.work?.held(author, draft.ref) : undefined;
		const asked = named.filter((id) => id !== USER);
		if (whole && !task)
			throw new Error(
				"Post not sent: whole hands on a task that you have. Set ref to the number of the post that asked you for it, or leave whole out.",
			);
		if (whole && task?.gone)
			throw new Error(`Post not sent: there is nothing of #${task.n} left to hand on: ${task.gone}.`);
		if (whole && asked.length !== 1)
			throw new Error("Post not sent: hand a task on to one agent. Name it, and no other, in to.");
		// A review is a task of its own. Handed on, it stays the review that was asked for.
		if (whole && own && own !== task?.review)
			throw new Error(
				`Post not sent: whole hands on #${task?.n} as it was asked for, which is ${task?.review ? `a review of ${subjectWords(task.review)}` : "not a review"}. Leave review out, or, to ask for another review, leave whole out.`,
			);
		const review = whole ? task?.review : own;
		if (task && !asked.length)
			throw new Error(
				own
					? `Post not sent: it has review, so it asks for a review. Name in to who is to give it. ${NO_REVIEW}`
					: `Post not sent: name the agent that you ask for a part of #${task.n} in to.`,
			);
		const due = dueBy(draft.due, task?.due);
		if (due !== undefined && !(due <= DUE_MAX))
			throw new Error("Post not sent: due is too far off. Leave it out for no limit.");
		if (due !== undefined && due <= this.clock())
			throw new Error(
				due === task?.due
					? `Post not sent: #${task.n} was needed by ${new Date(due).toISOString()}, and that time is over.`
					: `Post not sent: due is ${new Date(due).toISOString()}, and that time is over. Give one that is still to come.`,
			);
		// Nobody gets the same work twice, whatever key it has by now. To check work is not to do it: a
		// review begins a chain of its own.
		const had = own && !whole ? [] : (task?.had.map((key) => this.latest(key)) ?? []);
		const again = asked.find((id) => had.includes(this.keyOf(id) ?? ""));
		if (task && again) {
			const who = had.map((key) => this.nameOf(key)).map((id) => (id ? `@${id}` : "an agent elsewhere"));
			const ask = ["kind", ...(whole ? ["whole"] : []), ...(draft.due === undefined ? [] : ["due"])].join(" and ");
			throw new Error(
				`Post not sent: @${again} had this work before you, and nobody gets the same work twice: #${task.n} went from ${who.join(" to ")} to you. A brief asks for work: to tell or ask @${again} something, leave ${ask} out. To pass the work on, ask an agent that did not have it, or refuse #${task.n} and say why, which gives it back to ${who.at(-1)}.`,
			);
		}
		const work: Work = {
			...(had.length ? { had } : {}),
			...(whole ? { whole, ...(task?.asker ? { asker: task.asker } : {}) } : {}),
			...(due === undefined ? {} : { due }),
			...(review ? { review } : {}),
			...opens,
		};
		return { work, ...(task ? { task } : {}) };
	}

	/** Whether a brief of `author`'s asks only agents that had its work before (work.ts). */
	goesBack(author: BoardEntry["from"], draft: BoardDraft): boolean {
		const task = draft.kind === "brief" && draft.ref ? this.work?.held(author, draft.ref) : undefined;
		const asked = agentsIn(draft.to).map((id) => this.keyOf(id));
		return task !== undefined && goesBack(draft, asked, task.had);
	}

	/** The public key of an author here, or of an agent outside the run. */
	private keyOf(id: string): string | undefined {
		return this.keys?.pubkeyOf(id) ?? this.outside?.keyOf(id);
	}

	private latest(key: string): string {
		return this.keys?.latest?.(key) ?? key;
	}

	/** Who has a public key, or had it: an author here, or an agent outside the run; undefined when it is no one known here. */
	nameOf(key: string): string | undefined {
		const now = this.latest(key);
		return [...this.roster, USER].find((id) => this.keys?.pubkeyOf(id) === now) ?? this.outside?.nameOf(now);
	}

	/** Throws when a post is too long for one of those it is to: an agent outside the run gets it as one message. */
	private checkOutside(to: MemberId[], text: string): void {
		const far = text.length > OUTSIDE_MAX ? to.find((t) => this.isOutside(t)) : undefined;
		if (far)
			throw new Error(
				`Post not sent: it is ${text.length} characters, and a post to an agent outside this run, such as @${far}, has at most ${OUTSIDE_MAX}. Shorten it and post again.`,
			);
	}

	/** What its author wrote in a draft: not the text of the task that it hands on, which is another's. */
	wordsOf(author: BoardEntry["from"], draft: BoardDraft): string {
		const task = draft.whole && draft.ref ? this.work?.held(author, draft.ref) : undefined;
		return task ? ownWords(draft.text, task.text) : draft.text;
	}

	postSync(author: BoardEntry["from"], draft: BoardDraft): BoardEntry {
		const given = draft.signed ? draft.text : cleanText(draft.text).trim();
		if (!given.trim()) throw new Error("post_message needs some text");
		const { to, named, work, task } = this.addressed(author, draft);
		if (draft.introduces && author !== "system")
			checkIntroduction(draft, this.keys?.pubkeyOf(draft.introduces), this.keys?.refused);
		// Whoever gets a task handed on gets its text: a member's own process has put it there, and signed it.
		const text = work.whole && task && !draft.signed ? withTask(given, task.text) : given;
		const entry: BoardEntry = {
			seq: this.last + 1,
			ts: this.clock(),
			from: author,
			to,
			kind: draft.kind ?? "message",
			text,
			...(draft.ref ? { ref: draft.ref } : {}),
			...(draft.introduces ? { introduces: draft.introduces } : {}),
			...(work.whole ? { whole: true } : {}),
			...(work.due === undefined ? {} : { due: work.due }),
			...(work.review ? { review: work.review } : {}),
			...(work.copy ? { copy: work.copy } : {}),
			...(work.share ? { share: work.share } : {}),
		};
		if (!draft.toOnly) entry.to = this.recipients({ ...entry, text: this.wordsOf(author, { ...draft, text }) }, named);
		if (entry.kind === "brief" && !entry.to.length)
			throw new Error("Post not sent: a brief asks an agent for work. Name the agent in to, and post again.");
		const only = draft.toOnly || draft.mentionsOnly;
		const wake = draft.wake ?? (only ? this.members(entry.to) : this.wakeesFor(entry));
		this.concern(entry, wake, this.work?.concerns(entry));
		this.setTold(entry, named, !named.some((id) => id !== USER));
		this.checkOutside(entry.to, text);
		if (this.keys) entry.nostr = this.signature(this.keys, author, entry, named, work, draft);
		return this.record(entry);
	}

	/**
	 * Say whom a post is to and whom it wakes: `wake`, and with them those that its work concerns, of
	 * whom it wakes those who wait for it.
	 */
	private concern(entry: BoardEntry, wake: MemberId[], work = { waiting: [] as string[], told: [] as string[] }): void {
		const others = (ids: string[]) => ids.filter((id) => id !== entry.from);
		entry.to = [...new Set([...entry.to, ...others(work.waiting), ...others(work.told)])];
		this.setWake(entry, [...new Set([...wake, ...others(this.members(work.waiting))])]);
	}

	/**
	 * Record a post that an agent outside the run signed: its event `e`, which outside.ts has checked,
	 * under the name `from` that its key has on this host. It is `to` those its author's board says, and
	 * wakes them alone, whatever this board's wake rules: an @name in its text is a name there, not here.
	 * `introduces` is the name here of the agent that it introduces.
	 */
	take(from: string, e: NostrEvent, to: MemberId[], introduces?: MemberId): BoardEntry {
		const answered = e.tags.find((t) => t[0] === "e")?.[1];
		const ref = answered && this.entries.find((x) => x.nostr?.id === answered)?.seq;
		const { id, pubkey, created_at, tags, sig } = e;
		const entry: BoardEntry = {
			seq: this.last + 1,
			ts: this.clock(),
			from,
			to,
			kind: postKindOf(e.kind)!,
			text: e.content,
			...(ref ? { ref } : {}),
			...(introduces ? { introduces } : {}),
			nostr: { id, pubkey, created_at, tags, sig },
		};
		if (entry.kind === "brief") {
			const { whole, due } = workOf(tags);
			if (whole) entry.whole = true;
			if (due !== undefined) entry.due = due;
		}
		// Its author's board sent it to those that its work concerns too. They are only told of it, as one
		// here would be, unless its author named them.
		const work = this.work?.concerns(entry);
		const named = new Set(tags.flatMap(([name, key]) => (name === "p" ? key : [])));
		const wakes = this.members(to).filter((id) => !work?.told.includes(id) || named.has(this.keyOf(id)));
		this.concern(entry, wakes, work);
		const asked = [USER, ...entry.to].filter((id) => named.has(this.keyOf(id)));
		this.setTold(entry, asked, ![...named].some((key) => key !== this.keyOf(USER)));
		return this.record(entry);
	}

	/**
	 * Say in a brief whom of To it does not ask: all but those its author `named` or, when that was no agent,
	 * the first one (`first`). Its text says to whom the work goes next, and those took it for a brief of theirs.
	 */
	private setTold(entry: BoardEntry, named: readonly MemberId[], first: boolean): void {
		if (entry.kind !== "brief") return;
		const asked = [...named, ...(first ? entry.to.filter((id) => id !== USER).slice(0, 1) : [])];
		const told = entry.to.filter((id) => !asked.includes(id));
		if (told.length) entry.told = told;
	}

	private members(ids: readonly MemberId[]): MemberId[] {
		return ids.filter((id) => this.roster.includes(id));
	}

	/**
	 * Say in a post whom it wakes, where that is not To itself: the wake rules add members, and no post
	 * wakes the user. One outside the run is left out of this: its own board wakes it.
	 */
	private setWake(entry: BoardEntry, wake: MemberId[]): void {
		const to = entry.to.filter((id) => id === USER || this.roster.includes(id));
		if (wake.length !== to.length || wake.some((id) => !to.includes(id))) entry.wake = wake;
	}

	private record(entry: BoardEntry): BoardEntry {
		appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
		this.entries.push(entry);
		// Posting does not advance the author's read cursor: a mention that arrived after its last
		// read must stay unread until it is read or delivered.
		for (const l of this.listeners) l(entry);
		return entry;
	}

	/**
	 * A post's Nostr event: the author's own signature checked, or made here by the author's signer.
	 * Throws, with what to do, when the post is not the author's to make. Two posts alike, by one
	 * author in one second, are one event: posted twice, they share it. A signed post comes only
	 * through a connection its author authenticated, so no one else can post it again. No post is taken
	 * with a key that the user has revoked, but for the run's own notices, which say to the end what
	 * becomes of it.
	 */
	private signature(
		keys: BoardKeys,
		author: string,
		{ kind, text, ref }: BoardEntry,
		named: MemberId[],
		work: Work,
		{ card, signed }: Pick<BoardDraft, "card" | "signed">,
	): PostSignature {
		const idOf = (seq: number) => this.entries.find((e) => e.seq === seq)?.nostr?.id;
		const created_at = signed?.created_at ?? Math.floor(this.clock() / 1000);
		const t = postTemplate(
			{ kind, text, to: named, ...(ref ? { ref } : {}), ...(card ? { card } : {}), created_at, ...work },
			(id) => keys.pubkeyOf(id),
			idOf,
		);
		if (signed) {
			const pubkey = keys.pubkeyOf(author);
			if (!pubkey) throw new Error(`Post not sent: @${author} has no key in this run.`);
			if (signed.pubkey !== pubkey) throw new Error(`Post not sent: it is signed with a key that is not @${author}'s.`);
			this.believe(pubkey);
			const e = { ...t, pubkey, sig: signed.sig };
			const id = eventId(e);
			const bad = verifyEvent({ ...e, id });
			if (bad) throw new Error(`Post not sent: its signature does not check, since ${bad}.`);
			if (Math.abs(created_at - Date.now() / 1000) > SKEW_S)
				throw new Error("Post not sent: it was signed more than 10 minutes from now. Sign it again.");
			return { id, pubkey, created_at, tags: t.tags, sig: signed.sig };
		}
		const signer = keys.signer(author);
		if (!signer) throw new Error(`Post not sent: @${author} signs its own posts, and this one has no signature.`);
		if (!this.isNotice(author)) this.believe(signer.pubkey);
		const e = signer.sign(t);
		return { id: e.id, pubkey: e.pubkey, created_at: e.created_at, tags: e.tags, sig: e.sig };
	}

	/** Throws, with the reason, when the user has revoked a key that signs a post. */
	private believe(pubkey: string): void {
		const why = this.keys?.refused?.(pubkey);
		if (why) throw new Error(`Post not sent: ${why}. No board takes a post signed with it any more.`);
	}

	async post(author: BoardEntry["from"], draft: BoardDraft): Promise<BoardEntry> {
		return this.postSync(author, draft);
	}

	readSync(since: number, reader?: MemberId, limit = PAGE): BoardPage {
		const entries = this.entries.filter((e) => e.seq > since).slice(0, limit);
		const last = entries.at(-1)?.seq ?? since;
		if (reader) this.markRead(reader, last);
		return { entries, last };
	}

	async read(since: number, reader?: MemberId): Promise<BoardPage> {
		return this.readSync(since, reader);
	}

	markRead(member: MemberId, seq: number): void {
		this.cursors.set(member, Math.max(this.cursors.get(member) ?? 0, seq));
	}

	/** Posts addressed to `member` after its read cursor. */
	unreadFor(member: MemberId): number[] {
		const cursor = this.cursors.get(member) ?? 0;
		return this.entries.filter((e) => e.seq > cursor && (e.wake ?? e.to).includes(member)).map((e) => e.seq);
	}

	/**
	 * What to tell an agent that posts while posts for it wait unread: which they are. Agents at work ask for
	 * what they were sent already, and answer twice. They are named and not handed over with the answer, which
	 * can be the last thing of a turn: whoever goes to wait then still gets them.
	 */
	unreadText(member: MemberId): string | undefined {
		const unread = this.unreadFor(member);
		if (!unread.length) return undefined;
		const from = unread.slice(0, 5).map((seq) => `#${seq} from @${this.entries[seq - 1]!.from}`);
		const more = unread.length > from.length ? ` and ${unread.length - from.length} more` : "";
		return `For you, and not read yet: ${from.join(", ")}${more}. Call read_board now: they may answer or change what you just posted.`;
	}

	async status(): Promise<BoardStatus> {
		return {
			posts: this.entries.length,
			cursors: Object.fromEntries(this.cursors),
			unread: Object.fromEntries(this.roster.map((id) => [id, this.unreadFor(id)])),
		};
	}

	subscribe(wake: (entry: BoardEntry) => void): () => void {
		this.listeners.add(wake);
		return () => this.listeners.delete(wake);
	}

	/** In one step: whoever reads the file meanwhile finds it whole, as it was or as it is. */
	writeJson(name: "plan.json" | "members.json" | "results.json", data: unknown): void {
		this.write(name, `${JSON.stringify(data, null, "\t")}\n`);
	}

	/** Write a file of the run's folder whole: who reads it has the old one or the new one. */
	write(path: string, data: string | Uint8Array): void {
		const file = join(this.dir, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(`${file}.new`, data);
		renameSync(`${file}.new`, file);
	}
}
