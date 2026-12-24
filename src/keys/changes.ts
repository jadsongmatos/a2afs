// Agents that changed their key. When the user gives an agent a new key (/swarm new-key), the old one
// signs a statement that names the new one, and then it is gone: nothing signs with it any more. The
// statement is kept in <Pi's agent folder>/ndb/keys, one line for each, which only the user's own
// programs write:
//
//	was=3bf0c63f… pubkey=79be667e… changed=2026-12-23T10:15:00Z sig=5c83… name=worker-1
//
//	was=      the old key, which signed it
//	pubkey=   the new one
//	changed=  when, by the clock of whoever signed it
//	name=     whose keys they are, by the name it has here, and sys= the computer of another one's agent
//
// It is a Nostr event of a kind of its own (../identity.ts, KEY_KIND), with one tag, ["p", <new key>], and no
// text. The line has all of it, so whoever reads it makes the event again and checks the signature. A line
// that does not check says nothing, and neither does one whose signer the user has revoked (revoked.ts),
// whenever it was signed: whoever stole a key could sign such a statement with it.
//
// Whoever knew the old key then knows the new one. An agent's contacts go on (../contacts.ts), a message
// that waited in a mailbox is still from its author (../mail/maildir.ts), and an agent of another computer
// keeps its name here (../remote/names.ts). They all ask here which key an agent has now.
import {
	appendFileSync,
	type BigIntStats,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	eventId,
	KEY_KIND,
	type NostrEvent,
	replaceKey,
	type Signer,
	SKEW_S,
	signerOf,
	verifyEvent,
} from "../identity.ts";
import { attrValue, type Entry, formatEntry, type Pair, parseNdb } from "../ndb.ts";
import { agentDir } from "../registry.ts";
import { changesPath, isoTime, RevokedKeys } from "./revoked.ts";

/** What an old key signed: that its agent has a new one. */
export interface KeyChange {
	/** The old key, and the new one. */
	was: string;
	pubkey: string;
	/** When, an ISO time to the second, as its signer has it. */
	at: string;
	/** The old key's signature of the event. */
	sig: string;
	/** Whose keys they are, by the name it has here, and its computer's name, if it is another one's. */
	name?: string;
	sys?: string;
}

const KEY = /^[0-9a-f]{64}$/;
const SECOND = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

const eventOf = ({ was, pubkey, at, sig }: KeyChange): NostrEvent => {
	const e = { pubkey: was, created_at: Date.parse(at) / 1000, kind: KEY_KIND, tags: [["p", pubkey]], content: "" };
	return { id: eventId(e), ...e, sig };
};

/** Have the old key say that `pubkey` is its agent's from now on. */
export function signChange(old: Signer, pubkey: string, now = Date.now()): KeyChange {
	const at = isoTime(now);
	const t = { created_at: Date.parse(at) / 1000, kind: KEY_KIND, tags: [["p", pubkey]], content: "" };
	return { was: old.pubkey, pubkey, at, sig: old.sign(t).sig };
}

/** Why a statement says nothing, or undefined when the old key did sign it. */
export function changeProblem(c: KeyChange, now = Date.now()): string | undefined {
	if (!KEY.test(c.was) || !KEY.test(c.pubkey)) return "it does not name two keys";
	if (c.was === c.pubkey) return "it names one key twice";
	if (!SECOND.test(c.at) || Number.isNaN(Date.parse(c.at))) return "it has no date";
	if (Date.parse(c.at) > now + SKEW_S * 1000) return "its date is still to come";
	return verifyEvent(eventOf(c));
}

/** The statement in an ndb entry, whatever it is worth, or undefined when the entry is none. */
export function changeFrom(e: Entry): KeyChange | undefined {
	const [was, pubkey, at, sig] = ["was", "pubkey", "changed", "sig"].map((a) => attrValue(e, a));
	if (!was || !pubkey || !at || !sig) return undefined;
	const [name, sys] = [attrValue(e, "name"), attrValue(e, "sys")];
	return { was, pubkey, at, sig, ...(name ? { name } : {}), ...(sys ? { sys } : {}) };
}

/** A statement as one line of ndb. */
export function changeText(c: KeyChange): string {
	const line: Pair[] = [
		{ attr: "was", val: c.was },
		{ attr: "pubkey", val: c.pubkey },
		{ attr: "changed", val: c.at },
		{ attr: "sig", val: c.sig },
		...(c.name ? [{ attr: "name", val: c.name }] : []),
		...(c.sys ? [{ attr: "sys", val: c.sys }] : []),
	];
	return formatEntry([line]);
}

const files = new Map<string, KeyChanges>();

export class KeyChanges {
	private stamp: string | undefined;
	/** The statements that check, by the key that signed each: the first one of a key is the one that counts. */
	private byOld = new Map<string, KeyChange>();
	private byNew = new Map<string, KeyChange>();
	/** The lines whose signature was checked, and is good: that takes a while, and the file is read again and again. */
	private good = new Set<string>();
	private readonly revoked: RevokedKeys;

	private constructor(readonly path: string) {
		this.revoked = RevokedKeys.at(join(dirname(path), "revoked"));
	}

	/** Those of the file at `path`: one object for each file, which all of this process asks. */
	static at(path: string): KeyChanges {
		const changes = files.get(path) ?? new KeyChanges(path);
		files.set(path, changes);
		return changes;
	}

	/** Those of Pi's agent folder. */
	static forAgentDir(dir: string): KeyChanges {
		return KeyChanges.at(changesPath(dir));
	}

	/** Those that are in one folder with another of the host's files, such as its registry. */
	static beside(file: string): KeyChanges {
		return KeyChanges.at(join(dirname(file), "keys"));
	}

	private text(): string {
		try {
			return readFileSync(this.path, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
			throw err;
		}
	}

	/** Read the file again if it has changed. One that cannot be read says nothing: every key is then its own agent's. */
	private look(): void {
		let stamp = "";
		try {
			const s: BigIntStats | undefined = statSync(this.path, { bigint: true, throwIfNoEntry: false });
			stamp = s ? `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : "";
		} catch {
			// The folder cannot be read: neither can the file.
		}
		if (stamp === this.stamp) return;
		this.stamp = stamp;
		this.byOld = new Map();
		this.byNew = new Map();
		let text = "";
		try {
			text = this.text();
		} catch {
			return;
		}
		for (const e of parseNdb(text)) {
			const c = changeFrom(e);
			if (!c || this.byOld.has(c.was) || !this.checks(c)) continue;
			this.byOld.set(c.was, c);
			this.byNew.set(c.pubkey, c);
		}
	}

	private checks({ was, pubkey, at, sig }: KeyChange): boolean {
		const line = `${was} ${pubkey} ${at} ${sig}`;
		if (!this.good.has(line) && !changeProblem({ was, pubkey, at, sig })) this.good.add(line);
		return this.good.has(line);
	}

	/** What the holder of a key said of its next one, if it did, and the user has not revoked it. */
	private after(pubkey: string): KeyChange | undefined {
		const c = this.byOld.get(pubkey);
		return c && !this.revoked.why(c.was) ? c : undefined;
	}

	/** The key that an agent has now, from one that it has or had: the last that its keys name, one after the other. */
	latest(pubkey: string): string {
		this.look();
		const seen = new Set<string>();
		let key = pubkey;
		for (let c = this.after(key); c && !seen.has(c.pubkey); c = this.after(key)) {
			seen.add(key);
			key = c.pubkey;
		}
		return key;
	}

	/** The statements that lead to a key, the newest first, and no more than `most`. */
	to(pubkey: string, most = 8): KeyChange[] {
		this.look();
		const out: KeyChange[] = [];
		for (let c = this.byNew.get(pubkey); c && out.length < most; c = this.byNew.get(c.was)) {
			if (this.after(c.was) !== c || out.includes(c)) break;
			out.push(c);
		}
		return out;
	}

	/** Whose key it was, by the name here, if its agent has another by now. */
	nameOf(was: string): string | undefined {
		this.look();
		return this.byOld.get(was)?.name;
	}

	/** How many statements are kept of the agents of a computer. */
	countOf(sys: string): number {
		this.look();
		return [...this.byOld.values()].filter((c) => c.sys === sys).length;
	}

	/** Whether a statement of a key is kept: the first one stands, whatever the key signs later. */
	has(was: string): boolean {
		this.look();
		return this.byOld.has(was);
	}

	/** Keep a statement. It takes the place of what its key had signed before, if that is here. */
	keep(c: KeyChange): void {
		const bad = changeProblem(c);
		if (bad) throw new Error(`the old key does not vouch for the new one: ${bad}`);
		this.drop(c.was);
		mkdirSync(dirname(this.path), { recursive: true });
		const text = this.text();
		appendFileSync(this.path, `${text && !text.endsWith("\n") ? "\n" : ""}${changeText(c)}`, { mode: 0o600 });
	}

	/** Take out the statement of a key, if there is one. */
	drop(was: string): void {
		const lines = this.text().split("\n");
		const kept = lines.filter((l) => !l.startsWith(`was=${was} `));
		if (kept.length === lines.length) return;
		const tmp = `${this.path}.${process.pid}`;
		writeFileSync(tmp, kept.join("\n"), { mode: 0o600 });
		renameSync(tmp, this.path);
	}
}

/**
 * Give an agent a new key, at the user's word. The old one signs that the new one is its agent's too, unless
 * the user has revoked it (`vouched`): nobody would believe that, so to the others the agent is then one
 * that they do not know.
 */
export function giveKey(
	id: string,
	env: NodeJS.ProcessEnv = process.env,
	now = Date.now(),
): { was: string; pubkey: string; vouched: boolean } {
	const dir = agentDir(env);
	const changes = KeyChanges.forAgentDir(dir);
	const was = signerOf(id, env).pubkey;
	const vouched = !RevokedKeys.forAgentDir(dir).why(was);
	try {
		const pubkey = replaceKey(id, env, (old, next) => {
			if (vouched) changes.keep({ ...signChange(old, next, now), name: id });
		});
		return { was, pubkey, vouched };
	} catch (err) {
		// It has the old key still, which must not speak of one that nobody has.
		if (vouched && signerOf(id, env).pubkey === was) changes.drop(was);
		throw err;
	}
}

/** The key that an agent has now, from one that it has or had. */
export const latestKey = (pubkey: string, env: NodeJS.ProcessEnv = process.env): string =>
	KeyChanges.forAgentDir(agentDir(env)).latest(pubkey);

/**
 * What the user's files say of a key, for contacts/<name> in a run's files, from which whois has it: when its
 * agent got it in the place of another, and when the user revoked it.
 */
export function aboutKey(pubkey: string, env: NodeJS.ProcessEnv = process.env): Pair[] {
	const dir = agentDir(env);
	const [change] = KeyChanges.forAgentDir(dir).to(pubkey, 1);
	const gone = RevokedKeys.forAgentDir(dir).of(pubkey);
	return [
		...(change ? [{ attr: CHANGED, val: change.at }] : []),
		...(gone ? [{ attr: REVOKED, val: gone.at || "yes" }] : []),
	];
}
/** The attributes that say so there: a time, or "yes" when it is not known when. */
export const CHANGED = "changed";
export const REVOKED = "revoked";
