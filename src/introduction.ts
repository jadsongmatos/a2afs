// Signed cards: an agent's card (card.ts) that the agent signed itself. A card says whose key is whose,
// and whoever serves it could have changed it; one that is signed can come through anyone's hands and
// still be checked. So a post that introduces an agent to another carries that agent's signed card.
//
// It is a Nostr event of a kind of its own (identity.ts, CARD_KIND). Its content is the card's ndb entry,
// where a line that says which computer the agent is on stands in for the addresses it has there:
//
//	agent=tester name=tester version=0.1.0 pubkey=3bf0c63f…
//		description="The worker of a swarmfs team: run the tests on macOS"
//		skill=worker name=worker description="run the tests on macOS" tag=swarmfs tag=worker
//		computer=79be667e… addr=tcp!192.168.1.5!5640
//
//	computer=  the public key of that computer's user, by which another user accepts it (remote/hosts.ts)
//	addr=      where it listens, if it does and another computer could reach it there
//
// So whoever passes a card on can name neither another key nor another computer. A signed card is no
// more than that: it says who the agent is, and gives it no trust and no rights.
//
// Each agent's own process signs its card and keeps it in the run's files, agents/<id>/signed
// (board/files.ts). Agents see names: no tool shows them a card's signature, or asks them for one.
import type { AgentCard } from "./a2a.ts";
import { cardFromNdb, travelling } from "./card.ts";
import type { Introduced } from "./contacts.ts";
import {
	CARD_KIND,
	cleanText,
	isEvent,
	type NostrEvent,
	publicKeyOf,
	type Signer,
	SKEW_S,
	verifyEvent,
} from "./identity.ts";
import type { Refused } from "./keys/revoked.ts";
import { type Entry, formatEntry, parseNdb } from "./ndb.ts";
import { agentDir } from "./registry.ts";
import { hostsPath, isPlace, onlyHere, readHosts } from "./remote/hosts.ts";
import { type BoardEntry, USER } from "./types.ts";

/** The most bytes of a signed card: a post carries it whole. */
export const SIGNED_MAX = 8 * 1024;
/** The most bytes of the ndb entry in it: JSON may write some characters as two, and the event adds its own fields. */
const ENTRY_MAX = 4 * 1024;

const KEY = /^[0-9a-f]{64}$/;
/** The authors every computer has, which are no agents and have no card. */
const NO_AGENT: readonly string[] = [USER, "system", "monitor"];

/** A computer, as the cards signed on it name it. */
export interface Computer {
	/** Its user's public key. */
	pubkey: string;
	/** Where it listens, `tcp!<ip>!<port>`, if another computer could reach it there. */
	addr?: string;
}

/** What a signed card says, once checkCard has checked it. */
export interface SignedCard {
	/** The agent's name on its own computer, and its key, which signed the card. */
	agent: string;
	pubkey: string;
	card: AgentCard;
	computer: Computer;
}

/** This computer, for the cards its agents sign; undefined before its user has a key. An address that means this computer only to itself is left out. */
export function thisComputer(env: NodeJS.ProcessEnv = process.env): Computer | undefined {
	const pubkey = publicKeyOf(USER, env);
	if (!pubkey) return undefined;
	const addr = readHosts(hostsPath(agentDir(env)), pubkey)?.listen;
	return addr && isPlace(addr) && !onlyHere(addr) ? { pubkey, addr } : { pubkey };
}

/** What an agent signs: its card, from the text of its `card` file, and its computer. Of a card that is too long, only who it is and what it says it does. */
export function cardContent(cardText: string, at: Computer): string {
	const card = travelling(parseNdb(cardText)[0] ?? []);
	const place = [{ attr: "computer", val: at.pubkey }, ...(at.addr ? [{ attr: "addr", val: at.addr }] : [])];
	const whole = formatEntry([...card, place]);
	return Buffer.byteLength(whole) <= ENTRY_MAX ? whole : formatEntry([...card.slice(0, 2), place]);
}

/** The signed card, as its file and an introduction have it: one line of JSON. */
export const signCard = (signer: Signer, content: string, now = Date.now()): string =>
	JSON.stringify(signer.sign({ kind: CARD_KIND, created_at: Math.floor(now / 1000), tags: [], content }));

/**
 * What a signed card says. Throws, with the reason, when it proves nothing: it is not signed by the key
 * that it names, or it is not a card as swarmfs writes one. This is the one place that says what counts.
 */
export function checkCard(text: string, now = Date.now()): SignedCard {
	const no = (why: string) => new Error(`the signed card does not check: ${why}`);
	if (Buffer.byteLength(text) > SIGNED_MAX) throw no(`it is over ${SIGNED_MAX} bytes`);
	let v: unknown;
	try {
		v = JSON.parse(text);
	} catch {
		v = undefined;
	}
	if (!isEvent(v) || v.kind !== CARD_KIND) throw no("it is no card that an agent signed");
	const bad = verifyEvent(v);
	if (bad) throw no(bad);
	if (v.created_at > now / 1000 + SKEW_S) throw no("its date is still to come");
	const [entry, ...more] = parseNdb(v.content);
	// Only the text that swarmfs writes for an entry: nothing in it that a reader would not see.
	if (!entry || more.length || cleanText(v.content) !== v.content || written(entry) !== v.content)
		throw no("it does not hold one card");
	const places = entry.filter((l) => l[0]?.attr === "computer");
	const [, addr] = places[0] ?? [];
	const computer = places[0]?.[0]?.val ?? "";
	if (places.length !== 1 || !KEY.test(computer) || places[0]!.length > 2) throw no("it does not name one computer");
	if (addr && (addr.attr !== "addr" || !isPlace(addr.val))) throw no("its computer's address is not tcp!<ip>!<port>");
	let named: ReturnType<typeof cardFromNdb>;
	try {
		named = cardFromNdb(entry.filter((l) => l !== places[0]));
	} catch (err) {
		throw no((err as Error).message);
	}
	const { id: agent, card } = named;
	if (NO_AGENT.includes(agent)) throw no(`${agent} is no agent`);
	if (card.pubkey !== v.pubkey) throw no("it names another key than the one that signed it");
	return { agent, pubkey: v.pubkey, card, computer: { pubkey: computer, ...(addr ? { addr: addr.val } : {}) } };
}

/** A post that introduces someone, on its way to a board: the name it gives, and that agent's signed card. */
interface Introducing {
	introduces?: string;
	card?: string;
}

/**
 * A draft with the signed card of the agent it introduces, if any, which `signed` gives: "" when there is
 * none, and then the board says why. The author's process adds it, since the author signs it with the post.
 */
export async function withCard<T extends Introducing>(draft: T, signed: (id: string) => Promise<string>): Promise<T> {
	const name = draft.introduces?.trim().replace(/^@/, "");
	if (!name) return draft;
	const card = await signed(name).catch((err) => {
		throw new Error(`Post not sent: @${name} cannot be introduced now, since ${(err as Error).message}`);
	});
	return { ...draft, introduces: name, ...(card.trim() ? { card: card.trim() } : {}) };
}

/**
 * Whom post `e` introduces to `reader`, for its contacts, or undefined: it is for those the post is to, or
 * for everyone when it is to no one. The run's own notice of an introduction speaks for the post that it
 * refs, `about`.
 */
export function introducedTo(reader: string, e: BoardEntry, about?: BoardEntry): Introduced | undefined {
	const by = e.from === "system" && about ? about : e;
	const card = e.nostr?.tags.find((t) => t[0] === "card")?.[1];
	if (!e.introduces || !card || !by.nostr || [by.from, e.introduces].includes(reader)) return undefined;
	if (e.to.length && !e.to.includes(reader)) return undefined;
	return { name: e.introduces, pubkey: checkCard(card).pubkey, by: by.from, bykey: by.nostr.pubkey, at: by.ts };
}

/** Why nobody can be introduced with a card, or undefined: the user has revoked its agent's key, or that of the user it names. */
const cardRefused = (of: SignedCard, refused?: Refused, user?: string): string | undefined => {
	const why = refused?.(of.pubkey, user) ?? refused?.(of.computer.pubkey, user);
	return why && `@${of.agent} cannot be introduced, since ${why}`;
};

/**
 * Why a signed post counts for nothing here, or undefined: the user has revoked its author's key, or one in
 * the card of the agent that it introduces. `user` is who they are to its reader (keys/revoked.ts).
 */
export function postRefused(
	e: Pick<NostrEvent, "pubkey" | "tags">,
	refused: Refused,
	user?: string,
): string | undefined {
	const card = e.tags.find((t) => t[0] === "card")?.[1];
	return refused(e.pubkey, user) ?? (card === undefined ? undefined : cardRefused(checkCard(card), refused, user));
}

/**
 * Throws unless the card in a draft shows who the agent it introduces is: one that this board knows by the
 * key `pubkey`, which counts here (`refused`).
 */
export function checkIntroduction(
	{ introduces, card }: Introducing,
	pubkey: string | undefined,
	refused?: Refused,
): void {
	const no = (why: string) => new Error(`Post not sent: ${why}`);
	if (!card)
		throw no(
			`@${introduces} has no signed card that shows who it is. It may have just started, or not be up any more.`,
		);
	let of: SignedCard;
	try {
		of = checkCard(card);
	} catch (err) {
		throw no(`it does not show who @${introduces} is: ${(err as Error).message}`);
	}
	if (of.pubkey !== pubkey) throw no(`it introduces @${introduces} with the card of another agent.`);
	const why = cardRefused(of, refused);
	if (why) throw no(`${why}.`);
}

/** An entry as swarmfs writes it, or undefined when it cannot be written. */
function written(entry: Entry): string | undefined {
	try {
		return formatEntry(entry);
	} catch {
		return undefined;
	}
}
