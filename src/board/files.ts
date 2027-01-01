// The swarm as files, served over 9P (../ninep). The controller serves this tree on a Unix socket
// in a folder only the user can enter; members, the user's shell (plan9port's 9p, 9pfuse) and
// other programs use the same files. Text everywhere: cards and status lines are ndb, posts are
// mail-style messages (../message.ts).
//
//	ndb                every agent of the run, its card with the run's address
//	cs                 write a2a!<agent> or !<attr>=<value>, read where agents on this host answer
//	goal               the run's goal
//	board/log          one line per post, "seq from kind to…"; a read at its end waits for the next
//	                   post, and the log ends with the run
//	board/events       each post as its signed Nostr event, one JSON object per line; reads wait
//	                   at its end like the log's. Another board of this user's hands over a post for an
//	                   agent here by writing it there (outside.ts)
//	board/post         write a post and close the file to send it, or read it to send it and have the
//	                   answer: "Seq: n" and the controller's note, or "Refused: <why>"
//	board/<seq>        a post, headers and body, its Nostr event's among them
//	agents/<id>/card   the agent's AgentCard
//	agents/<id>/signed the same card, signed by the agent (../introduction.ts); empty until it has signed one.
//	                   Only the agent's own process writes it, whole, in one write
//	agents/<id>/status what it is doing now, one ndb line
//	agents/<id>/ns     what its teammates have opened to it of their work (../ns.ts)
//	agents/<id>/post   the same, for a post to that agent: the path is the address
//	agents/<id>/ctl    the agent's own requests: "read [after|- [limit]]", "park [reason]" and
//	                   "task [seq]"
//	new                read: a new draft of yours, its number n
//	draft/<n>/text     your post: headers, a blank line and the text, in as many writes as it takes
//	draft/<n>/send     read: posts the draft and answers "Seq: k" and the controller's note, or
//	                   "Refused: <why>"; while board.minPostGapS keeps you from posting, the read
//	                   waits, and the timer that frees your turn posts the draft and answers it
//	inbox              read: the next post for you, one per open; with none, the read waits
//	suggest            write: suggest a new agent for the run, whom only the user can add; a read then
//	                   waits for their answer (../controller/suggestions.ts)
//	contacts/<name>    who a name on the board is: its card and its key
//	tasks/<n>/         what a brief asked for, how it stands and what was delivered (tasks.ts)
//
// The agents outside the run that this host knows are in agents and in contacts too, after the run's
// own, with the same files (outside.ts): those of its other runs, and those of other computers.
//
// The post files, new, draft, send and inbox work as a Hoare monitor (Condition in ../ninep/tree.ts):
// a read that waits is answered with what it waited for, handed over by the post or timer that made it true,
// before that post's own answer; board/log, older, works as a Mesa monitor, where a woken read
// checks again.
//
// To post and to use your ctl, authenticate as your member id (NIP-42 over Tauth: identity.ts),
// and sign each post with your key; an attach that did not authenticate is the user none, who
// only reads. The attach name <id> roots the tree at agents/<id>, the way A2A's tenant picks an agent.
// Next to the run's socket, <folder>/user serves the same files as the user, through a connection
// the run authenticated with the user's key (USER_SOCKET): the user's shell posts there.
import { dirname, join } from "node:path";
import { type AgentCard, isAgentId } from "../a2a.ts";
import { cardFromNdb, cardText, cardToNdb, ndbText } from "../card.ts";
import type { Introduced } from "../contacts.ts";
import { authAnswer, cleanText, eventOf, parseAuthMessage, postTemplate, type Signer } from "../identity.ts";
import { type Computer, cardContent, checkCard, introducedTo, signCard, withCard } from "../introduction.ts";
import { type Draft, draftText, entryText, headersOver, parseDraft, parseEntry, splitMessage } from "../message.ts";
import { attrValue, type Entry, formatNdb, type Pair, parseNdb } from "../ndb.ts";
import { Client } from "../ninep/client.ts";
import { OREAD, OTRUNC, QTFILE } from "../ninep/fcall.ts";
import { NONE } from "../ninep/server.ts";
import {
	askedFile,
	askFile,
	Change,
	Condition,
	dir,
	type Fid,
	logFile,
	type Node,
	qidPath,
	textFile,
} from "../ninep/tree.ts";
import { ALL, type BoardEntry, type MemberId, type MemberView, USER } from "../types.ts";
import { subjectOf } from "./review.ts";
import type { BoardDraft, BoardPage, Held, LocalBoard } from "./store.ts";
import { type Came, type ReviewTasks, type TaskSource, taskFiles, type Unfinished } from "./tasks.ts";
import { agentsIn, dueBy, goesBack, withTask } from "./work.ts";

export type BoardRequest =
	/**
	 * `tested`: the commit the member's checkout was at when its last bash command ended (none: no
	 * command yet, or one that ran on other versions of the team's files), so a sign-off counts only for a
	 * commit that was there while something ran.
	 */
	| {
			op: "post";
			draft: BoardDraft;
			tested?: string;
			/**
			 * Without git: the member's folder (file fingerprints by path, see folderFiles) just before
			 * its last bash command started and just after it ended, so a sign-off counts only for files
			 * that were there, unchanged, the whole time the command ran.
			 */
			ran?: { before: Record<string, string>; after: Record<string, string> };
	  }
	| { op: "read"; since?: number; limit?: number }
	| { op: "park"; reason?: string };

/** A reply; `note` is a line from the controller for the member (where its checkout is, say). */
export type BoardReply = ({ entry: BoardEntry } | { page: BoardPage } | { parked: boolean; unread: BoardEntry[] }) & {
	note?: string;
};

export type BoardHandler = (member: MemberId, req: BoardRequest) => Promise<BoardReply> | BoardReply;

export interface SwarmFilesSource {
	board: LocalBoard;
	handle: BoardHandler;
	goal: string;
	/** The agents served: the run's members as they are now. */
	views(): MemberView[];
	/** A member's card, with its public key. */
	card(id: MemberId): AgentCard | undefined;
	/** Every author's public key, by id; the ndb lists those with no card (the monitor, the user, the system) by key alone. */
	keys?(): [string, string][];
	/** The signed card (../introduction.ts) of an agent whose process does not write its own here, or undefined. */
	signed?(id: MemberId): string | undefined | Promise<string>;
	/** Answers for cs: the host's registry, one per line (registry.ts). */
	resolve?(query: string): string[];
	/**
	 * Throws why a post of `author`'s would be refused, for a post not written to its end yet: who
	 * may post, the board's limits, and, once its headers are there, whom they name.
	 */
	check?(author: string, draft: BoardDraft): void;
	/** What the tasks need besides the board (tasks.ts); without it, the tree has no tasks/. */
	tasks?: TaskSource;
	/** The file that takes suggestions of new agents (../controller/suggestions.ts). */
	suggest?: Node;
	/** A member's status line, when it is not in its view here: another computer has it (remote/import.ts). */
	status?(id: MemberId): Promise<string>;
	/** What an agent of the run sees of its teammates' work (../controller/sharing.ts), as ndb. */
	ns?(id: MemberId): string | undefined;
	/** What the user's files say of a key (../keys/changes.ts aboutKey), for contacts/<name>. */
	aboutKey?(pubkey: string): Pair[];
	/** The agents outside the run (outside.ts), which its tree has after its own. */
	outside?: {
		/** Those that are up. */
		list(): { id: string; card: AgentCard }[];
		status(id: string): Promise<string>;
		/** The folders of the projects that one that is up is in, where a post to it goes first. */
		folders?(id: string): string[];
		/** The signed card of one that is up, checked; empty when it has none. */
		signed(id: string): Promise<string>;
		/** Those that have posted here, up or not, and their keys. */
		readonly guests: ReadonlyMap<string, string>;
		/** The card of an agent of this host that is not up, or undefined when `id` is none. */
		awayCard(id: string): AgentCard | undefined;
		/** The member that `id` is a second name of, for what it writes here from another run (outside.ts twinName). */
		sameAs?(id: string): string | undefined;
	};
	/** Take a post that another board hands over, as the text of a letter (outside.ts); the answer to it. */
	take?(letter: string): string | Promise<string>;
}

/** A member's status: one ndb line. */
export function statusLine(v: MemberView): string {
	return `${[
		`agent=${v.id}`,
		`role=${v.role}`,
		`state=${v.state}`,
		`cursor=${v.readCursor}`,
		`wakes=${v.wakes}`,
		`errors=${v.toolErrors}`,
		`tokens=${v.contextTokens}`,
		`cost=${v.usage.costUsd.toFixed(4)}`,
		...(v.lastPost ? [`lastpost=${v.lastPost}`] : []),
		`activity="${ndbText(v.activity)}"`,
	].join(" ")}\n`;
}

const answer = (headers: [string, string][], note?: string) =>
	`${headers.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${note ?? ""}`;

/** What the entry of an agent outside the run has in contacts/<name>, for whois. */
export const OUTSIDE_MARK = { attr: "outside", val: "yes" };
/** And that of one which is not up and has a mailbox on this host. */
export const MAILBOX_MARK = { attr: "mailbox", val: "yes" };
/** And the member that it is, when this is the name of what that one writes from another run. */
export const SAME_MARK = "same";

/** Who the board's authors with no card are, for contacts/<name>. */
const ABOUT: Record<string, string> = {
	user: "The person who started this run, in their Pi session. Their posts come from /swarm board or from their shell, signed with their key. To answer one, post to @user.",
	system: "swarmfs itself: the run's notices, such as a member that exited or the end of the run.",
	monitor: "The run's monitor: it watches for members that stall, and says so.",
};

const logLine = (e: BoardEntry) => `${[e.seq, e.from, e.kind, ...e.to].join(" ")}\n`;

/** What a refused draft's send answers: the reason in words, since a mount loses error text. */
const refused = (why: string) => `Refused: ${why.replace(/^Post not sent: /, "")}\n`;

/** The most text a draft or a post file takes: enough for any message, and a bound for a file copied there by mistake. */
export const POST_MAX = 1024 * 1024;

/** A draft, from new or from a post file: its author and its text so far, and the answer once it is posted. */
interface Draft9 {
	/** Its number in draft/; 0 for a post file's. */
	n: number;
	owner: string;
	text: Buffer;
	/** The agent whose post file it was written to. */
	to?: MemberId;
	/** While a read of its send posts it, or waits for its turn to. */
	sending?: boolean;
	sent?: string;
}

/** A draft whose send waits for its author's turn, and the condition its read waits on. */
interface Queued {
	draft: Draft9;
	request: Extract<BoardRequest, { op: "post" }>;
	turn: Condition<string>;
}

const EMPTY = new Uint8Array(0);
const slice = (b: Uint8Array, offset: number, count: number) =>
	offset >= b.length ? EMPTY : b.subarray(offset, offset + count);

/** A file node of the post office, which takes the reader from its fid. */
const officeFile = (path: string, mode: number, ops: Partial<Node>): Node => ({
	name: path.split("/").at(-1)!,
	qid: { type: QTFILE, vers: 0, path: qidPath(path) },
	mode,
	...ops,
});

/** Only someone who authenticated has drafts and an inbox. */
function author(fid: Fid): string {
	if (fid.uname === NONE) throw new Error("permission denied: authenticate first, to post and to have an inbox");
	return fid.uname;
}

/** The post request a draft makes. One written to an agent's post file is for that agent first, then for those its To adds. */
function postRequest(text: string, agent?: MemberId): Extract<BoardRequest, { op: "post" }> {
	const d = parseDraft(text);
	const to = agent && !d.to?.includes(agent) ? [agent, ...(d.to ?? [])] : d.to;
	const draft: BoardDraft = { text: d.text, ...(to ? { to } : {}), ...(d.kind ? { kind: d.kind } : {}) };
	if (d.ref) draft.ref = d.ref;
	if (d.introduces) draft.introduces = d.introduces;
	if (d.card) draft.card = d.card;
	if (d.whole) draft.whole = true;
	if (d.due !== undefined) draft.due = d.due;
	if (d.review) draft.review = d.review;
	if (d.copy) draft.copy = d.copy;
	if (d.share) draft.share = d.share;
	if (d.signed) draft.signed = d.signed;
	return { op: "post", draft, ...(d.tested ? { tested: d.tested } : {}), ...(d.ran ? { ran: d.ran } : {}) };
}

/** A post file's open: what was written to it since it last sent, and the answer its reads give. */
interface PostOpen {
	/** Opened for reading alone: it reads what became of the reader's last post there. */
	readonly last: boolean;
	draft?: Draft9;
	/** Why a write of this post was refused: so are the rest of its writes, until the answer is read. */
	why?: string;
	said?: Uint8Array;
	/** Where its last write ended, and where the answer starts: there for a reader that shares the writer's place in the file (`exec 3<>post`), else at 0. */
	end: number;
	start: number;
}

/** Per author and post file: the posts on their way, the last answer, and the reads that wait for it. */
interface Sent {
	busy: number;
	said: string;
	answered: Condition<string>;
}

const NEVER = new AbortController().signal;

/**
 * The post office: the post files, new, draft/<n>/{text,send} and inbox, a Hoare monitor (see the
 * header). Each reader is the user name its connection proved: a member, or the user.
 */
function postOffice(src: SwarmFilesSource) {
	const drafts = new Map<number, Draft9>();
	let next = 1;
	let ended = false;
	/** Per reader, the last post its inbox handed over, and the inbox reads that wait for the next. */
	const handed = new Map<string, number>();
	const inboxes = new Map<string, Condition<BoardEntry | undefined>>();
	/** Per author, the drafts whose send waits for its turn under minPostGapS, and the timer that posts the first. */
	const queues = new Map<string, Queued[]>();
	const timers = new Map<string, NodeJS.Timeout>();

	const inboxOf = (u: string) => {
		let c = inboxes.get(u);
		if (!c) {
			c = new Condition();
			inboxes.set(u, c);
		}
		return c;
	};
	/** Whether post `e` is for reader `u`'s inbox: one addressed to it, and every other author's post for the user, who oversees the run. */
	const isFor = (u: string, e: BoardEntry) => e.from !== u && (u === "user" || e.to.includes(u));

	/** Post the draft now. The inboxes it is for were answered inside the board's post (onPost), before this answer. */
	async function commit(q: Omit<Queued, "turn">): Promise<string> {
		try {
			const reply = await src.handle(q.draft.owner, q.request);
			if (!("entry" in reply)) return refused("the board did not post");
			q.draft.sent = answer([["Seq", String(reply.entry.seq)]], reply.note);
			return q.draft.sent;
		} catch (err) {
			return refused((err as Error).message);
		}
	}

	/** When `who`'s turn comes, the timer is the signaler: it posts the first draft that waits, and hands its read the answer. */
	function arm(who: string): void {
		clearTimeout(timers.get(who));
		timers.set(
			who,
			setTimeout(
				async () => {
					timers.delete(who);
					const q = queues.get(who);
					if (!q?.length || ended) return;
					if (src.board.gapLeft(who) > 0) return arm(who);
					const first = q.shift()!;
					first.turn.signal(await commit(first));
					if (q.length) arm(who);
				},
				Math.max(0, src.board.gapLeft(who)),
			),
		);
	}

	async function send(d: Draft9, signal: AbortSignal): Promise<string> {
		if (d.sent) return d.sent;
		if (d.sending) return refused("this draft is being sent already; the read of send that sends it gets the answer");
		if (ended) return refused("the run has ended");
		let request: Queued["request"];
		try {
			request = postRequest(d.text.toString("utf8"), d.to);
		} catch (err) {
			return refused((err as Error).message);
		}
		d.sending = true;
		try {
			const q = queues.get(d.owner) ?? [];
			if (!q.length && src.board.gapLeft(d.owner) <= 0) return await commit({ draft: d, request });
			// Its author's turn has not come: wait for it, behind the drafts that wait already.
			const item: Queued = { draft: d, request, turn: new Condition() };
			q.push(item);
			queues.set(d.owner, q);
			if (q.length === 1) arm(d.owner);
			try {
				return await item.turn.wait(signal);
			} catch (err) {
				const left = (queues.get(d.owner) ?? []).filter((x) => x !== item);
				queues.set(d.owner, left);
				if (!left.length) clearTimeout(timers.get(d.owner));
				throw err;
			}
		} finally {
			d.sending = false;
		}
	}

	const newNode = officeFile("/new", 0o444, {
		open(fid) {
			const d: Draft9 = { n: next++, owner: author(fid), text: Buffer.alloc(0) };
			drafts.set(d.n, d);
			fid.aux = Buffer.from(`${d.n}\n`);
		},
		read: (fid, offset, count) => slice(fid.aux as Buffer, offset, count),
	});

	/** A draft's text changes only before its send. */
	const unsent = (d: Draft9) => {
		if (d.sent) throw new Error("this draft was posted; read new for another");
		if (d.sending) throw new Error("this draft is being sent");
	};
	const draftDir = (d: Draft9): Node =>
		dir(`/draft/${d.n}`, () => [
			officeFile(`/draft/${d.n}/text`, 0o644, {
				length: () => d.text.length,
				open(_fid, mode) {
					if (mode & OTRUNC) {
						unsent(d);
						d.text = Buffer.alloc(0);
					}
				},
				write(_fid, offset, data) {
					unsent(d);
					const end = offset + data.length;
					if (end > POST_MAX) throw new Error(`invalid post: over ${POST_MAX} bytes`);
					if (end > d.text.length) d.text = Buffer.concat([d.text, Buffer.alloc(end - d.text.length)]);
					d.text.set(data, offset);
					return data.length;
				},
				read: (_fid, offset, count) => slice(d.text, offset, count),
			}),
			officeFile(`/draft/${d.n}/send`, 0o444, {
				async read(fid, offset, count, signal) {
					fid.aux ??= Buffer.from(await send(d, signal));
					return slice(fid.aux as Buffer, offset, count);
				},
			}),
		]);
	const mine = (fid: Fid) => [...drafts.values()].filter((d) => d.owner === fid.uname);
	const draftsNode: Node = {
		...dir("/draft", (fid) => mine(fid).map(draftDir)),
		lookup(name, fid) {
			const d = /^[1-9]\d*$/.test(name) ? drafts.get(Number(name)) : undefined;
			return d && d.owner === fid.uname ? draftDir(d) : undefined;
		},
	};

	const sentFrom = new Map<string, Sent>();
	const sentBy = (who: string, path: string): Sent => {
		const key = `${who} ${path}`;
		let s = sentFrom.get(key);
		if (!s) {
			s = { busy: 0, said: "", answered: new Condition() };
			sentFrom.set(key, s);
		}
		return s;
	};

	/** Why a post would be refused, as far as the text written so far tells, or undefined. */
	function refusal(who: string, text: Buffer, to?: MemberId): string | undefined {
		if (ended) return "the run has ended";
		if (text.length > POST_MAX) return `it is over ${POST_MAX} bytes`;
		if (text.includes(0)) return "it is not text";
		const s = text.toString("utf8");
		try {
			src.check?.(who, headersOver(s) ? postRequest(s, to).draft : { text: "" });
		} catch (err) {
			return (err as Error).message.replace(/^Post not sent: /, "");
		}
	}

	/**
	 * A post file: board/post, and each agent's own, agents/<id>/post, whose path says who it is to.
	 * What one open writes to it, in as many writes as it takes, is one post, sent when the file is
	 * closed. So echo, cat and cp each send one message. Reading the file after writing sends the
	 * post too, and gives its answer, the same as a draft's send. Opened for reading alone, it gives
	 * the answer to the reader's last post there, waiting for one that is on its way: `cat` after
	 * `echo >` says what became of it.
	 */
	function postNode(path: string, to?: MemberId): Node {
		async function sendNow(open: PostOpen, d: Draft9, signal: AbortSignal): Promise<string> {
			const s = sentBy(d.owner, path);
			delete open.draft;
			s.busy++;
			try {
				s.said = await send(d, signal);
				return s.said;
			} catch (err) {
				// Flushed while it waited for its turn: it is still to be sent.
				open.draft = d;
				throw err;
			} finally {
				// The reads that wait for the answer have it before the one that sent the post does.
				if (!--s.busy) s.answered.signalAll(s.said);
			}
		}
		return officeFile(path, 0o666, {
			open(fid, mode) {
				fid.aux = { last: (mode & 3) === OREAD, end: 0, start: 0 } satisfies PostOpen;
			},
			write(fid, offset, data) {
				const open = fid.aux as PostOpen;
				const owner = author(fid);
				const text = Buffer.concat([open.draft?.text ?? EMPTY, data]);
				delete open.draft;
				delete open.said;
				open.end = offset + data.length;
				// Known to be refused, it is refused now: 9p and a mount show the error of a write, and lose
				// the error of a close. The whole post goes: a shell writes the lines after it all the same.
				open.why ??= refusal(owner, text, to);
				if (open.why) {
					sentBy(owner, path).said = refused(open.why);
					// A mount keeps only the kind of error, which 9pfuse picks by these words: the shell says
					// Permission denied, or Invalid argument.
					throw new Error(open.why.startsWith("permission denied") ? open.why : `invalid post: ${open.why}`);
				}
				open.draft = { n: 0, owner, text, ...(to ? { to } : {}) };
				return data.length;
			},
			async read(fid, offset, count, signal) {
				const open = fid.aux as PostOpen;
				if (open.draft || open.why) {
					open.said = Buffer.from(open.draft ? await sendNow(open, open.draft, signal) : refused(open.why!));
					open.start = offset === open.end ? offset : 0;
					delete open.why;
				} else if (!open.said && open.last && fid.uname !== NONE) {
					const s = sentBy(fid.uname, path);
					open.said = Buffer.from(s.busy ? await s.answered.wait(signal) : s.said);
				}
				return slice(open.said ?? EMPTY, Math.max(0, offset - open.start), count);
			},
			async clunk(fid, dropped) {
				const open = fid.aux as PostOpen;
				if (dropped || !open.draft?.text.toString("utf8").trim()) return;
				const said = await sendNow(open, open.draft, NEVER);
				if (said.startsWith("Refused: ")) throw new Error(said.trim());
			},
		});
	}

	const inboxNode = officeFile("/inbox", 0o444, {
		async read(fid, offset, count, signal) {
			if (fid.aux === undefined) {
				const u = author(fid);
				const after = handed.get(u) ?? 0;
				let e = src.board.entries.find((x) => x.seq > after && isFor(u, x));
				if (e) handed.set(u, e.seq);
				else if (!ended) e = await inboxOf(u).wait(signal);
				fid.aux = e ? Buffer.from(`${entryText(e, { event: false })}\n`) : EMPTY;
			}
			return slice(fid.aux as Uint8Array, offset, count);
		},
	});

	return {
		nodes: [newNode, draftsNode, inboxNode],
		postNode,
		/** A post was made: hand it to each inbox read that waits for it, inside the post, before its poster is answered. */
		onPost(e: BoardEntry): void {
			for (const [u, c] of inboxes) if (c.waiting && isFor(u, e) && c.signal(e)) handed.set(u, e.seq);
		},
		/** The run ended: inbox reads that wait get end of file, and sends that wait are refused. */
		end(): void {
			ended = true;
			for (const c of inboxes.values()) c.signalAll(undefined);
			for (const [who, q] of queues) {
				clearTimeout(timers.get(who));
				for (const item of q.splice(0)) item.turn.signal(refused("the run has ended"));
			}
		},
	};
}

/**
 * The tree, and end(): after it, the log ends and its waiting reads return end of file. The rest is
 * for the tasks (tasks.ts), which end with the run too: changed() says that a member may stand
 * differently, closing() that the run is being shut down, and end's `finished` that it was finished,
 * not cut short. After that, keep() leaves them in the run's folder, and returns what went wrong.
 */
export function swarmFiles(src: SwarmFilesSource): {
	attach(uname: string, aname: string): Node;
	changed(): void;
	closing(): void;
	end(finished?: boolean): Promise<void>;
	keep(signal: AbortSignal): Promise<Error[]>;
	/** The agents in agents/, with their cards: the run's own, and those outside it. */
	agents(): { id: string; card: AgentCard }[];
	/** Who waits for work that `id` was asked for, in words, for a notice that it does not go on; "" when no member does. */
	waitingFor(id: MemberId): string;
	/** What of the work that the run gave out has no result yet, and what came of the rest (tasks.ts). */
	unfinished(): Unfinished[];
	results(): Came[];
	/** What the run's reviews ask of its tasks; undefined without tasks. */
	reviews?: ReviewTasks;
	/** What contacts/<id> says, or undefined when there is none. An agent outside the run has no status in it here. */
	contact(id: string): string | undefined;
	/** The signed card of an agent of the run, or of one outside it that is up; empty when it has none. */
	signed(id: string): Promise<string>;
} {
	const change = new Change();
	const eventLine = (e: BoardEntry) => {
		const ev = eventOf(e);
		return ev ? `${JSON.stringify(ev)}\n` : "";
	};
	let log = Buffer.from(src.board.entries.map(logLine).join(""));
	let events = Buffer.from(src.board.entries.map(eventLine).join(""));
	let ended = false;
	const office = postOffice(src);
	src.board.subscribe((e) => {
		log = Buffer.concat([log, Buffer.from(logLine(e))]);
		events = Buffer.concat([events, Buffer.from(eventLine(e))]);
		office.onPost(e);
		tasks?.onPost(e);
		change.notify();
	});

	const post = office.postNode("/board/post");
	const postFile = (e: BoardEntry) =>
		textFile(`/board/${e.seq}`, () => entryText(e), { mtime: () => Math.floor(e.ts / 1000) });
	const tasks = src.tasks && taskFiles(src.board, src.tasks, () => src.keys?.() ?? [], postFile);
	src.board.work = tasks?.work;
	const logNode = logFile("/board/log", { bytes: () => log, change, ended: () => ended });
	const eventsLog = logFile("/board/events", { bytes: () => events, change, ended: () => ended });
	const { take } = src;
	const eventsNode: Node = !take
		? eventsLog
		: {
				...eventsLog,
				mode: 0o644,
				async write(fid, _offset, data) {
					if (fid.uname !== "user") throw new Error("permission denied: only the user's own programs hand posts over");
					fid.aux = Buffer.from(await take(Buffer.from(data).toString("utf8")));
					return data.length;
				},
				// Once it has taken a letter, an open file reads the answer to it.
				read: (fid, offset, count, signal) =>
					fid.aux ? slice(fid.aux as Buffer, offset, count) : eventsLog.read!(fid, offset, count, signal),
			};
	const board: Node = {
		...dir("/board", () => [logNode, eventsNode, post, ...src.board.entries.map(postFile)]),
		lookup(name) {
			if (name === "log") return logNode;
			if (name === "events") return eventsNode;
			if (name === "post") return post;
			const e = /^[1-9]\d*$/.test(name) ? src.board.entries.find((x) => x.seq === Number(name)) : undefined;
			return e && postFile(e);
		},
	};

	/** The cards the run's agents have signed. */
	const signedCards = new Map<MemberId, string>();
	const signedOf = async (id: MemberId): Promise<string> => signedCards.get(id) ?? (await src.signed?.(id)) ?? "";
	/** agents/<id>/signed: whoever reads it can check it, so only the agent itself writes it, and only a card that checks. */
	const signedNode = (id: MemberId): Node => ({
		...askedFile(`/agents/${id}/signed`, () => signedOf(id)),
		mode: 0o644,
		write(fid, _offset, data) {
			if (author(fid) !== id) throw new Error(`permission denied: only @${id} signs its own card`);
			const text = Buffer.from(data).toString("utf8").trim();
			const card = checkCard(text);
			const known = new Map(src.keys?.() ?? []);
			if (card.agent !== id || card.pubkey !== known.get(id)) throw new Error(`invalid card: it is not @${id}'s own`);
			if (card.computer.pubkey !== known.get(USER)) throw new Error("invalid card: it names another computer");
			signedCards.set(id, text);
			return data.length;
		},
	});

	const agent = (v: MemberView): Node => {
		const id = v.id;
		const ctl = askFile(`/agents/${id}/ctl`, async (fid, request) => {
			if (fid.uname !== id) throw new Error(`permission denied: only @${id} uses its ctl`);
			const [cmd = "", ...rest] = request.trim().split(/\s+/);
			if (cmd === "read") {
				// read [after|- [limit]]: "-" reads from the member's own cursor.
				const [after, limit, ...extra] = rest;
				const int = (v: string) => /^\d+$/.test(v) && Number.isSafeInteger(Number(v));
				if (
					extra.length ||
					(after !== undefined && after !== "-" && !int(after)) ||
					(limit !== undefined && !int(limit))
				)
					throw new Error("usage: read [after|- [limit]]");
				const reply = await src.handle(id, {
					op: "read",
					...(after !== undefined && after !== "-" ? { since: Number(after) } : {}),
					...(limit !== undefined ? { limit: Number(limit) } : {}),
				});
				if (!("page" in reply)) throw new Error("the board did not read");
				// It may have been told of a new task: that changes the task's state, before this answer.
				tasks?.check();
				const { page } = reply;
				return answer(
					[
						["Last", String(page.last)],
						["Posts", page.entries.map((e) => e.seq).join(" ")],
					],
					reply.note,
				);
			}
			if (cmd === "park") {
				const reason = request.trim().slice(4).trim();
				const reply = await src.handle(id, { op: "park", ...(reason ? { reason } : {}) });
				if (!("parked" in reply)) throw new Error("the board did not park");
				tasks?.check();
				return answer(
					[
						["Parked", reply.parked ? "yes" : "no"],
						["Posts", reply.unread.map((e) => e.seq).join(" ")],
					],
					reply.note,
				);
			}
			if (cmd === "task") {
				// What the member's own process signs into a brief about its task (work.ts).
				const [n, ...extra] = rest;
				if (extra.length || (n !== undefined && !/^[1-9]\d{0,14}$/.test(n))) throw new Error("usage: task [seq]");
				return heldText(tasks?.held(id, n === undefined ? undefined : Number(n)));
			}
			throw new Error(
				`unknown request ${JSON.stringify(cmd)}: use read [after|- [limit]], park [reason] or task [seq]`,
			);
		});
		return dir(`/agents/${id}`, () => {
			const card = src.card(id);
			return [
				...(card ? [textFile(`/agents/${id}/card`, () => cardText(id, card)), signedNode(id)] : []),
				src.status
					? askedFile(`/agents/${id}/status`, () => src.status!(id))
					: textFile(`/agents/${id}/status`, () => {
							const now = src.views().find((x) => x.id === id);
							return now ? statusLine(now) : "";
						}),
				...(src.ns ? [textFile(`/agents/${id}/ns`, () => src.ns!(id) ?? "")] : []),
				office.postNode(`/agents/${id}/post`, id),
				ctl,
			];
		});
	};
	const agents = () => src.views().filter((v) => v.role !== "monitor");

	// The agents outside the run have the same files. Only a member uses its ctl, and they are not.
	const outside = () => src.outside?.list() ?? [];
	const outsider = ({ id, card }: { id: string; card: AgentCard }): Node =>
		dir(`/agents/${id}`, () => [
			textFile(`/agents/${id}/card`, () => cardText(id, card)),
			askedFile(`/agents/${id}/signed`, () => src.outside!.signed(id)),
			askedFile(`/agents/${id}/status`, () => src.outside!.status(id)),
			office.postNode(`/agents/${id}/post`, id),
			askFile(`/agents/${id}/ctl`, () => {
				throw new Error(`permission denied: only @${id} uses its ctl`);
			}),
		]);

	// Nor are the agents of this host that are not up. No folder lists them, and a path that names one
	// finds it: what is written to its post goes to its mailbox.
	const awayStatus = (id: string) => `agent=${id} state=away\n`;
	const awayAgent = (id: string): Node | undefined => {
		const card = src.outside?.awayCard(id);
		return (
			card &&
			dir(`/agents/${id}`, () => [
				textFile(`/agents/${id}/card`, () => cardText(id, card)),
				textFile(`/agents/${id}/status`, () => awayStatus(id)),
				office.postNode(`/agents/${id}/post`, id),
			])
		);
	};
	/** agents/all/post is what the user writes to everyone in the run. No agent has the name, so agents/ does not list it. */
	const everyone = dir(`/agents/${ALL}`, () => [office.postNode(`/agents/${ALL}/post`, ALL)]);
	/** The marks of one outside the run: that it is, and which member, if it is one in another run. */
	const marks = (id: string) => {
		const same = src.outside?.sameAs?.(id);
		return [OUTSIDE_MARK, ...(same ? [{ attr: SAME_MARK, val: same }] : [])];
	};
	const awayText = (id: string): string | undefined => {
		const card = src.outside?.awayCard(id);
		return card && contactOf([...cardToNdb(id, card), [...marks(id), MAILBOX_MARK]], card.pubkey) + awayStatus(id);
	};
	const listed = (path: string, children: () => Node[], other: (name: string) => Node | undefined): Node => ({
		...dir(path, children),
		lookup: (name) => children().find((n) => n.name === name) ?? other(name),
	});

	// contacts/<name>: who each author of the board is, for anyone in doubt about a name, and what became
	// of its key, if the user has revoked it or its agent had another before.
	function contactOf(entry: Entry, pubkey: string | undefined): string {
		const about = (pubkey && src.aboutKey?.(pubkey)) || [];
		return formatNdb([about.length ? [...entry, about] : entry]);
	}
	const keys = () => new Map([...(src.keys?.() ?? []), ...(src.outside?.guests ?? [])]);
	const people = () => {
		const ids = [...agents().map((v) => v.id), ...keys().keys()];
		return [...new Set(ids)].filter((id) => src.card(id) || keys().has(id));
	};
	const contactText = (id: string) => {
		const card = src.card(id);
		const v = src.views().find((x) => x.id === id);
		const status = v ? statusLine(v) : "";
		if (card) return contactOf(cardToNdb(id, card), card.pubkey) + status;
		const away = awayText(id);
		if (away) return away;
		const guest = src.outside?.guests.has(id);
		const about =
			ABOUT[id] ??
			(guest ? "An agent outside this run that has posted here. It is not up now." : "An author on this board.");
		const pubkey = keys().get(id) ?? "";
		const entry = [
			[
				{ attr: "agent", val: id },
				{ attr: "pubkey", val: pubkey },
			],
			[{ attr: "description", val: about }],
			...(guest ? [marks(id)] : []),
		];
		return contactOf(entry, pubkey) + status;
	};
	const contactFile = (id: string) => textFile(`/contacts/${id}`, () => contactText(id));
	/** One outside the run: its card, with the mark that says so, and its projects. Its file has its status too, if it answers. */
	const outsideText = (a: { id: string; card: AgentCard }) => {
		const folders = (src.outside?.folders?.(a.id) ?? []).map((val) => ({ attr: "folder", val }));
		return contactOf([...cardToNdb(a.id, a.card), [...marks(a.id), ...folders]], a.card.pubkey);
	};
	const outsideContact = (a: { id: string; card: AgentCard }) =>
		askedFile(`/contacts/${a.id}`, async () => outsideText(a) + (await src.outside!.status(a.id).catch(() => "")));
	const contacts: Node = listed(
		"/contacts",
		() => {
			const far = outside();
			const own = people().filter((id) => !far.some((a) => a.id === id));
			return [...own.map(contactFile), ...far.map(outsideContact)];
		},
		(id) => (awayText(id) === undefined ? undefined : contactFile(id)),
	);

	const root = dir("/", () => [
		textFile("/ndb", () =>
			formatNdb([
				...agents().flatMap((v) => {
					const card = src.card(v.id);
					return card ? parseNdb(cardText(v.id, card)) : [];
				}),
				// The authors with no card here (the monitor, the user, the system, and those outside the run that
				// have posted): their key alone.
				...[...keys()]
					.filter(([id]) => !agents().some((v) => v.id === id && src.card(id)))
					.map(([id, pubkey]) => [
						[
							{ attr: "agent", val: id },
							{ attr: "pubkey", val: pubkey },
						],
					]),
			]),
		),
		...(src.resolve ? [askFile("/cs", (_fid, request) => `${src.resolve!(request).join("\n")}\n`)] : []),
		textFile("/goal", () => `${src.goal}\n`),
		board,
		listed(
			"/agents",
			() => [...agents().map(agent), ...outside().map(outsider)],
			(id) => (id === ALL ? everyone : awayAgent(id)),
		),
		...office.nodes,
		...(src.suggest ? [src.suggest] : []),
		contacts,
		...(tasks ? [tasks.node] : []),
	]);

	return {
		attach(_uname, aname) {
			if (!aname) return root;
			const v = agents().find((x) => x.id === aname);
			if (v) return agent(v);
			const far = outside().find((a) => a.id === aname);
			if (far) return outsider(far);
			throw new Error(`no agent ${aname} in this swarm`);
		},
		changed: () => tasks?.check(),
		closing: () => tasks?.closing(),
		async end(finished = false) {
			ended = true;
			change.notify();
			office.end();
			await tasks?.end(finished);
		},
		keep: async (signal) => (await tasks?.keep(signal)) ?? [],
		agents: () => [
			...agents().flatMap((v) => {
				const card = src.card(v.id);
				return card ? [{ id: v.id, card }] : [];
			}),
			...outside(),
		],
		waitingFor: (id) => tasks?.waitingFor(id) ?? "",
		unfinished: () => tasks?.unfinished() ?? [],
		results: () => tasks?.results() ?? [],
		...(tasks ? { reviews: tasks.reviews } : {}),
		contact(id) {
			const far = outside().find((a) => a.id === id);
			if (far) return outsideText(far);
			return people().includes(id) ? contactText(id) : awayText(id);
		},
		signed: (id) => (outside().some((a) => a.id === id) ? src.outside!.signed(id) : signedOf(id)),
	};
}

/** The user's socket's name, in the folder of the run's socket. */
export const USER_SOCKET = "user";

/** The path of the user's socket for a run whose files are at `addr` (unix!<folder>/swarm), if it is a Unix socket. */
export function userSocketOf(addr: string): string | undefined {
	const m = /^unix!(.+)$/.exec(addr);
	return m ? join(dirname(m[1]!), USER_SOCKET) : undefined;
}

/** The public keys the run's ndb lists, by agent. */
export async function readKeys(c: Client): Promise<Map<string, string>> {
	const keys = new Map<string, string>();
	for (const e of parseNdb(await c.readText("ndb"))) {
		const pairs = e.flat();
		const agent = pairs.find((q) => q.attr === "agent")?.val;
		const pubkey = pairs.find((q) => q.attr === "pubkey")?.val;
		if (agent && pubkey) keys.set(agent, pubkey);
	}
	return keys;
}

/**
 * A draft signed as `signer` (identity.ts): the recipients it names by key, from `keyOf`, the post it
 * refs by its event id, from board/<ref>, and the card of the agent it introduces. Its text is cleaned
 * and trimmed first, since the signature covers it as it is.
 */
export async function signDraft(
	c: Client,
	signer: Signer,
	d: Draft,
	keyOf: (id: string) => Promise<string | undefined>,
	now = Date.now(),
): Promise<Draft> {
	const text = cleanText(d.text).trim();
	if (!text) throw new Error("post_message needs some text");
	const to = d.to ?? [];
	const keys = new Map<string, string>();
	for (const id of new Set(to.map((t) => t.replace(/^@/, "")))) {
		const k = await keyOf(id);
		if (k) keys.set(id, k);
	}
	const refId = d.ref
		? await c.readText(`board/${d.ref}`).then(
				(t) => parseEntry(t).nostr?.id,
				() => undefined,
			)
		: undefined;
	const e = signer.sign(
		postTemplate(
			{ ...d, kind: d.kind ?? "message", text, to, created_at: Math.floor(now / 1000) },
			(id) => keys.get(id),
			() => refId,
		),
	);
	return { ...d, text, signed: { pubkey: e.pubkey, created_at: e.created_at, sig: e.sig } };
}

/** A task of an agent's, as its ctl gives it: its number and what a brief about it says of the work, then its text. */
const heldText = (t: Held | undefined): string =>
	answer(
		[
			["Task", String(t?.n ?? "")],
			["Had", t?.had.join(" ") ?? ""],
			["Asker", t?.asker ?? ""],
			["Due", t?.due === undefined ? "" : new Date(t.due).toISOString()],
			...(t?.review ? [["Review", t.review] as [string, string]] : []),
		],
		t?.text,
	);

function parseHeld(text: string): Held | undefined {
	const fields = ["task", "had", "asker", "due", "review"];
	const { headers, body } = splitMessage(text, fields);
	const [task, had = "", asker, due, review] = fields.map((h) => headers.get(h)?.trim());
	if (!task) return undefined;
	return {
		n: Number(task),
		text: body,
		had: had.split(/\s+/).filter(Boolean),
		...(asker ? { asker } : {}),
		...(due ? { due: Date.parse(due) } : {}),
		...(review ? { review } : {}),
	};
}

/** How a client authenticates to the run's files as `signer`: NIP-42's answer for the address it dials. */
export const authFor =
	(signer: Signer, dial: string) =>
	(said: string): string =>
		authAnswer(signer, dial, parseAuthMessage(said));

/**
 * A member's side of the board: the three requests its tools make, as file operations. It dials
 * on first use and again after the connection drops, authenticating once per connection, and signs
 * each post with the member's key.
 */
export class BoardFiles {
	private conn: Promise<Client> | undefined;
	private keys: Map<string, string> | undefined;
	/** What of its card the member has signed last. */
	private signed: string | undefined;

	constructor(
		private dial: string,
		readonly member: MemberId,
		private signer?: Signer,
	) {}

	private client(): Promise<Client> {
		if (!this.conn)
			this.conn = Client.dial(this.dial, {
				uname: this.member,
				...(this.signer ? { auth: authFor(this.signer, this.dial) } : {}),
			}).then(
				(c) => {
					c.onHangup(() => {
						this.conn = undefined;
					});
					return c;
				},
				(err) => {
					this.conn = undefined;
					throw err;
				},
			);
		return this.conn;
	}

	private async posts(c: Client, seqs: string | undefined): Promise<BoardEntry[]> {
		const out: BoardEntry[] = [];
		for (const s of (seqs ?? "").split(/\s+/).filter(Boolean)) out.push(parseEntry(await c.readText(`board/${s}`)));
		return out;
	}

	/** An agent's public key: a teammate's from the run's ndb (read again for one it has not seen), else from its card. */
	private async keyOf(c: Client, id: string): Promise<string | undefined> {
		if (!this.keys?.has(id)) this.keys = await readKeys(c);
		const known = this.keys.get(id);
		if (known || !isAgentId(id)) return known;
		const card = await c.readText(`agents/${id}/card`).catch(() => "");
		return attrValue(parseNdb(card)[0] ?? [], "pubkey");
	}

	/**
	 * Post through the post office (see the header): a new draft, its text, then a read of its send,
	 * which waits for the member's turn under minPostGapS rather than refusing. The member's process
	 * signs the draft with its key: the member's model never sees a signature.
	 */
	async post(post: Draft): Promise<{ entry: BoardEntry; note?: string }> {
		const c = await this.client();
		// An agent outside the run may have a new key since the last post (../keys/changes.ts).
		this.keys = undefined;
		const draft = await withCard(post, (id) => this.signedCard(c, id));
		const d = draft.kind === "brief" ? await this.aboutTask(c, draft) : draft;
		const signed = this.signer ? await signDraft(c, this.signer, d, (id) => this.keyOf(c, id)) : d;
		const n = (await c.readText("new")).trim();
		await c.writeFile(`draft/${n}/text`, draftText(signed));
		const said = await c.readText(`draft/${n}/send`);
		if (said.startsWith("Refused: ")) throw new Error(`Post not sent: ${said.slice("Refused: ".length).trim()}`);
		const { headers, body } = splitMessage(said, ["seq"]);
		const [entry] = await this.posts(c, headers.get("seq"));
		if (!entry) throw new Error("the board did not say which post it made");
		return body ? { entry, note: body } : { entry };
	}

	/** Whom these posts introduce to the member (../introduction.ts), for its contacts. */
	async introduced(entries: readonly BoardEntry[]): Promise<Introduced[]> {
		const found: Introduced[] = [];
		for (const e of entries.filter((x) => x.introduces)) {
			const about = e.from === "system" && e.ref ? await this.posts(await this.client(), String(e.ref)) : [];
			const who = introducedTo(this.member, e, about[0]);
			if (who) found.push(who);
		}
		return found;
	}

	/** The signed card of an agent that a post introduces; "" when there is no such agent here, which the board then says. */
	private async signedCard(c: Client, id: string): Promise<string> {
		if (!isAgentId(id)) return "";
		return c.readText(`agents/${id}/signed`).catch((err: Error) => {
			if (/file does not exist$/.test(err.message)) return "";
			throw err;
		});
	}

	/**
	 * A brief about a task that the member has, with what it says of that work (work.ts): the board works
	 * the same out, to check the signature. Without a ref, it is about the task whose review it asks for,
	 * if that is the member's own, and else about the one that the member has open. One that asks only
	 * those who had the work before goes as a message (goesBack).
	 */
	private async aboutTask(c: Client, d: Draft): Promise<Draft> {
		const held = async (n?: number) =>
			parseHeld(await c.ask(`agents/${this.member}/ctl`, n === undefined ? "task" : `task ${n}`));
		const checked = d.ref || d.whole ? undefined : subjectOf(d.review);
		const own = checked && "task" in checked ? await held(checked.task) : undefined;
		const t = own ?? (await held(d.ref || undefined));
		if (!t) return d;
		const asked: (string | undefined)[] = [];
		for (const id of agentsIn(d.to)) asked.push(await this.keyOf(c, id));
		if (goesBack(d, asked, t.had)) return { ...d, kind: "message" };
		const due = dueBy(d.due, t.due);
		// To ask for a review is not to share the work out: no one had it before (store.ts, workOf).
		const checks = d.review !== undefined && !d.whole;
		const review = d.whole ? (d.review ?? t.review) : d.review;
		return {
			...d,
			ref: d.ref ?? t.n,
			text: d.whole ? withTask(cleanText(d.text).trim(), t.text) : d.text,
			...(checks ? {} : { had: t.had }),
			...(t.asker ? { asker: t.asker } : {}),
			...(due === undefined ? {} : { due }),
			...(review ? { review } : {}),
		};
	}

	/** Who `name` is in the run: its contacts/<name> file, or undefined when the run has no one by that name. */
	async contact(name: string): Promise<string | undefined> {
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return undefined;
		const c = await this.client();
		return c.readText(`contacts/${name}`).catch(() => undefined);
	}

	/** The agents in the run's files, with their cards: the run's own, and those outside it. */
	async agents(): Promise<{ id: string; card: AgentCard }[]> {
		const c = await this.client();
		const names = (await c.readdir("agents")).map((d) => d.name);
		// One may be gone since: then it has no card, and cannot be asked.
		const cards = names.map((id) => c.readText(`agents/${id}/card`).then((t) => cardFromNdb(parseNdb(t)[0]!)));
		return (await Promise.allSettled(cards)).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
	}

	/** The run's authors and their public keys, from its ndb. */
	async people(): Promise<Map<string, string>> {
		const c = await this.client();
		this.keys = await readKeys(c);
		return this.keys;
	}

	/**
	 * Sign the member's card as the run has it now, and keep it in the run's files, so that others can
	 * show who this agent is (../introduction.ts). Signed once, unless the card or the computer changes.
	 */
	async signCard(at: Computer): Promise<void> {
		if (!this.signer) return;
		const c = await this.client();
		const content = cardContent(await c.readText(`agents/${this.member}/card`), at);
		if (content === this.signed) return;
		await c.writeFile(`agents/${this.member}/signed`, signCard(this.signer, content));
		this.signed = content;
	}

	/** Suggest a new agent for the run (../suggestion.ts): once it is with the user, their answer comes as a post. */
	async suggest(text: string): Promise<void> {
		const c = await this.client();
		await c.writeFile("suggest", text);
	}

	async read(after?: number, limit?: number): Promise<{ page: BoardPage; note?: string }> {
		const c = await this.client();
		const req = [
			"read",
			...(after !== undefined || limit !== undefined ? [after ?? "-"] : []),
			...(limit !== undefined ? [limit] : []),
		].join(" ");
		const { headers, body } = splitMessage(await c.ask(`agents/${this.member}/ctl`, req), ["last", "posts"]);
		const page = { entries: await this.posts(c, headers.get("posts")), last: Number(headers.get("last") ?? 0) };
		return body ? { page, note: body } : { page };
	}

	async park(reason?: string): Promise<{ parked: boolean; unread: BoardEntry[]; note?: string }> {
		const c = await this.client();
		const req = reason ? `park ${reason}` : "park";
		const { headers, body } = splitMessage(await c.ask(`agents/${this.member}/ctl`, req), ["parked", "posts"]);
		const reply = { parked: headers.get("parked") === "yes", unread: await this.posts(c, headers.get("posts")) };
		return body ? { ...reply, note: body } : reply;
	}

	close(): void {
		void this.conn?.then((c) => c.close()).catch(() => {});
		this.conn = undefined;
	}
}
