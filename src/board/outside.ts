// The agents outside a run, and the posts between them and it. An agent outside is one that this
// host's registry lists as up and that is not in the run: a member of another run here, or an agent
// of another computer, whose address is on this host too (../remote). To a run they are the same:
// a name, a card, and an address that serves the files a run serves.
//
// A post that names one, in To or with @name, is made on its author's own board, as any post is, and
// then handed to the board where that agent answers, as the signed Nostr event it is (identity.ts).
// That board checks it as it checks its own members' posts, and records it under the name that the
// author's key has on its host. So an answer finds its way back the same way, and nobody reads the
// other's board: only the posts for its own agents reach it.
//
// A post that introduces an agent (../introduction.ts) has that agent's signed card with it, which every
// board and computer on the way checks. The name in it is one on its author's board: this one finds the
// name here by the key.
//
// A post on its way is a letter, written to board/events in one write by a process of this user's,
// which authenticates as the user. The answer is the post's number on that board:
//
//	To: 79be667e…                         those it is for there, by public key
//	Reply-To: unix!/tmp/swarmfs-x/swarm   the board its author posted it on
//
//	{"id":"5c83…","pubkey":"3bf0…","kind":4871,…}
import type { AgentCard } from "../a2a.ts";
import { cardFromNdb } from "../card.ts";
import {
	cleanText,
	eventOf,
	isEvent,
	type NostrEvent,
	postKindOf,
	type Signer,
	SKEW_S,
	verifyEvent,
} from "../identity.ts";
import { checkCard, type SignedCard } from "../introduction.ts";
import { splitMessage } from "../message.ts";
import { attrValue } from "../ndb.ts";
import { Client } from "../ninep/client.ts";
import { NONE } from "../ninep/server.ts";
import type { Registry } from "../registry.ts";
import { type BoardEntry, type PostKind, USER } from "../types.ts";
import { authFor } from "./files.ts";
import { type LocalBoard, OUTSIDE_MAX, type OutsideNames } from "./store.ts";

/** How long the board of an agent outside may take to take a letter, and to give a status line. */
const LETTER_MS = 20_000;
const STATUS_MS = 12_000;
/** The kinds of post that go from board to board, a brief among them: work is asked of any agent. A notice and an alert are a run's own. */
const KINDS: readonly PostKind[] = ["brief", "message", "result", "reject"];
const KEY = /^[0-9a-f]{64}$/;

/** An agent that is up on this host: where it answers, and its card. */
export interface AgentUp {
	id: string;
	/** Its run's address, or the one on this host that stands for its computer: unix!<path>. */
	addr: string;
	tenant: string;
	pubkey: string;
	card: AgentCard;
	/** The computer it is on, as this user calls it, when that is another (remote/hosts.ts). */
	sys?: string;
}

/** The agents up on this host, each name once: the first place the registry has for it. */
export function agentsUp(registry: Registry): AgentUp[] {
	const out = new Map<string, AgentUp>();
	for (const e of registry.entries()) {
		const id = attrValue(e, "agent")!;
		const at = e.find((l) => l.some((p) => p.attr === "addr") && !l.some((p) => p.attr === "skill"));
		const addr = at?.find((p) => p.attr === "addr")?.val;
		const pubkey = attrValue(e, "pubkey");
		if (out.has(id) || !addr?.startsWith("unix!") || !pubkey || !KEY.test(pubkey)) continue;
		try {
			const tenant = at?.find((p) => p.attr === "tenant")?.val ?? id;
			const sys = attrValue(e, "sys");
			out.set(id, { id, addr, tenant, pubkey, card: cardFromNdb(e).card, ...(sys ? { sys } : {}) });
		} catch {
			// An entry that is not a card, written by hand.
		}
	}
	return [...out.values()];
}

/** One of an agent's files, from where it answers. */
async function fileOf(a: AgentUp, file: string): Promise<string> {
	const signal = AbortSignal.timeout(STATUS_MS);
	const c = await Client.dial(a.addr, { uname: NONE, aname: a.tenant, signal });
	try {
		return await c.readText(file, signal);
	} finally {
		c.close();
	}
}

/** An agent's status line now. */
export const statusOf = (a: AgentUp): Promise<string> => fileOf(a, "status");

/** An agent's signed card (../introduction.ts), by the key that this host knows the agent by; empty when it has not signed one. */
export async function signedOf(a: AgentUp): Promise<string> {
	const text = (await fileOf(a, "signed")).trim();
	if (text && checkCard(text).pubkey !== a.pubkey) throw new Error(`the signed card of ${a.id} is by another key`);
	return text;
}

/** A signed post on its way to another board. */
export interface Letter {
	event: NostrEvent;
	/** The public keys of those it is for, at the board it goes to. */
	to: string[];
	/** The address of the board its author posted it on: an answer goes there. */
	replyTo?: string;
	/** The author's name on its own computer, when the letter comes from another (remote/peer.ts). */
	from?: string;
	/** Who the post introduces, from the signed card in it. */
	introduces?: SignedCard;
}

export const letterText = (l: Omit<Letter, "introduces">): string =>
	`${[
		`To: ${l.to.join(" ")}`,
		...(l.from ? [`From: ${l.from}`] : []),
		...(l.replyTo ? [`Reply-To: ${l.replyTo}`] : []),
	].join("\n")}\n\n${JSON.stringify(l.event)}`;

/**
 * A letter, with its event checked: its author signed it, just now, and it is a post that may go from board
 * to board. So did the agent that it introduces sign its own card.
 */
export function parseLetter(text: string, now = Date.now()): Letter {
	const { headers, body } = splitMessage(text, ["to", "from", "reply-to"]);
	let v: unknown;
	try {
		v = JSON.parse(body);
	} catch {
		v = undefined;
	}
	if (!isEvent(v)) throw new Error("a letter is To: and the public keys it is for, a blank line, and a signed event");
	const to = [...new Set((headers.get("to") ?? "").split(/\s+/).filter(Boolean))];
	if (!to.length || !to.every((k) => KEY.test(k))) throw new Error("a letter's To: has public keys, of 64 hex digits");
	const bad = verifyEvent(v);
	if (bad) throw new Error(`the post's signature does not check, since ${bad}`);
	const kind = postKindOf(v.kind);
	if (!kind || !KINDS.includes(kind)) throw new Error(`a post of kind ${kind ?? v.kind} stays on its own board`);
	if (!v.content.trim()) throw new Error("the post has no text");
	if (v.content.length > OUTSIDE_MAX) throw new Error(`the post is over ${OUTSIDE_MAX} characters`);
	if (cleanText(v.content) !== v.content) throw new Error("the post's text has control characters");
	if (Math.abs(v.created_at - now / 1000) > SKEW_S)
		throw new Error("the post's date is more than 10 minutes from this clock: set both computers' clocks right");
	const [card, ...more] = v.tags.filter((t) => t[0] === "card");
	if (more.length) throw new Error("a post introduces one agent");
	const introduces = card && checkCard(card[1] ?? "");
	const replyTo = headers.get("reply-to");
	const from = headers.get("from");
	return {
		event: v,
		to,
		...(replyTo ? { replyTo } : {}),
		...(from ? { from } : {}),
		...(introduces ? { introduces } : {}),
	};
}

/** The answer to a letter: the post's number on the board that took it. */
export const letterAnswer = (seq: number): string => `Seq: ${seq}\n`;

/** Hand a letter to the board at `addr`, as this host's user, whose key signs in there. */
export async function handOver(addr: string, letter: Letter, user: Signer): Promise<string> {
	const signal = AbortSignal.timeout(LETTER_MS);
	const c = await Client.dial(addr, { uname: USER, auth: authFor(user, addr), signal });
	try {
		return await c.ask("board/events", letterText(letter), signal);
	} finally {
		c.close();
	}
}

/** What went wrong, for a notice on the board: one line, and no @name in it, since a name there wakes a member. */
export const plainReason = (err: unknown): string =>
	cleanText(err instanceof Error ? err.message : String(err))
		.replace(/\s+/g, " ")
		.replaceAll("@", "")
		.trim()
		.slice(0, 300) || "no reason given";

export interface OutsideOpts {
	board: LocalBoard;
	registry: Registry;
	/** The run's own address, once it serves. */
	addr(): string;
	/** The public key of one of the run's own authors: a member, or the user. */
	keyOf(id: string): string | undefined;
	/** The user's signer, which signs in to other boards. */
	user(): Signer | undefined;
	/** Throws unless the user may post in this run. */
	mayPost?(author: string): void;
	/**
	 * What to make of an introduction, by the agent called `by`, of one that this host has no name for now.
	 * Throws when the run does not take it. Without this it takes none.
	 */
	introduced?(who: SignedCard, by: string): Met;
}

/** An agent that a post from outside introduces: the name it has here, if it has one, and what follows once the post is on the board. */
export interface Met {
	name?: string;
	then?(entry: BoardEntry): void;
}

export class Outside implements OutsideNames {
	/** The agents outside that have posted here, by name, with their keys: a name is one key's while the run lasts. */
	readonly guests = new Map<string, string>();
	/** The letters on their way to each address, one after the other, so that they arrive in order. */
	private sending = new Map<string, Promise<void>>();
	/** Why a post did not reach an agent outside, by its number and the agent's name. */
	private missed = new Map<string, string>();
	private ending = false;
	private ended = false;

	constructor(private o: OutsideOpts) {}

	/** The agents outside the run that are up. One of a member's name is that member, in another run. */
	list(): AgentUp[] {
		const { board, registry } = this.o;
		const own = this.o.addr();
		return agentsUp(registry).filter(
			(a) =>
				a.addr !== own &&
				!board.roster.includes(a.id) &&
				(this.guests.get(a.id) ?? a.pubkey) === a.pubkey &&
				a.id !== USER,
		);
	}

	names(): string[] {
		return [...new Set([...this.list().map((a) => a.id), ...this.guests.keys()])];
	}

	/** An agent that is up, or one that has posted here: a post to it is made, and says if it does not arrive. */
	keyOf(id: string): string | undefined {
		return this.guests.get(id) ?? this.list().find((a) => a.id === id)?.pubkey;
	}

	private find(id: string): AgentUp {
		const a = this.list().find((x) => x.id === id);
		if (!a) throw new Error(`${id} is not up now`);
		return a;
	}

	async status(id: string): Promise<string> {
		return statusOf(this.find(id));
	}

	async signed(id: string): Promise<string> {
		return signedOf(this.find(id));
	}

	/** Take a letter handed to this board: record its post, once, and answer with its number. */
	take(text: string): string {
		const { board } = this.o;
		if (this.ending) throw new Error("its run is ending");
		const { event, to: keys, introduces } = parseLetter(text);
		const had = board.entries.find((e) => e.nostr?.id === event.id);
		if (had) return letterAnswer(had.seq);
		const of = (key: string) => [...board.roster, USER].find((id) => this.o.keyOf(id) === key);
		const own = of(event.pubkey);
		if (own && own !== USER) throw new Error(`${own} is a member of that run: it posts there itself`);
		const from = own ?? this.list().find((a) => a.pubkey === event.pubkey)?.id;
		if (!from) throw new Error("this host knows no agent with the post's key");
		const to = keys.map(of).filter((id) => id !== undefined);
		if (!to.length) throw new Error("the post is for no one in that run");
		if (own) this.o.mayPost?.(USER);
		else board.checkRules(from, event.content);
		const met = introduces && this.met(introduces, from, of);
		if (!own) this.guests.set(from, event.pubkey);
		const entry = board.take(from, event, to, met?.name);
		met?.then?.(entry);
		return letterAnswer(entry.seq);
	}

	/** Who a post from outside introduces, by the name that the key has here (`of`: in the run). */
	private met(who: SignedCard, by: string, of: (key: string) => string | undefined): Met {
		const guest = () => [...this.guests].find(([, key]) => key === who.pubkey)?.[0];
		const name = of(who.pubkey) ?? this.list().find((a) => a.pubkey === who.pubkey)?.id ?? guest();
		if (name) return { name };
		if (!this.o.introduced) throw new Error(`that run does not know the ${who.agent} that the post introduces`);
		return this.o.introduced(who, by);
	}

	/** A post was made: hand it to those outside that it is for, where each answers. What does not arrive is said to its author. */
	onPost(e: BoardEntry): void {
		const { board } = this.o;
		const far = e.to.filter((id) => id !== USER && !board.roster.includes(id));
		const event = eventOf(e);
		const user = this.o.user();
		if (!far.length || !event || !user || this.ended) return;
		const up = new Map(this.list().map((a) => [a.id, a]));
		const at = new Map<string, AgentUp[]>();
		for (const id of far) {
			const a = up.get(id);
			if (a) at.set(a.addr, [...(at.get(a.addr) ?? []), a]);
			else this.lost(e, [id], "it is not up now");
		}
		for (const [addr, agents] of at) {
			const letter = { event, to: agents.map((a) => a.pubkey), replyTo: this.o.addr() };
			const job = (this.sending.get(addr) ?? Promise.resolve())
				.then(() => handOver(addr, letter, user))
				.then(
					() => {},
					(err) =>
						this.lost(
							e,
							agents.map((a) => a.id),
							plainReason(err),
						),
				);
			this.sending.set(addr, job);
		}
	}

	/** Why the post `seq` did not reach `id`, if it did not. */
	missedBy(seq: number, id: string): string | undefined {
		return this.missed.get(`${seq} ${id}`);
	}

	/** Tell a post's author that it did not reach someone it is for. */
	private lost(e: BoardEntry, ids: string[], why: string): void {
		const { board } = this.o;
		if (this.ended) return;
		for (const id of ids) this.missed.set(`${e.seq} ${id}`, why);
		// Not inside the post it is about, whose other listeners have not heard of it yet.
		queueMicrotask(() => {
			if (this.ended) return;
			board.postSync("system", {
				kind: "system",
				...(board.roster.includes(e.from) || e.from === USER ? { to: [e.from] } : {}),
				ref: e.seq,
				mentionsOnly: true,
				text: `#${e.seq} did not reach ${ids.map((id) => `@${id}`).join(", ")}: ${why}`,
			});
		});
	}

	/** The run is ending. No one here reads a new post any more, so a letter is refused, and its author is told. */
	closing(): void {
		this.ending = true;
	}

	/** The run has ended: it says no more, either. */
	end(): void {
		this.closing();
		this.ended = true;
	}
}
