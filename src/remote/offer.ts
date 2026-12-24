// What another computer may do here: the few files of a run's tree that it needs, and no more.
//
//	ndb                  the cards of the agents it may use, without their addresses here, and then
//	                     end=<how many>. The whole list comes at once, again whenever it changes, and
//	                     again after a while when it does not, so that the reader knows this end is there.
//	                     After the card of an agent that changed its key, what its old keys signed of
//	                     the next ones (../keys/changes.ts), one was= entry for each
//	agents/<id>/status   what one of them is doing now
//	agents/<id>/signed   the card of one that the user offers it, signed by the agent (../introduction.ts):
//	                     who the agent is, to show to others. It names this computer, by its key and listen=
//	board/events         write a post for one of them, as a letter (../board/outside.ts); read the answer
//
// It reads nothing of any board, no goal, no other agent, and no cs: the cards it gets are all it may
// know. Whom it may use is the user's word (hosts.ts), looked up again at every request.

import type { AgentCard } from "../a2a.ts";
import { cardText } from "../card.ts";
import { changeFrom, changeText, type KeyChange } from "../keys/changes.ts";
import { type Entry, parseNdb } from "../ndb.ts";
import { QTFILE } from "../ninep/fcall.ts";
import { type ConnLimits, Server } from "../ninep/server.ts";
import { askedFile, askFile, Condition, dir, type Fid, type Node, qidPath } from "../ninep/tree.ts";

/** The most agents of one computer another may use, and the most text of their list. */
export const AGENTS_MAX = 64;
export const LIST_MAX = 256 * 1024;
/** The largest message between two computers: a post has at most 32768 characters (../board/store.ts), which JSON may double. */
export const WIRE_MSIZE = 128 * 1024;
/** What one connection of another computer may make this end hold. */
export const WIRE_LIMITS: ConnLimits = { fids: 128, requests: 64, rate: 200, unsent: 1024 * 1024 };

/** The most changes of key that a list has of one agent: the last ones. */
export const CHANGES_MAX = 8;

/** An agent on the list: its card, and what its old keys signed, if it had others. */
export interface Offered {
	id: string;
	card: AgentCard;
	changes?: readonly KeyChange[];
}

/** The list as the other end reads it. A list that is too long is cut at a whole card. */
export function listText(agents: readonly Offered[]): string {
	const cards: string[] = [];
	let size = 0;
	for (const { id, card, changes = [] } of agents.slice(0, AGENTS_MAX)) {
		const said = changes.slice(0, CHANGES_MAX).map(({ was, pubkey, at, sig }) => changeText({ was, pubkey, at, sig }));
		const text = [cardText(id, { ...card, supportedInterfaces: [] }), ...said].join("\n");
		size += Buffer.byteLength(text) + 1;
		if (size > LIST_MAX - 1024) break;
		cards.push(text);
	}
	return `${cards.map((c) => `${c}\n`).join("")}end=${cards.length}\n\n`;
}

/** The first whole list in what has been read of the other end's ndb, and the text after it; undefined until it is all there. */
export function takeList(text: string): { agents: Entry[]; changes: KeyChange[]; rest: string } | undefined {
	const end = /(?:^|\n)end=\d+\n\n/.exec(text);
	if (!end) return undefined;
	const at = end.index + end[0].length;
	const all = parseNdb(text.slice(0, end.index + 1));
	const begins = (attr: string) => all.filter((e) => e[0]?.[0]?.attr === attr);
	return {
		agents: begins("agent").slice(0, AGENTS_MAX),
		changes: begins("was")
			.slice(0, AGENTS_MAX * CHANGES_MAX)
			.flatMap((e) => changeFrom(e) ?? []),
		rest: text.slice(at),
	};
}

export interface OfferOpts {
	/** The agents it may use now, with their cards. */
	agents(): Offered[];
	/** The status line of one of them, and its signed card. */
	status(id: string): Promise<string>;
	signed(id: string): Promise<string>;
	/** Take a letter from it; the answer. */
	take(letter: string): Promise<string>;
	/** How long the list stands before it is given again though nothing changed. */
	againMs: number;
}

export class Offer {
	readonly server: Server;
	private list = Buffer.alloc(0);
	private given = 0;
	/** The reads of the list that wait for the next one. */
	private next = new Condition<Buffer>();

	constructor(private o: OfferOpts) {
		const agent = (id: string): Node =>
			dir(`/agents/${id}`, () => [
				askedFile(`/agents/${id}/status`, () => o.status(id)),
				askedFile(`/agents/${id}/signed`, () => o.signed(id)),
			]);
		const root = dir("/", () => [
			this.listNode(),
			dir("/agents", () => o.agents().map((a) => agent(a.id))),
			dir("/board", () => [askFile("/board/events", (_fid, letter) => o.take(letter), 0o222 | 0o444)]),
		]);
		this.server = new Server({ attach: () => root, maxMsize: WIRE_MSIZE, limits: WIRE_LIMITS });
		this.look();
	}

	/** The list again and again, for as long as it is read. Each open file has a place of its own in it. */
	private listNode(): Node {
		/** The list it reads now, which every reader shares, and how much of it is read. */
		interface Place {
			list?: Buffer;
			at: number;
		}
		return {
			name: "ndb",
			qid: { type: QTFILE, vers: 0, path: qidPath("/ndb") },
			mode: 0o444,
			open: (fid: Fid) => {
				fid.aux = { at: 0 } satisfies Place;
				// Whoever begins to read gets the agents as they are now.
				this.look();
			},
			read: async (fid, _offset, count, signal) => {
				const p = fid.aux as Place;
				if (!p.list || p.at >= p.list.length) {
					// What changed since this file's last list is given at once. Otherwise the read waits, and
					// look() hands it the next list.
					p.list = p.list !== this.list ? this.list : await this.next.wait(signal);
					p.at = 0;
				}
				const part = p.list.subarray(p.at, p.at + count);
				p.at += part.length;
				return part;
			},
		};
	}

	/** Look at the agents again, and hand the list to the reads that wait when it changed or has stood long enough. */
	look(now = Date.now()): void {
		const list = Buffer.from(listText(this.o.agents()));
		const same = list.equals(this.list);
		if (same && now - this.given < this.o.againMs) return;
		if (!same) this.list = list;
		this.given = now;
		this.next.signalAll(this.list);
	}

	close(): Promise<void> {
		return this.server.close();
	}
}
