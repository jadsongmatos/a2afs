// The keys that the user does not believe any more: <Pi's agent folder>/ndb/revoked, next to the hosts
// file (../remote/hosts.ts) and, like it, the user's alone. /swarm revoke adds an entry, one per key:
//
//	pubkey=3bf0c63f… revoked=2026-12-23T10:15:00Z name=worker-1
//	pubkey=79be667e… revoked=2026-12-23T10:20:00Z sys=lab
//
//	pubkey=   the key
//	revoked=  when the user said so
//	name=     whose it was: an agent, by its name here, or user or system
//	sys=      or the computer whose user had it, by its name in the hosts file
//
// From then on nothing signed with that key counts on this host: no board takes a post or a letter by it,
// no connection proves anything with it, and its agent is not listed as up. Posts that a board has stay
// there. The date is the user's, and says only when they did it: whoever stole a key can write any date, so
// what it signed "before" counts for nothing either, wherever it is still to be checked.
//
// Whoever asks reads the file again once it has changed. So a run that is going, in any Pi of this host,
// follows it without a restart, and so it does when the user edits the file by hand. An entry counts as
// soon as its key is whole, whatever else is missing in it, even the line break at the end. When the file
// is there and cannot be read, nobody knows which keys are good, and none is believed until it can be.
import { appendFileSync, type BigIntStats, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { attrValue, attrValues, formatEntry, parseNdb } from "../ndb.ts";
import { USER } from "../types.ts";

/** The file, in Pi's agent folder. */
export const revokedPath = (agentDir: string): string => join(agentDir, "ndb", "revoked");

/** Beside it, what the old keys of agents that have a new one signed (changes.ts). */
export const changesPath = (agentDir: string): string => join(agentDir, "ndb", "keys");

/**
 * Why nothing that is signed with this key counts here, or undefined when it may count: a clause, for a
 * sentence that says what is refused. `user` is who the user is to its reader, "the user" if not given.
 */
export type Refused = (pubkey: string, user?: string) => string | undefined;

/** The user, for a reader of another board, whose user may be someone else; and for the user. */
export const USER_THERE = "the user there";
export const YOU = "you";

/** A key that the user has revoked. */
export interface Revoked {
	pubkey: string;
	/** When they did it, an ISO time; "" when the entry does not say. */
	at: string;
	/** Whose key it was, by the name that one had here; and for the user of another computer, the computer's. */
	name?: string;
	sys?: string;
}

const KEY = /^[0-9a-f]{64}$/;

/** A day in words, from an ISO date or time: 22 December 2026. Text that is no date comes back as it is. */
export function inWords(on: string): string {
	const at = new Date(/^\d{4}-\d\d-\d\d$/.test(on) ? `${on}T00:00:00Z` : on);
	const words = { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" } as const;
	return Number.isNaN(at.getTime()) ? on : at.toLocaleDateString("en-GB", words);
}

/** " on 22 December 2026", or nothing when it is not known when. */
export const onDay = (at: string): string => (at ? ` on ${inWords(at)}` : "");

/** A revoked key, by its owner where the entry names one: agents and the user see names, not keys. */
const whose = ({ name, sys }: Revoked, user: string): string =>
	name === USER && user === YOU
		? "your own key"
		: name
			? `the key of @${name}`
			: sys
				? `the key of the computer ${sys}`
				: "this key";

/** A time as the files about keys have it: to the second, in UTC. */
export const isoTime = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/** What the text of the file says: the keys, and what is wrong with it, for the user to put right. */
export function parseRevoked(text: string): { keys: Map<string, Revoked>; problems: string[] } {
	const keys = new Map<string, Revoked>();
	const problems: string[] = [];
	// A last line without its line break counts: an editor may leave it out, and a key counts once it is whole.
	for (const e of parseNdb(text.endsWith("\n") ? text : `${text}\n`)) {
		const named = attrValues(e, "pubkey");
		if (!named.length) problems.push(`an entry has no pubkey=, so it revokes nothing: ${e[0]![0]!.attr}=…`);
		for (const given of named) {
			const pubkey = given.toLowerCase();
			const [name, sys] = [attrValue(e, "name"), attrValue(e, "sys")];
			if (!KEY.test(pubkey)) problems.push(`pubkey=${given.slice(0, 16)}… is not 64 hex digits, so it revokes nothing`);
			else if (!keys.has(pubkey))
				keys.set(pubkey, {
					pubkey,
					at: attrValue(e, "revoked") ?? "",
					...(name ? { name } : {}),
					...(sys ? { sys } : {}),
				});
		}
	}
	return { keys, problems };
}

const files = new Map<string, RevokedKeys>();

export class RevokedKeys {
	private stamp: string | undefined;
	private now = parseRevoked("");
	/** Why the file cannot be read, while it cannot. */
	private bad: string | undefined;

	private constructor(readonly path: string) {}

	/** Those of the file at `path`: one object for each file, which all of this process asks. */
	static at(path: string): RevokedKeys {
		const keys = files.get(path) ?? new RevokedKeys(path);
		files.set(path, keys);
		return keys;
	}

	/** Those of Pi's agent folder. */
	static forAgentDir(dir: string): RevokedKeys {
		return RevokedKeys.at(revokedPath(dir));
	}

	/** Read the file again if it has changed. */
	private look(): void {
		try {
			const s: BigIntStats | undefined = statSync(this.path, { bigint: true, throwIfNoEntry: false });
			const stamp = s ? `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : "";
			if (stamp !== this.stamp) this.now = parseRevoked(s ? readFileSync(this.path, "utf8") : "");
			this.stamp = stamp;
			this.bad = undefined;
		} catch (err) {
			this.stamp = undefined;
			this.bad = `cannot read ${this.path}, which says which keys are revoked: ${(err as Error).message}`;
		}
	}

	/** Every key in the file, in its order. */
	list(): Revoked[] {
		this.look();
		return [...this.now.keys.values()];
	}

	/** What is wrong with the file, each for the user to put right. */
	problems(): string[] {
		this.look();
		return this.bad ? [this.bad] : this.now.problems;
	}

	/** The entry of a key that the user has revoked. */
	of(pubkey: string): Revoked | undefined {
		this.look();
		return this.now.keys.get(pubkey);
	}

	readonly why: Refused = (pubkey, user = "the user") => {
		const r = this.of(pubkey);
		return r ? `${user} revoked ${whose(r, user)}${onDay(r.at)}` : this.unread;
	};

	/** Why no key is believed now, while the file is there and cannot be read. */
	get unread(): string | undefined {
		this.look();
		return this.bad && `no key is believed now: ${this.bad}`;
	}

	/** Revoke a key now, at the user's word, and say whose it was. One that is revoked already keeps its entry. */
	add(pubkey: string, of: Pick<Revoked, "name" | "sys"> = {}, now = Date.now()): Revoked {
		if (!KEY.test(pubkey)) throw new Error("a public key is 64 lowercase hex digits");
		const had = this.of(pubkey);
		if (this.bad) throw new Error(this.bad);
		if (had) return had;
		const r: Revoked = { pubkey, at: isoTime(now), ...of };
		mkdirSync(dirname(this.path), { recursive: true });
		// The user may be half way through a line of their own: this entry starts a new one.
		const text = this.stamp ? readFileSync(this.path, "utf8") : "";
		const line = [
			{ attr: "pubkey", val: r.pubkey },
			{ attr: "revoked", val: r.at },
			...(r.name ? [{ attr: "name", val: r.name }] : []),
			...(r.sys ? [{ attr: "sys", val: r.sys }] : []),
		];
		appendFileSync(this.path, `${text && !text.endsWith("\n") ? "\n" : ""}${formatEntry([line])}`, { mode: 0o600 });
		return r;
	}
}
