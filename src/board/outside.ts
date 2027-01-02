// The agents outside a run, and the posts between them and it. An agent outside is one that this
// host's registry lists as up and that is not in the run: a member of another run here, or an agent
// of another computer, whose address is on this host too (../remote). To a run they are the same:
// a name, a card, and an address that serves the files a run serves.
//
// A post that names one in To, or that has no To and begins with its @name, is made on its author's own
// board, as any post is, and then handed to the board where that agent answers, as the signed Nostr
// event it is (identity.ts). That board checks it as it checks its own members' posts, and records it
// under the name that the author's key has on its host. So an answer finds its way back the same way,
// and nobody reads the other's board: only the posts for its own agents reach it.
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
//
// An agent may be in several runs at once, in a project each, so it is up in several places: one agent, by its
// name and key. A post to it goes on where the two wrote to each other: to the run that the post it answers
// came from or went to, or else to the last one. One that goes on with nothing goes to the agent's run in
// this project, if it has one, or else to the first that the registry lists, and its author is told which. When
// that run is over by the time the letter comes, the post goes to another one that the agent is in.
//
// A member may write here from another run that it is in too. The member's name is that of the process that reads
// this board, so what comes from there is under a second name, which has that run's project in it: twinName. That
// name is for this board alone, and is the agent's like the first: an answer to it goes to the run it came from.
//
// An agent of this host that is not up has a mailbox (../mail/maildir.ts): a post that names it in To
// waits there until it is in a run again, whatever became of this one. A brief does not: it asks for work
// in a run that is going on.
import { basename } from "node:path";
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
import { checkCard, postRefused, type SignedCard } from "../introduction.ts";
import { KeyChanges } from "../keys/changes.ts";
import { USER_THERE } from "../keys/revoked.ts";
import type { Mailboxes } from "../mail/maildir.ts";
import { splitMessage } from "../message.ts";
import { attrValue } from "../ndb.ts";
import { Client, Refusal } from "../ninep/client.ts";
import { NONE } from "../ninep/server.ts";
import { shownPath } from "../paths.ts";
import { slug } from "../plan.ts";
import type { Registry } from "../registry.ts";
import { type BoardEntry, type PostKind, USER } from "../types.ts";
import { authFor } from "./files.ts";
import { parseMentions } from "./mentions.ts";
import { type LocalBoard, OUTSIDE_MAX, type OutsideNames } from "./store.ts";
import { workOf } from "./work.ts";

/** How long the board of an agent outside may take to take a letter, and to give a status line. */
const LETTER_MS = 20_000;
const STATUS_MS = 12_000;
/** The kinds of post that go from board to board, a brief among them: work is asked of any agent. A notice and an alert are a run's own. */
const KINDS: readonly PostKind[] = ["brief", "message", "result", "reject"];
const KEY = /^[0-9a-f]{64}$/;
/** Why a letter is refused by a run that ends: its agents are not up any more. */
const ENDING = "its run is ending";

/** An agent that is up on this host: where it answers, and its card. */
export interface AgentUp {
	id: string;
	/** Its run's address, or the one on this host that stands for its computer: unix!<path>. */
	addr: string;
	tenant: string;
	pubkey: string;
	card: AgentCard;
	/** The run it is in there, and the folder that the run's Pi is open in, its project. */
	run?: string;
	folder?: string;
	/** The computer it is on, as this user calls it, when that is another (remote/hosts.ts). */
	sys?: string;
	/** It is the agent of a user's own Pi session: a run's coordinator or, in a run without one, whoever Pi is open as. */
	session?: true;
}

/** Where the agents of this host are up, by name, in the registry's order: one in the runs of several projects has a place in each. */
export function placesUp(registry: Registry): Map<string, AgentUp[]> {
	const out = new Map<string, AgentUp[]>();
	for (const e of registry.entries()) {
		const id = attrValue(e, "agent")!;
		const at = e.find((l) => l.some((p) => p.attr === "addr") && !l.some((p) => p.attr === "skill"));
		const addr = at?.find((p) => p.attr === "addr")?.val;
		const pubkey = attrValue(e, "pubkey");
		if (!addr?.startsWith("unix!") || !pubkey || !KEY.test(pubkey)) continue;
		try {
			const tenant = at?.find((p) => p.attr === "tenant")?.val ?? id;
			const [run, folder, sys] = ["run", "folder", "sys"].map((attr) => attrValue(e, attr));
			const session = attrValue(e, "session") === "yes";
			const place: AgentUp = {
				id,
				addr,
				tenant,
				pubkey,
				card: cardFromNdb(e).card,
				...(run ? { run } : {}),
				...(folder ? { folder } : {}),
				...(sys ? { sys } : {}),
				...(session ? { session } : {}),
			};
			out.set(id, [...(out.get(id) ?? []), place]);
		} catch {
			// An entry that is not a card, written by hand.
		}
	}
	return out;
}

const isAt = (places: readonly AgentUp[] | undefined, addr: string): boolean =>
	places?.some((a) => a.addr === addr) ?? false;

/** The agents up on this host, each name once: the first place the registry has for it. */
export const agentsUp = (registry: Registry): AgentUp[] => [...placesUp(registry).values()].map(([first]) => first!);

/** Which of its places (`among`) an agent is in, in words: its project's folder, and the run too when it has two there. */
export function placeName(a: AgentUp, among: readonly AgentUp[] = [a]): string {
	if (!a.folder) return `the run ${a.run ?? a.addr}`;
	const twice = among.some((x) => x.addr !== a.addr && x.folder === a.folder);
	return `${shownPath(a.folder)}${twice ? `, in the run ${a.run}` : ""}`;
}

/** The most characters of an agent's name, and of them, those that a second name has for the project. */
const NAME_MAX = 32;
const PROJECT_MAX = 16;

/**
 * The name that a member of a run has there for what it writes from another run, which is `at`: its own, and the
 * folder of that run's project, as in coordinator-in-shop. `n` is which try this is, when that name is another's. It
 * does not look like a clone's, such as ana-shop (../clone.ts), which is another agent.
 */
export function twinName({ id, folder, run }: Pick<AgentUp, "id" | "folder" | "run">, n = 1): string {
	const more = n > 1 ? `-${n}` : "";
	const plain = (folder && basename(folder) ? basename(folder) : (run ?? "")).normalize("NFD").replace(/\p{M}+/gu, "");
	const cut = (s: string, max: number) => s.slice(0, max).replace(/-+$/, "");
	const end = `-in-${cut(slug(plain), PROJECT_MAX - more.length)}${more}`;
	return `${cut(id, NAME_MAX - end.length)}${end}`;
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
}

export const letterText = (l: Letter): string =>
	`${[
		`To: ${l.to.join(" ")}`,
		...(l.from ? [`From: ${l.from}`] : []),
		...(l.replyTo ? [`Reply-To: ${l.replyTo}`] : []),
	].join("\n")}\n\n${JSON.stringify(l.event)}`;

/** The agent that a post introduces, from the signed card in its event, if it introduces one. */
export function introducedIn({ tags }: Pick<NostrEvent, "tags">): SignedCard | undefined {
	const [card, ...more] = tags.filter((t) => t[0] === "card");
	if (more.length) throw new Error("a post introduces one agent");
	return card && checkCard(card[1] ?? "");
}

/**
 * A letter, with its event checked: its author signed it, just now, and it is a post that may go from board
 * to board. So is the signed card of the agent that it introduces.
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
	introducedIn(v);
	if (kind === "brief") {
		// Its author's board checked this too. It holds wherever the work came from.
		const { had = [], due } = workOf(v.tags);
		const asked = v.tags.flatMap(([name, key]) => (name === "p" && key ? key : []));
		if (to.some((key) => asked.includes(key) && [...had, v.pubkey].includes(key)))
			throw new Error("it asks an agent that had this work before, and nobody gets the same work twice");
		if (due !== undefined && due <= now)
			throw new Error(`it asks for work by ${new Date(due).toISOString()}, and that time is over`);
	}
	const replyTo = headers.get("reply-to");
	const from = headers.get("from");
	return { event: v, to, ...(replyTo ? { replyTo } : {}), ...(from ? { from } : {}) };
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

/** Whether a letter came back since its board ends, or does not answer: its agents are not up. A board that is up may refuse it. */
export const noOneUp = (err: unknown): boolean => !(err instanceof Refusal) || err.message === ENDING;

/** What went wrong, for a notice on the board: one line, and no @name in it, since a name there wakes a member. */
export const plainReason = (err: unknown): string =>
	cleanText(err instanceof Error ? err.message : String(err))
		.replace(/\s+/g, " ")
		.replaceAll("@", "")
		.trim()
		.slice(0, 300) || "no reason given";

/** Why a letter did not get to a board of this host. When nothing is at its socket, its run is over: the path says no more. */
const unreached = (err: unknown): string =>
	["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException | undefined)?.code ?? "")
		? "it is not up now"
		: plainReason(err);

/** What is known of an agent of this host that has no card: its folder is here. */
const unknownCard = (id: string): AgentCard => ({
	name: id,
	description: "An agent of this computer.",
	supportedInterfaces: [],
	version: "0.0.0",
	capabilities: { streaming: false },
	defaultInputModes: ["text/plain"],
	defaultOutputModes: ["text/plain"],
	skills: [],
});

export interface OutsideOpts {
	board: LocalBoard;
	registry: Registry;
	/** The run's own address, once it serves. */
	addr(): string;
	/** The folder that the run's Pi is open in, its project, as the registry has it. */
	folder?: string;
	/** The public key of one of the run's own authors: a member, or the user. */
	keyOf(id: string): string | undefined;
	/** The user's signer, which signs in to other boards. */
	user(): Signer | undefined;
	/** Throws unless the user may post in this run. */
	mayPost?(author: string): void;
	/** The mailboxes of this host's agents, for those that are not up. */
	mail?: Mailboxes;
	/**
	 * What to make of an introduction, by the agent called `by`, of one that this host has no agent up for
	 * (../controller/introductions.ts). Throws when the run does not take it.
	 */
	introduced(who: SignedCard, by: string): Met;
}

/** An agent that a post from outside introduces: the name it has here, if it has one, and what follows once the post is on the board. */
export interface Met {
	name?: string;
	posted?(entry: BoardEntry): void;
}

export class Outside implements OutsideNames {
	/** The agents outside that have posted here, by name, with the key of each then: a name is one agent's while the run lasts. */
	private wrote = new Map<string, string>();
	/** The members here that have written from another run that they are in too: where each is there, by its second name here. */
	private twins = new Map<string, AgentUp>();
	/** The addresses here of other computers' agents, that posts went to. */
	private remote = new Set<string>();
	/** The posts that went to a run of this host that is over: `<number> <agent>` (look). */
	private over = new Set<string>();
	/** The letters on their way to each address, one after the other, so that they arrive in order. */
	private sending = new Map<string, Promise<void>>();
	/** Why a post did not reach an agent outside, by its number and the agent's name. */
	private missed = new Map<string, string>();
	/** The agents that have a post in their mailboxes, by its number. */
	private mailed = new Map<number, string[]>();
	/** The boards that a post came from or went to, by its number: the address of each, by the name of an agent there. */
	private went = new Map<number, Map<string, string>>();
	/** The run of an agent's that the user writes to, when they have said which: its address, by the agent's name. */
	private chosen = new Map<string, string>();
	/** Which run the first post to an agent that is in several is for, in words for its author, by the post's number. */
	private whichRun = new Map<number, string>();
	private ending = false;
	private ended = false;
	private changes: KeyChanges;

	constructor(private o: OutsideOpts) {
		this.changes = KeyChanges.beside(o.registry.presence);
	}

	/** The agents outside that have posted here, by name, with the key that each has now: it may be a new one (../keys/changes.ts). */
	get guests(): ReadonlyMap<string, string> {
		return new Map([...this.wrote].map(([id, key]) => [id, this.changes.latest(key)]));
	}

	/**
	 * Where the agents outside the run are up, by name. One of a member's name is that member, in another run: it is
	 * here under its second name, once it has written from there.
	 */
	private places(): Map<string, AgentUp[]> {
		const { board, registry } = this.o;
		const [own, guests, up] = [this.o.addr(), this.guests, placesUp(registry)];
		const out = new Map<string, AgentUp[]>();
		const add = (id: string, all: AgentUp[]) => {
			const at = all.filter((a) => a.addr !== own && (guests.get(id) ?? a.pubkey) === a.pubkey);
			if (at.length) out.set(id, at);
		};
		for (const [id, all] of up) if (id !== USER && !board.roster.includes(id)) add(id, all);
		for (const [name, { id, addr }] of this.twins) {
			const there = (up.get(id) ?? []).filter((a) => a.addr === addr);
			add(
				name,
				there.map((a) => ({ ...a, id: name })),
			);
		}
		return out;
	}

	/** The second names here that a post may be for (twinName), and whether each is up. The others have no mailbox. */
	secondNames(): Map<string, boolean> {
		const up = this.places();
		return new Map(
			[...this.twins.keys()].filter((id) => up.has(id) || this.hasMailbox(id)).map((id) => [id, up.has(id)]),
		);
	}

	/** The member that a second name stands for (twinName), or undefined when `id` is none. */
	sameAs(id: string): string | undefined {
		return this.twins.get(id)?.id;
	}

	/**
	 * When the run at `addr` has the agent with this key, and it is a member here too: its second name here, and its
	 * place there. The next run in the same project has the name of one that is over.
	 */
	private twinAt(addr: string | undefined, key: string): { name: string; place: AgentUp } | undefined {
		if (!addr || addr === this.o.addr()) return undefined;
		const { board, registry, mail } = this.o;
		const up = placesUp(registry);
		const place = [...up.values()].flat().find((a) => a.addr === addr && a.pubkey === key);
		if (!place || !board.roster.includes(place.id)) return undefined;
		const over = (t: AgentUp) => !up.get(t.id)?.some((a) => a.addr === t.addr);
		for (const [name, t] of this.twins)
			if (t.id === place.id && (t.addr === addr || (t.folder && t.folder === place.folder && over(t))))
				return { name, place };
		const taken = (name: string) => up.has(name) || this.wrote.has(name) || mail?.keyOf(name) !== undefined;
		for (let n = 1; ; n++) {
			const name = twinName(place, n);
			if (!taken(name)) return { name, place };
		}
	}

	/** The agents outside the run that are up, each in the place that a post to it goes to when it goes on with no other. */
	list(): AgentUp[] {
		return [...this.places().values()].map((at) => this.placeFor(at));
	}

	/**
	 * In which of the places that an agent is in (`at`) a post of `by`'s is for it: where the post that it
	 * answers came from or went to, or the one before that. When it answers none: where the user said, for
	 * theirs; where `by` and the agent last wrote to each other, or anyone here and the agent; in its run
	 * in this project; or else in the first that the registry has.
	 */
	private placeFor(at: AgentUp[], by?: string, ref = 0): AgentUp {
		const { id } = at[0]!;
		if (at.length === 1) return at[0]!;
		const { entries } = this.o.board;
		const on = (addr: string | undefined) => at.find((a) => a.addr === addr);
		for (let e = entries[ref - 1]; e; e = entries[(e.ref ?? 0) - 1]) {
			const went = this.went.get(e.seq);
			const place = went && [went.get(id), ...went.values()].map(on).find(Boolean);
			if (place) return place;
		}
		const wrote = entries.filter((e) => on(this.went.get(e.seq)?.get(id)));
		const last = wrote.findLast((e) => by && [e.from, ...e.to].includes(by)) ?? wrote.at(-1);
		return (
			(by === USER ? on(this.chosen.get(id)) : undefined) ??
			on(last && this.went.get(last.seq)?.get(id)) ??
			at.find((a) => a.folder !== undefined && a.folder === this.o.folder) ??
			at[0]!
		);
	}

	/** The folders of the projects that an agent outside is up in, where a post to it goes first. */
	folders(id: string): string[] {
		const at = this.places().get(id);
		return at ? [...new Set([this.placeFor(at), ...at].flatMap((a) => a.folder ?? []))] : [];
	}

	/** The user says to which run of an agent's they write, by its address: one that is in several. */
	choose(id: string, addr: string): void {
		this.chosen.set(id, addr);
	}

	names(): string[] {
		return [...new Set([...this.list().map((a) => a.id), ...this.wrote.keys()])];
	}

	/** An agent that is up, one that has posted here, or one of this host: a post to it is made, and says if it does not arrive. */
	keyOf(id: string): string | undefined {
		return this.guests.get(id) ?? this.list().find((a) => a.id === id)?.pubkey ?? this.o.mail?.keyOf(id);
	}

	/** Whether the agent that `id` is here has a mailbox on this host. Another computer's may have had the name first. */
	private hasMailbox(id: string): boolean {
		const key = this.o.mail?.keyOf(this.sameAs(id) ?? id);
		return key !== undefined && (this.guests.get(id) ?? key) === key;
	}

	away(id: string): boolean {
		return !this.o.board.roster.includes(id) && this.hasMailbox(id) && !this.list().some((a) => a.id === id);
	}

	/** The card of an agent of this host that is not up: the one kept for it here, or one with its key alone. */
	awayCard(id: string): AgentCard | undefined {
		if (!this.away(id)) return undefined;
		const agent = this.sameAs(id) ?? id;
		let kept: AgentCard | undefined;
		try {
			kept = this.o.registry.identity(agent);
		} catch {
			// A card written by hand, with a mistake.
		}
		return { ...(kept ?? unknownCard(agent)), pubkey: this.o.mail!.keyOf(agent)! };
	}

	/**
	 * Not a member's second name: its key does not say which of its runs is meant. The post `about` does, which
	 * handed work on to it in the run that the post came from.
	 */
	nameOf(key: string, about?: number): string | undefined {
		const now = this.changes.latest(key);
		const guests = [...this.guests].filter(([, k]) => k === now).map(([id]) => id);
		const one = guests.find((id) => !this.twins.has(id)) ?? this.upWith(now);
		if (one || about === undefined) return one;
		const there = [...(this.went.get(about)?.values() ?? [])];
		return guests.find((id) => there.includes(this.twins.get(id)!.addr));
	}

	/** The name of the agent outside that is up with this key, and is no member. */
	private upWith(key: string): string | undefined {
		return [...this.places()].find(([id, at]) => !this.twins.has(id) && at.some((a) => a.pubkey === key))?.[0];
	}

	private find(id: string): AgentUp {
		const at = this.places().get(id);
		if (!at) throw new Error(`${id} is not up now`);
		return this.placeFor(at);
	}

	async status(id: string): Promise<string> {
		const line = await statusOf(this.find(id));
		return this.twins.has(id) ? line.replace(/^agent=\S+/, `agent=${id}`) : line;
	}

	async signed(id: string): Promise<string> {
		return signedOf(this.find(id));
	}

	/** Take a letter handed to this board: record its post, once, and answer with its number. */
	take(text: string): string {
		const { board } = this.o;
		if (this.ending) throw new Error(ENDING);
		const { event, to: keys, replyTo } = parseLetter(text);
		const why = postRefused(event, this.o.registry.revoked.why, USER_THERE);
		if (why) throw new Error(why);
		const of = (key: string) => [...board.roster, USER].find((id) => this.o.keyOf(id) === key);
		const own = of(event.pubkey);
		const all = keys.map(of).filter((id) => id !== undefined);
		// A post that is here already comes again for someone who was to have it in another run, which is over.
		const had = board.entries.filter((e) => e.nostr?.id === event.id);
		const to = all.filter((id) => !had.some((e) => e.to.includes(id)));
		if (had[0] && (!to.length || (own !== USER && own === had[0].from))) return letterAnswer(had[0].seq);
		// Nobody else makes a member say something here. What it writes from another run has its second name.
		const twin = own === USER ? undefined : this.twinAt(replyTo, event.pubkey);
		if (own && own !== USER && !twin) throw new Error(`${own} is a member of that run: it posts there itself`);
		const from = twin?.name ?? own ?? this.upWith(event.pubkey);
		if (!from) throw new Error("this host knows no agent with the post's key");
		if (!to.length) throw new Error("the post is for no one in that run");
		if (from === USER) this.o.mayPost?.(USER);
		else if (!had[0]) board.checkRules(from, event.content);
		const who = had[0] ? undefined : introducedIn(event);
		const met: Met | undefined = had[0]?.introduces ? { name: had[0].introduces } : who && this.met(who, from, of);
		if (from !== USER) this.wrote.set(from, event.pubkey);
		if (twin) this.twins.set(from, twin.place);
		const entry = board.take(from, event, to, met?.name);
		// It may have gone on from here already, to others.
		if (replyTo && from !== USER)
			this.went.set(entry.seq, new Map([...(this.went.get(entry.seq) ?? []), [from, replyTo]]));
		met?.posted?.(entry);
		return letterAnswer(entry.seq);
	}

	/** Who a post from outside introduces, by the name that the key has here (`of`: in the run). */
	private met(who: SignedCard, by: string, of: (key: string) => string | undefined): Met {
		const name = of(this.changes.latest(who.pubkey)) ?? this.nameOf(who.pubkey);
		return name ? { name } : this.o.introduced(who, by);
	}

	/** A post was made: hand it to those outside that it is for, where each answers. What does not arrive is said to its author. */
	onPost(e: BoardEntry): void {
		const far = e.to.filter((id) => !this.isOwn(id));
		const event = eventOf(e);
		const user = this.o.user();
		if (far.length && event && user && !this.ended) this.send(e, far, event, user);
	}

	/**
	 * Hand the post to those of `ids` that are up, each in one of its runs, but for the runs in `over`, by their
	 * addresses: they did not take it, since they are ending. It is left for the others.
	 */
	private send(
		e: BoardEntry,
		ids: string[],
		event: NostrEvent,
		user: Signer,
		over: ReadonlySet<string> = new Set(),
	): void {
		const { board } = this.o;
		const up = this.places();
		const at = new Map<string, AgentUp[]>();
		const went = new Map<string, string>();
		// A post from outside goes on from here when it is about work that someone else outside asked for.
		const from = board.roster.includes(e.from) || e.from === USER ? undefined : up.get(e.from)?.[0];
		for (const id of ids) {
			const places = (up.get(id) ?? []).filter((a) => !over.has(a.addr));
			const a = places.length ? this.placeFor(places, e.from, e.ref) : undefined;
			if (!a) this.leave(e, [id], "it is not up now");
			// Only from its author's own computer does it go to another: to one there, it went at once.
			else if (from && a.sys) {
				if (a.sys !== from.sys) this.lost(e, [id], "only its author's own computer can send it there");
			} else {
				at.set(a.addr, [...(at.get(a.addr) ?? []), a]);
				if (places.length > 1 && ![...this.went.values()].some((w) => w.has(id)))
					this.whichRun.set(
						e.seq,
						[
							this.whichRun.get(e.seq),
							`@${id} is in ${places.length} runs now: #${e.seq} is for the one in ${placeName(a, places)}.`,
						]
							.filter(Boolean)
							.join("\n"),
					);
				went.set(id, a.addr);
				if (a.sys) this.remote.add(a.addr);
			}
		}
		if (went.size) this.went.set(e.seq, new Map([...(this.went.get(e.seq) ?? []), ...went]));
		for (const [addr, agents] of at) {
			const letter = { event, to: agents.map((a) => a.pubkey), replyTo: this.o.addr() };
			const job = (this.sending.get(addr) ?? Promise.resolve())
				.then(() => handOver(addr, letter, user))
				.then(
					() => {},
					(err) => {
						const all = agents.map((a) => a.id);
						if (!noOneUp(err)) return this.lost(e, all, plainReason(err));
						// That run is over. An agent that is in another one too is up, and has the post there.
						const gone = new Set([...over, addr]);
						const now = this.places();
						const next = all.filter((id) => now.get(id)?.some((a) => !gone.has(a.addr)));
						if (next.length) {
							this.send(e, next, event, user, gone);
							this.moved(e, next, now);
						}
						const rest = all.filter((id) => !next.includes(id));
						const left = this.leave(e, rest, unreached(err));
						if (left.length) this.tell(e, this.waits(e.seq, left)!);
					},
				);
			this.sending.set(addr, job);
		}
	}

	/** Tell a post's author which runs have it now, when they were told of one that is over (note). */
	private moved(e: BoardEntry, ids: string[], up: Map<string, AgentUp[]>): void {
		if (!this.whichRun.has(e.seq)) return;
		const has = ids.map((id) => {
			const at = up.get(id)!;
			const a = at.find((x) => x.addr === this.went.get(e.seq)?.get(id));
			return a ? ` @${id} has it in the one in ${placeName(a, at)}.` : "";
		});
		this.tell(e, `The run that #${e.seq} was for has ended.${has.join("")}`, [], false);
	}

	/** Why the post `seq` did not reach `id`, if it did not. */
	missedBy(seq: number, id: string): string | undefined {
		return this.missed.get(`${seq} ${id}`);
	}

	/** Those outside that have the post `seq`, and may still answer it: the run that each has it in is up. */
	mayAnswer(seq: number): string[] {
		const up = this.places();
		const may = ([id, addr]: [string, string]) =>
			isAt(up.get(id), addr) && !this.missedBy(seq, id) && !this.mailed.get(seq)?.includes(id);
		return [...(this.went.get(seq) ?? [])].filter(may).map(([id]) => id);
	}

	/** Whether the run of this host in which `id` has the post `seq` was over at the last look. */
	isOver(seq: number, id: string): boolean {
		return this.over.has(`${seq} ${id}`);
	}

	/**
	 * See which of the runs that have a post of this board's are over: nothing that happens here says so. Another
	 * computer may only have lost its connection, and a post that waits in a mailbox is in no run. This reads the
	 * host's list, so it is not for every event of the run.
	 */
	look(): void {
		const up = this.places();
		this.over = new Set(
			[...this.went].flatMap(([seq, at]) =>
				[...at].flatMap(([id, addr]) =>
					this.remote.has(addr) || this.mailed.get(seq)?.includes(id) || isAt(up.get(id), addr) ? [] : [`${seq} ${id}`],
				),
			),
		);
	}

	/** A post did not get to `ids`: put it in the mailboxes of those that have one, who are returned, and say whom it did not reach. */
	private leave(e: BoardEntry, ids: string[], why: string): string[] {
		const left: string[] = [];
		const lost = new Map<string, string[]>();
		for (const id of ids) {
			let reason = why;
			if (e.kind !== "brief" && this.hasMailbox(id))
				try {
					this.o.mail!.deliver(this.sameAs(id) ?? id, e);
					left.push(id);
					continue;
				} catch (err) {
					reason = `${why}, and ${plainReason(err)}`;
				}
			lost.set(reason, [...(lost.get(reason) ?? []), id]);
		}
		if (left.length) this.mailed.set(e.seq, [...(this.mailed.get(e.seq) ?? []), ...left]);
		for (const [reason, who] of lost) this.lost(e, who, reason);
		return left;
	}

	/**
	 * What the author of the post `seq` is told of those outside that it is for, which run of one in several and who is
	 * not up, and of those that it is not for.
	 */
	note(seq: number): string | undefined {
		return [this.whichRun.get(seq), this.waits(seq), this.notFor(seq)].filter(Boolean).join("\n\n") || undefined;
	}

	/** What the author of the post `seq` is told of those outside that it names and does not go to (LocalBoard.recipients). */
	private notFor(seq: number): string | undefined {
		const e = this.o.board.entries[seq - 1];
		if (!e || e.kind === "brief") return undefined;
		const ids = parseMentions(e.text, this.names()).filter((id) => ![e.from, e.introduces, ...e.to].includes(id));
		if (!ids.length) return undefined;
		const [who, are, them, one] =
			ids.length === 1
				? [`@${ids[0]}`, "is", "it", `it is for @${ids[0]}`]
				: [ids.map((id) => `@${id}`).join(", "), "are", "them", "it is for one of them"];
		return `${who} ${are} not in this run, and \`to\` does not name ${them}, so #${seq} did not go to ${them}. If ${one}, post it with that name in \`to\`.`;
	}

	/** What the author of the post `seq` is told when it waits in the mailboxes of `ids`. */
	private waits(seq: number, ids = this.mailed.get(seq)): string | undefined {
		if (!ids?.length) return undefined;
		const [are, their, they] =
			ids.length === 1 ? ["is", "its mailbox", "it next joins"] : ["are", "their mailboxes", "they next join"];
		return `${ids.map((id) => `@${id}`).join(", ")} ${are} not up now: #${seq} waits in ${their} until ${they} a run. Do not wait for an answer in this one.`;
	}

	/**
	 * Tell a post's author that it did not reach someone it is for. When it is the result of work that
	 * was handed on, tell those who did that too: who asked for it knows them, and hears it from them.
	 */
	private lost(e: BoardEntry, ids: string[], why: string): void {
		if (this.ended) return;
		for (const id of ids) this.missed.set(`${e.seq} ${id}`, why);
		const between =
			e.kind === "result" ? (this.o.board.work?.concerns(e).told ?? []).filter((id) => this.isOwn(id)) : [];
		const names = (who: string[]) => who.map((id) => `@${id}`).join(", ");
		const pass = between.length ? `. ${names(between)} had that work first: post its result to ${names(ids)}` : "";
		this.tell(e, `#${e.seq} did not reach ${names(ids)}: ${pass ? why.replace(/\.$/, "") : why}${pass}`, between);
	}

	private isOwn(id: string): boolean {
		return id === USER || this.o.board.roster.includes(id);
	}

	/** Tell a post's author what became of it, and `others` with it. They are woken to read it, if `wakes`. */
	private tell(e: BoardEntry, text: string, others: string[] = [], wakes = true): void {
		const { board } = this.o;
		// Not inside the post it is about, whose other listeners have not heard of it yet.
		queueMicrotask(() => {
			if (this.ended) return;
			board.postSync("system", {
				kind: "system",
				to: [e.from, ...others].filter((id) => this.isOwn(id)),
				ref: e.seq,
				mentionsOnly: true,
				...(wakes ? {} : { wake: [] }),
				text,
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
