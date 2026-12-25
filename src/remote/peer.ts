// One computer this user accepts (hosts.ts), seen from here: the connections with it, its agents, and
// the posts between them and this host's.
//
// On a connection one end asks and the other serves (channel.ts), so there are two, one each way, and
// either end may have dialed either. This end dials the ones that are missing when it has an address
// for the other, and again, less and less often, until the other answers. What it serves is offer.ts.
// What it asks for first is the list of the other's agents, which keeps coming: while it does, the
// other computer is there, and its agents are served here by import.ts, under the names names.ts
// gives them, and are in the host's registry. When it stops, they are gone, as the agents of a run
// that ended are.
//
// A post from there is taken when its author is on the other's list, and is for an agent here that the
// user offers to that computer, or for an author here that has written to an agent there, and so can
// be answered: the list this end gives has those too, with no more than their name and key.
import type { TLSSocket } from "node:tls";
import { type AgentCard, isAgentId } from "../a2a.ts";
import {
	type AgentUp,
	agentsUp,
	handOver,
	introducedIn,
	type Letter,
	letterText,
	parseLetter,
	plainReason,
	signedOf,
	statusOf,
} from "../board/outside.ts";
import { cardFromNdb, cardText, travelling } from "../card.ts";
import { cleanText, type NostrEvent, type Signer } from "../identity.ts";
import { checkCard, postRefused } from "../introduction.ts";
import { changeProblem, type KeyChange, KeyChanges } from "../keys/changes.ts";
import { USER_THERE } from "../keys/revoked.ts";
import { attrValue, attrValues, type Entry } from "../ndb.ts";
import { Client } from "../ninep/client.ts";
import { OREAD } from "../ninep/fcall.ts";
import { Condition } from "../ninep/tree.ts";
import type { Registry } from "../registry.ts";
import { type BoardEntry, USER } from "../types.ts";
import { dialTls, type Way } from "./channel.ts";
import { type Host, offers } from "./hosts.ts";
import { Import } from "./import.ts";
import type { Names } from "./names.ts";
import { LIST_MAX, Offer, type Offered, takeList, WIRE_MSIZE } from "./offer.ts";
import { dialsOf, type Lookup } from "./resolve.ts";

export interface Times {
	/** How often the connections and the registry are looked at. */
	tickMs: number;
	/** How long the other computer may take for one thing: to connect and prove its key, or to answer. */
	answerMs: number;
	/** How often a list of agents is given again when nothing changed. */
	againMs: number;
	/** How long the other computer's next list waits to be read: each one changes this host's registry. */
	listMs: number;
	/** The looks in a row that find nothing new heard on a connection before it counts as dead. */
	quiet: number;
	/** The wait before dialing again: doubled each time, up to the most. */
	dialMs: number;
	dialMostMs: number;
}

export const TIMES: Times = {
	tickMs: 1000,
	answerMs: 10_000,
	againMs: 8000,
	listMs: 100,
	quiet: 25,
	dialMs: 1000,
	dialMostMs: 30_000,
};

const KEY = /^[0-9a-f]{64}$/;
/** The posts one computer may hand over here in a minute: each may wake an agent, which costs its user money. */
export const LETTERS_A_MINUTE = 20;
/** The connections of one computer at once, those that are still being set up among them. */
export const LINKS_MAX = 4;
/** The authors here that one computer can answer though they are not offered to it, and the posts remembered for that. */
const WRITERS_MAX = 32;
const SENT_MAX = 500;
/** The most changes of key that are kept here of one computer's agents. */
const CHANGES_PER_HOST = 128;
/** The most text of one card from another computer, and of an answer to one question. */
const CARD_MAX = 8 * 1024;
const ANSWER_MAX = 16 * 1024;

/** An agent on the other computer's list: its name and key there, and its card. */
interface Listed {
	agent: string;
	pubkey: string;
	card: AgentCard;
}

interface Link {
	sock: TLSSocket;
	/** Whether this end serves on it; else it asks. */
	serves: boolean;
	/** The looks since something was heard on it. */
	quiet: number;
}

export interface PeerOpts {
	host: Host;
	registry: Registry;
	names: Names;
	/** This host's user, whose key is this computer's, and its system. */
	user: Signer;
	system: Signer;
	lookup: Lookup;
	times: Times;
	/** The entries of the hosts file, for what an address means. */
	entries(): readonly Entry[];
	/** Whose a key on its list is, when it is not that computer's to list: words for the user, or undefined. */
	otherwise(pubkey: string): string | undefined;
	/** Show the user a post to them that came to the address its agents have here. */
	userPost(entry: BoardEntry): void;
	/** The other computer began to answer, or stopped. */
	changed(peer: Peer): void;
}

/** The card in an entry of the other's list, with no more text than a card needs, and no address. */
export function cardFrom(entry: Entry): AgentCard {
	const { id, card } = cardFromNdb(travelling(entry));
	if (cardText(id, card).length <= CARD_MAX) return card;
	return { ...card, skills: [], defaultInputModes: [], defaultOutputModes: [] };
}

/** An author here that is not offered to the other computer, as its list has it. */
const writerCard = (name: string, pubkey: string): AgentCard => ({
	name,
	pubkey,
	description: "It has written to an agent of yours, and can be answered. Its computer offers nothing more of it.",
	version: "0",
	supportedInterfaces: [],
	capabilities: { streaming: false },
	defaultInputModes: ["text/plain"],
	defaultOutputModes: ["text/plain"],
	skills: [],
});

export class Peer {
	host: Host;
	/** Why the other computer does not answer; undefined while it does. */
	down: string | undefined;
	/** What is wrong with the other's list, for the user. */
	problems: string[] = [];
	private links = new Set<Link>();
	/** The connection whose list counts: its client asks the rest too. */
	private asking: Client | undefined;
	private offer: Offer;
	private imp: Import | undefined;
	private list: Listed[] = [];
	/** The agents of the other computer, as they are here now. */
	private here = new Map<string, Listed>();
	/** The posts from there whose author is not on the list yet, by its key: the list is on another connection. */
	private expected = new Map<string, Condition<string>>();
	/** The authors here that have written there, by key, and the board each last wrote from. */
	private writers = new Map<string, { name: string; addr: string }>();
	/** The posts from here to there: the board of each, by event id, where an answer goes. */
	private sent = new Map<string, string>();
	/** The times of the last posts from there. */
	private taken: number[] = [];
	/** What the other computer read last of the agents here, and when. */
	private given = new Map<string, { at: number; text: Promise<string> }>();
	/** The changes to what this host shows of the other computer, one at a time, and whether it shows any agent. */
	private work: Promise<unknown> = Promise.resolve();
	private shown = false;
	private dialing = false;
	private nextDial = 0;
	private wait: number;
	private closed = false;

	constructor(private o: PeerOpts) {
		this.host = o.host;
		this.wait = o.times.dialMs;
		this.down = o.host.addrs.length ? "not reached yet" : "it has not connected to this computer yet";
		this.offer = new Offer({
			agents: () => this.mine(),
			status: (id) => this.own(id, "status", statusOf),
			signed: (id) => this.own(id, "signed card", signedOf),
			take: (letter) => this.receive(letter),
			againMs: o.times.againMs,
		});
	}

	get sys(): string {
		return this.host.sys;
	}

	/** The names here of its agents, while it answers. */
	get agents(): string[] {
		return this.down === undefined ? [...this.here.keys()] : [];
	}

	private get gone(): string {
		return `${this.sys} does not answer: ${this.down ?? "the connection was lost"}`;
	}

	/**
	 * What the user says of the other computer now. An agent that they no longer offer it is off its list
	 * at once; so is one that had written there, until it writes there again.
	 */
	update(host: Host): void {
		const had = this.host;
		this.host = host;
		if (had.offer.join() !== host.offer.join()) this.writers.clear();
		if (had.addrs.join() !== host.addrs.join()) this.nextDial = 0;
		this.offer.look();
	}

	private queue<T>(fn: () => Promise<T>): Promise<T> {
		const job = this.work.then(fn);
		this.work = job.catch(() => {});
		return job;
	}

	// ── Connections ──────────────────────────────────────────────────────────

	/** Look at the connections and at the agents here: called again and again. */
	tick(now = Date.now()): void {
		for (const l of this.links) if (++l.quiet > this.o.times.quiet) l.sock.destroy();
		this.offer.look(now);
		if (this.host.addrs.length && !this.dialing && now >= this.nextDial && this.missing().length) void this.dial(now);
	}

	/** The ways to dial for which there is no connection. */
	private missing(): Way[] {
		const has = (serves: boolean) => [...this.links].some((l) => l.serves === serves);
		return (["ask", "serve"] as const).filter((way) => !has(way === "serve"));
	}

	private async dial(now: number): Promise<void> {
		this.dialing = true;
		this.nextDial = now + this.wait * (0.75 + Math.random() / 2);
		this.wait = Math.min(this.wait * 2, this.o.times.dialMostMs);
		try {
			for (const way of this.missing()) this.use(await this.reach(way), way === "serve");
		} catch (err) {
			if (!this.asking) this.lost((err as Error).message);
		} finally {
			this.dialing = false;
		}
	}

	private async reach(way: Way): Promise<TLSSocket> {
		const { user: signer, times, lookup } = this.o;
		const why: string[] = [];
		for (const addr of this.host.addrs) {
			let dials: string[] = [];
			try {
				dials = await dialsOf(addr, this.o.entries(), lookup);
			} catch (err) {
				why.push((err as Error).message);
			}
			for (const dial of dials) {
				if (this.closed) break;
				const signal = AbortSignal.timeout(times.answerMs);
				try {
					return await dialTls(dial, { signer, pubkey: this.host.pubkey, way, signal });
				} catch (err) {
					why.push(`${(err as Error).message} (${dial})`);
				}
			}
		}
		throw new Error(why.join("; ") || "no address to dial");
	}

	/** Use a connection with the other computer, whose key it has proved: serve on it, or ask. */
	use(sock: TLSSocket, serves: boolean): void {
		if (this.closed) return void sock.destroy();
		// A computer that connects again has lost the older ones, whatever they look like from here.
		if (this.links.size >= LINKS_MAX) [...this.links][0]!.sock.destroy();
		const link: Link = { sock, serves, quiet: 0 };
		this.links.add(link);
		sock.on("close", () => this.links.delete(link));
		if (serves) this.offer.server.serve(sock);
		else void this.ask(sock);
		sock.on("data", () => {
			link.quiet = 0;
		});
	}

	/** Read the other's list on this connection for as long as it lasts. The newest one that gives a list counts. */
	private async ask(sock: TLSSocket): Promise<void> {
		let c: Client | undefined;
		let why = "it closed the connection";
		try {
			const signal = AbortSignal.timeout(this.o.times.answerMs);
			c = await Client.over(sock, { uname: USER, msize: WIRE_MSIZE, most: ANSWER_MAX, signal });
			const fid = await c.walk("ndb");
			await c.open(fid, OREAD);
			const utf8 = new TextDecoder();
			let text = "";
			for (let parts = 1; ; parts++) {
				const part = await c.read(fid, 0);
				text += utf8.decode(part, { stream: true });
				for (let l = takeList(text); l; l = takeList(text)) {
					// One that came before the connection ended says nothing any more: the user may have cut that
					// computer off, or a newer connection may have given its list.
					if (sock.destroyed) return;
					text = l.rest;
					parts = 0;
					if (this.asking !== c) {
						const old = this.asking;
						this.asking = c;
						old?.close();
					}
					await this.listed(l.agents, l.changes, c);
					await new Promise((r) => setTimeout(r, this.o.times.listMs));
				}
				if (!part.length || parts > 64 || text.length > LIST_MAX) throw new Error("it gives no list of its agents");
			}
		} catch (err) {
			if (!/9P connection closed|interrupted/.test((err as Error).message)) why = plainReason(err);
		} finally {
			c?.close();
			sock.destroy();
			if (this.asking === c || !this.asking) {
				this.asking = undefined;
				this.lost(why);
			}
		}
	}

	// ── The other's agents, here ─────────────────────────────────────────────

	/** The other computer gave its list on `c`: it is there, and these are its agents. */
	private async listed(entries: Entry[], changes: readonly KeyChange[], c: Client): Promise<void> {
		const list = new Map<string, Listed>();
		const problems: string[] = [];
		for (const e of entries) {
			const agent = attrValue(e, "agent") ?? "";
			const pubkey = attrValue(e, "pubkey") ?? "";
			if (!isAgentId(agent) || !KEY.test(pubkey) || list.has(pubkey)) continue;
			const whose = this.o.otherwise(pubkey);
			if (whose) problems.push(`its ${agent} is left out: its key is ${whose}`);
			else list.set(pubkey, { agent, pubkey, card: cardFrom(e) });
		}
		await this.queue(async () => {
			if (this.asking !== c) return;
			this.list = [...list.values()];
			this.problems = problems;
			this.learn(changes);
			this.wait = this.o.times.dialMs;
			await this.show();
			// The connection may have been lost meanwhile.
			if (this.asking !== c) return;
			const was = this.down;
			this.down = undefined;
			if (was !== undefined) this.o.changed(this);
			for (const [name, l] of this.here) this.expected.get(l.pubkey)?.signalAll(name);
		});
	}

	/**
	 * Keep what the old keys of its agents signed of the next ones, for whoever knew one of them here: only
	 * what leads to a key that is on its list, and only from a key that is its own to speak of. An old key of
	 * its user's is not: that computer is the one that this user accepted, by the key that they did.
	 */
	private learn(changes: readonly KeyChange[]): void {
		const { registry } = this.o;
		const kept = KeyChanges.beside(registry.presence);
		const said = new Map(changes.map((x) => [x.pubkey, x]));
		for (const { agent, pubkey } of this.list) {
			if (agent === USER) continue;
			const chain = new Set<KeyChange>();
			for (let x = said.get(pubkey); x && !chain.has(x); x = said.get(x.was)) chain.add(x);
			for (const x of chain) {
				if (kept.has(x.was)) continue;
				if (registry.revoked.why(x.was) || this.o.otherwise(x.was)) break;
				if (kept.countOf(this.sys) >= CHANGES_PER_HOST) return;
				// A forged one says enough of the rest of this list: each takes a while to check.
				if (changeProblem(x)) return;
				kept.keep({ ...x, name: agent, sys: this.sys });
			}
		}
	}

	/** Give its agents their names here, and put them in this host's registry. */
	private async show(): Promise<void> {
		const { names, registry, user, system } = this.o;
		const c = this.asking;
		const here = new Map<string, Listed>();
		for (const l of this.list) {
			try {
				const why = registry.revoked.why(l.pubkey);
				if (why) throw new Error(why);
				here.set(names.nameOf(this.sys, l.agent, l.pubkey), l);
			} catch (err) {
				const left = `its ${l.agent} is left out: ${(err as Error).message}`;
				if (!this.problems.includes(left)) this.problems.push(left);
			}
		}
		this.imp ??= await Import.open({
			registry,
			user,
			system,
			send: (letter) => this.send(letter),
			status: (name) => this.status(name),
			signed: (name) => this.signed(name),
			userPost: (entry) => this.o.userPost(entry),
		});
		if (!c || this.asking !== c) return;
		this.here = here;
		this.shown = true;
		this.imp.set([...here].map(([name, l]) => ({ name, pubkey: l.pubkey, card: l.card })));
		await registry.publish(this.sys, this.imp.cards());
	}

	/** This host's own agents changed: a name one of them took is not another computer's any more. */
	async renamed(): Promise<void> {
		await this.queue(async () => {
			if (this.down === undefined) await this.show();
		});
	}

	/** The other computer does not answer any more: its agents are gone, and what is asked of them says why. */
	private lost(why: string): void {
		const was = this.down;
		this.down = why;
		this.imp?.shut(this.gone);
		if (this.shown)
			void this.queue(async () => {
				// It may be back by now.
				if (this.down === undefined || !this.shown) return;
				await this.o.registry.publish(this.sys, []);
				this.shown = false;
			}).catch(() => {});
		if (was === undefined && !this.closed) this.o.changed(this);
	}

	/** Ask the other computer for something, in the time an answer may take. */
	private async asked<T>(fn: (c: Client, signal: AbortSignal) => Promise<T>): Promise<T> {
		const c = this.asking;
		if (!c || this.down !== undefined) throw new Error(this.gone);
		const { answerMs } = this.o.times;
		const signal = AbortSignal.timeout(answerMs);
		try {
			return await fn(c, signal);
		} catch (err) {
			if (signal.aborted) throw new Error(`${this.sys} did not answer in ${Math.round(answerMs / 1000)} seconds`);
			if (this.asking !== c) throw new Error(this.gone);
			throw new Error(plainReason(err));
		}
	}

	/** The status line of its agent `name`, asked for now. */
	private async status(name: string): Promise<string> {
		const agent = this.here.get(name)?.agent;
		if (!agent) throw new Error(`${name} is not up now`);
		const text = await this.asked((c, signal) => c.readText(`agents/${agent}/status`, signal));
		const line = cleanText(text).split("\n", 1)[0]!.slice(0, 1000);
		if (!/^agent=\S+ /.test(line)) throw new Error(`${this.sys} gave no status`);
		return `${line.replace(/^agent=\S+/, `agent=${name}`)}\n`;
	}

	/** The signed card of its agent `name`, asked for now. It is by the key on that computer's list, and names that computer. */
	private async signed(name: string): Promise<string> {
		const l = this.here.get(name);
		if (!l) throw new Error(`${name} is not up now`);
		const text = (await this.asked((c, signal) => c.readText(`agents/${l.agent}/signed`, signal))).trim();
		const card = text ? checkCard(text) : undefined;
		if (card && (card.pubkey !== l.pubkey || card.computer.pubkey !== this.host.pubkey))
			throw new Error(`${this.sys} gave the signed card of an agent that is not its ${l.agent}`);
		return text;
	}

	// ── This host's agents, there ────────────────────────────────────────────

	/** The agents here that the other computer may write to: those that wrote there, and those the user offers it. */
	private mine(): (Offered & { pubkey: string })[] {
		const { registry, user } = this.o;
		const up = agentsUp(registry).filter((a) => !a.sys);
		const offered = up.filter((a) => offers(this.host, a));
		const writers = [...this.writers].filter(
			([key]) => !offered.some((a) => a.pubkey === key) && (key === user.pubkey || up.some((a) => a.pubkey === key)),
		);
		const kept = KeyChanges.beside(registry.presence);
		return [
			...writers.map(([pubkey, { name }]) => ({ id: name, pubkey, card: writerCard(name, pubkey) })),
			...offered.map(({ id, pubkey, card }) => ({ id, pubkey, card })),
		].map((a) => (a.id === USER ? a : { ...a, changes: kept.to(a.pubkey) }));
	}

	/** A file of an agent here that the user offers, for the other computer. One asked for again at once is not read again. */
	private own(id: string, what: string, read: (a: AgentUp) => Promise<string>): Promise<string> {
		const now = Date.now();
		const had = this.given.get(`${id} ${what}`);
		if (had && now - had.at < 1000) return had.text;
		const a: AgentUp | undefined = agentsUp(this.o.registry).find((x) => !x.sys && x.id === id);
		if (!a || !offers(this.host, a)) return Promise.reject(new Error(`permission denied: its ${what} is not offered`));
		const text = read(a);
		text.catch(() => {});
		this.given.set(`${id} ${what}`, { at: now, text });
		return text;
	}

	// ── Posts ────────────────────────────────────────────────────────────────

	/** Pass a post of an author here on to the other computer, which hands it to those it is for. */
	private async send({ event, to, replyTo }: Letter): Promise<string> {
		const { registry, user } = this.o;
		const up = agentsUp(registry).filter((a) => !a.sys);
		const name = event.pubkey === user.pubkey ? USER : up.find((a) => a.pubkey === event.pubkey)?.id;
		if (!name) throw new Error("the post's author is no agent of this computer");
		// The user says which agents of this computer the other one gets to know, not an agent that introduces one.
		const who = introducedIn(event);
		if (
			who?.computer.pubkey === user.pubkey &&
			!offers(this.host, up.find((a) => a.id === who.agent) ?? { id: who.agent })
		)
			throw new Error(`it introduces ${who.agent}, whom the user does not offer to ${this.sys}`);
		remember(this.writers, event.pubkey, { name, addr: replyTo ?? "" }, WRITERS_MAX);
		if (replyTo) remember(this.sent, event.id, replyTo, SENT_MAX);
		// The other end takes a post only from an author on the list, so it gets the new list now.
		this.offer.look();
		return this.asked((c, signal) => c.ask("board/events", letterText({ event, to }), signal));
	}

	/** Take a post from the other computer, and hand it to the board of each agent here that it is for. */
	private async receive(text: string): Promise<string> {
		const now = Date.now();
		this.taken = this.taken.filter((t) => now - t < 60_000);
		if (this.taken.length >= LETTERS_A_MINUTE)
			throw new Error(`over ${LETTERS_A_MINUTE} posts in a minute from one computer: try again later`);
		this.taken.push(now);
		const { event, to } = parseLetter(text);
		const why = postRefused(event, this.o.registry.revoked.why, USER_THERE);
		if (why) throw new Error(why);
		const from = await this.author(event.pubkey);
		const mine = new Set(this.mine().map((a) => a.pubkey));
		const at = new Map<string, string[]>();
		let missed = 0;
		for (const key of to) {
			const addr = mine.has(key) ? this.placeOf(key, event) : undefined;
			if (addr) at.set(addr, [...(at.get(addr) ?? []), key]);
			else missed++;
		}
		if (!at.size) throw new Error("it is not up now");
		const imp = this.imp!;
		const done = await Promise.allSettled(
			[...at].map(async ([addr, keys]) =>
				addr === imp.addr
					? imp.receive(from, { event, to: keys })
					: handOver(addr, { event, to: keys, replyTo: imp.addr }, this.o.user),
			),
		);
		const failed = done.find((d) => d.status === "rejected");
		if (failed) throw new Error(`${done.length > 1 ? "not all of them have it: " : ""}${plainReason(failed.reason)}`);
		if (missed) throw new Error("not all of them have it: one is not up now");
		return (done[0] as PromiseFulfilledResult<string>).value;
	}

	/** The name here of the author with this key. It must be on the other's list, which may be a moment behind the post. */
	private async author(pubkey: string): Promise<string> {
		const now = [...this.here].find(([, l]) => l.pubkey === pubkey);
		if (now && this.down === undefined) return now[0];
		const expected = this.expected.get(pubkey) ?? new Condition<string>();
		this.expected.set(pubkey, expected);
		try {
			return await expected.wait(AbortSignal.timeout(this.o.times.answerMs / 2));
		} catch {
			throw new Error("its author is not on the list of agents that your computer gives this one");
		} finally {
			if (!expected.waiting) this.expected.delete(pubkey);
		}
	}

	/**
	 * The address of the board here where the author with this key reads a post from there: the one that
	 * has the post it answers, the one it last wrote there from, or else that of a run it is in. The
	 * user is on every board here, and on the one that stands for the other computer.
	 */
	private placeOf(key: string, event: NostrEvent): string | undefined {
		const isUser = key === this.o.user.pubkey;
		const runs = this.o.registry
			.entries()
			.filter((e) => attrValue(e, "sys") === undefined && (isUser || attrValue(e, "pubkey") === key))
			.flatMap((e) => attrValues(e, "addr"));
		const places = isUser ? [this.imp!.addr, ...runs] : runs;
		const answered = event.tags.find((t) => t[0] === "e")?.[1];
		const known = [this.sent.get(answered ?? ""), this.writers.get(key)?.addr];
		return known.find((a) => a !== undefined && places.includes(a)) ?? places[0];
	}

	async close(): Promise<void> {
		this.closed = true;
		// Nor does a list that is being taken now count.
		this.asking = undefined;
		this.lost("this computer closed the connection");
		for (const l of this.links) l.sock.destroy();
		await this.offer.close();
		await this.work;
		await this.o.registry.publish(this.sys, []).catch(() => {});
		await this.imp?.close();
	}
}

/** Keep `value`, as the newest, and no more than `most`. */
function remember<T>(map: Map<string, T>, key: string, value: T, most: number): void {
	map.delete(key);
	map.set(key, value);
	if (map.size > most) map.delete(map.keys().next().value!);
}
