// The local board. The controller is its only writer: it appends to board.jsonl and keeps
// plan.json, members.json and results.json beside it. Members reach it through the run's files (files.ts).
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { type BoardEntry, type MemberId, type PostKind, type PostSignature, USER } from "../types.ts";
import { parseMentions } from "./mentions.ts";

export interface BoardDraft {
	to?: MemberId[];
	kind?: PostKind;
	text: string;
	ref?: number;
	/** An agent that this post introduces to those it is for, and that agent's signed card (introduction.ts). */
	introduces?: MemberId;
	card?: string;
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
	 * Whom a post is for: explicit recipients plus @names in the text, minus the author. The @names are
	 * the members', the user's, and those of the agents outside the run. In two kinds of post, one outside
	 * is not taken from the text: a brief, which is for those its author named, and the notices of the
	 * system and the monitor. Nor is the agent that a post introduces: the post is about it, not to it.
	 */
	recipients(entry: Pick<BoardEntry, "from" | "to" | "text" | "kind" | "introduces">): MemberId[] {
		const own = [...this.roster, USER];
		const stays = entry.kind === "brief" || this.isNotice(entry.from);
		const names = stays ? own : [...own, ...(this.outside?.names() ?? [])];
		const named = parseMentions(entry.text, names).filter((id) => id !== entry.introduces);
		const ids = [...entry.to, ...named];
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
	 * The posts of an author that the rules count. A member's briefs are not among them, since the
	 * controller makes most of them, in the coordinator's name; those from outside the run are.
	 */
	private postsOf(author: MemberId): BoardEntry[] {
		const member = this.roster.includes(author);
		return this.entries.filter((e) => e.from === author && !(member && e.kind === "brief"));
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
	 * this board (`to`). Throws when it names someone who is not there, or refuses no request, or is too
	 * long for someone outside the run.
	 */
	addressed(
		author: BoardEntry["from"],
		draft: Omit<BoardDraft, "text"> & { text?: string },
	): { to: MemberId[]; named: MemberId[] } {
		const to = (draft.to ?? []).map((t) => t.replace(/^@/, ""));
		const unknown = to.filter((t) => t !== USER && !this.roster.includes(t) && !this.isOutside(t));
		if (unknown.length) throw new Error(`Unknown member ${unknown.map((u) => `@${u}`).join(", ")}`);
		const away = draft.kind === "brief" ? to.find((t) => !this.roster.includes(t) && this.outside?.away(t)) : undefined;
		if (away)
			throw new Error(
				`Post not sent: @${away} is not up now, and a brief asks for work in this run. Suggest it for the run, or post it a message, which it has in its mailbox when it next joins one.`,
			);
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
		} else if (asked && !this.isNotice(author) && this.isOutside(asked.from) && !to.includes(asked.from))
			to.push(asked.from);
		this.checkOutside(to, draft.text ?? "");
		return { to, named };
	}

	/** Throws when a post is too long for one of those it is to: an agent outside the run gets it as one message. */
	private checkOutside(to: MemberId[], text: string): void {
		const far = text.length > OUTSIDE_MAX ? to.find((t) => this.isOutside(t)) : undefined;
		if (far)
			throw new Error(
				`Post not sent: it is ${text.length} characters, and a post to an agent outside this run, such as @${far}, has at most ${OUTSIDE_MAX}. Shorten it and post again.`,
			);
	}

	postSync(author: BoardEntry["from"], draft: BoardDraft): BoardEntry {
		const text = draft.signed ? draft.text : cleanText(draft.text).trim();
		if (!text.trim()) throw new Error("post_message needs some text");
		const { to, named } = this.addressed(author, draft);
		if (draft.introduces && author !== "system") checkIntroduction(draft, this.keys?.pubkeyOf(draft.introduces));
		const entry: BoardEntry = {
			seq: this.last + 1,
			ts: this.clock(),
			from: author,
			to,
			kind: draft.kind ?? "message",
			text,
			...(draft.ref ? { ref: draft.ref } : {}),
			...(draft.introduces ? { introduces: draft.introduces } : {}),
		};
		if (!draft.toOnly) entry.to = this.recipients(entry);
		this.checkOutside(entry.to, text);
		const only = draft.toOnly || draft.mentionsOnly;
		this.setWake(entry, draft.wake ?? (only ? this.members(entry.to) : this.wakeesFor(entry)));
		if (this.keys) entry.nostr = this.signature(this.keys, author, entry.kind, text, named, draft);
		return this.record(entry);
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
		};
		this.setWake(entry, this.members(to));
		entry.nostr = { id, pubkey, created_at, tags, sig };
		return this.record(entry);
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
	 * through a connection its author authenticated, so no one else can post it again.
	 */
	private signature(
		keys: BoardKeys,
		author: string,
		kind: PostKind,
		text: string,
		named: MemberId[],
		{ ref, card, signed }: Pick<BoardDraft, "ref" | "card" | "signed">,
	): PostSignature {
		const idOf = (seq: number) => this.entries.find((e) => e.seq === seq)?.nostr?.id;
		const created_at = signed?.created_at ?? Math.floor(this.clock() / 1000);
		const t = postTemplate(
			{ kind, text, to: named, ...(ref ? { ref } : {}), ...(card ? { card } : {}), created_at },
			(id) => keys.pubkeyOf(id),
			idOf,
		);
		if (signed) {
			const pubkey = keys.pubkeyOf(author);
			if (!pubkey) throw new Error(`Post not sent: @${author} has no key in this run.`);
			if (signed.pubkey !== pubkey) throw new Error(`Post not sent: it is signed with a key that is not @${author}'s.`);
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
		const e = signer.sign(t);
		return { id: e.id, pubkey: e.pubkey, created_at: e.created_at, tags: e.tags, sig: e.sig };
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
		const file = join(this.dir, name);
		writeFileSync(`${file}.new`, `${JSON.stringify(data, null, "\t")}\n`);
		renameSync(`${file}.new`, file);
	}
}
