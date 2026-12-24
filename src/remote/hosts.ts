// The other computers this user accepts: <Pi's agent folder>/ndb/hosts, which only the user writes. No
// project, agent, card or DNS answer can add to it. swarmfs adds one kind of entry, and only when the
// user has said yes to it on their screen: a computer whose agent another one introduced (acceptHost).
// It is ndb, one entry per computer, and an entry of its own for where this one listens, if it does:
//
//	listen=tcp!192.168.1.5!5640
//
//	sys=lab pubkey=3bf0c63f… addr=tcp!lab.example.org!5640
//		offer=*
//
//	sys=     the name the user gives that computer here
//	pubkey=  its user's public key: the computer that has that key is the one, wherever it answers
//	addr=    where to dial it, and more than one if need be; without it, that computer dials this one
//	offer=   which agents of this host it may use: an id, more than one if need be, or * for every
//	         agent but the coordinator, which is the user's own session. Without it, none.
//
// Other entries, such as `dom=lab.example.org ip=192.168.1.9`, only say what an address means
// (resolve.ts). Without this file nothing here listens, dials or makes a key.
import { appendFileSync, mkdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { isAgentId } from "../a2a.ts";
import { onDay, RevokedKeys } from "../keys/revoked.ts";
import { attrValue, attrValues, type Entry, formatEntry, parseNdb } from "../ndb.ts";
import { AUTHORS } from "../plan.ts";

/** The file, in Pi's agent folder. */
export const hostsPath = (agentDir: string): string => join(agentDir, "ndb", "hosts");

/** Beside it, the names that the other computers' agents have here (names.ts). */
export const namesPath = (agentDir: string): string => join(agentDir, "ndb", "names");

/** The longest sys=: an agent's name may end in it (names.ts), within an agent name's 32 characters. */
export const SYS_MAX = 16;

export interface Host {
	sys: string;
	pubkey: string;
	addrs: string[];
	offer: string[];
}

export interface Hosts {
	/** Where this computer listens; undefined when it does not. */
	listen?: string;
	hosts: Host[];
	/** What is wrong with the file, each for the user to fix. An entry with a problem is not used. */
	problems: string[];
	/** Every entry, for what they say of addresses. */
	entries: Entry[];
}

/** tcp!<host>!<port>, or undefined when `dial` is something else. */
function tcp(dial: string): { host: string; port: number } | undefined {
	const m = /^tcp!([^!\s]+)!(\d{1,5})$/.exec(dial);
	return m && Number(m[2]) <= 65535 ? { host: m[1]!, port: Number(m[2]) } : undefined;
}

/** Whether `ip` means every address of the computer, in any of its spellings: ::, 0::0, ::ffff:0.0.0.0… */
const everyAddress = (ip: string): boolean => !/[1-9a-f]/i.test(ip.replace(/%.*$/, "").replace(/^[0:]*:ffff:/i, ""));

/** Whether `addr` says where one computer listens: `tcp!<ip>!<port>`, with an IP address of its own. */
export function isPlace(addr: string): boolean {
	const at = tcp(addr);
	return at !== undefined && at.port > 0 && isIP(at.host) !== 0 && !everyAddress(at.host);
}

/** Whether an address means this computer to whoever dials it: 127.0.0.1, ::1 and the like. */
export const onlyHere = (addr: string): boolean => /^(127\.|::1$|::ffff:127\.)/i.test(tcp(addr)?.host ?? "");

/** What the text of a hosts file says, for the computer whose user has the key `self`. */
export function parseHosts(text: string, self?: string): Hosts {
	const out: Hosts = { hosts: [], problems: [], entries: parseNdb(text) };
	const bad = (why: string) => out.problems.push(why);
	if (text && !text.endsWith("\n")) bad("the last line has no line break at its end, so it is not read: add one");
	for (const e of out.entries) {
		const listens = attrValues(e, "listen");
		const pubkey = attrValue(e, "pubkey")?.toLowerCase();
		const sys = attrValue(e, "sys");
		if (listens.length) {
			const at = listens.length === 1 ? tcp(listens[0]!) : undefined;
			if (pubkey) bad("listen= is for this computer: put it in an entry of its own, with no pubkey=");
			else if (out.listen || listens.length > 1) bad("listen= is given twice: this computer listens in one place");
			else if (!at || !isIP(at.host) || everyAddress(at.host))
				bad(
					`listen=${listens[0]} must be tcp!<ip>!<port>, with one IP address of this computer: not a name, and not every address`,
				);
			else out.listen = listens[0]!;
			continue;
		}
		const who = sys ? `sys=${sys}` : `pubkey=${pubkey}`;
		if (pubkey === undefined) {
			if (attrValue(e, "offer") !== undefined || attrValue(e, "addr") !== undefined)
				bad(`${who} has no pubkey=: its user's /swarm hosts shows it`);
			continue;
		}
		const addrs = attrValues(e, "addr");
		const offer = attrValues(e, "offer").filter(Boolean);
		const wrongAddr = addrs.find((a) => !tcp(a) || tcp(a)?.port === 0);
		const wrongOffer = offer.find((o) => o !== "*" && !isAgentId(o));
		if (!sys || !isAgentId(sys) || sys.length > SYS_MAX)
			bad(
				`the entry of pubkey=${pubkey.slice(0, 8)}… needs sys=, a name for that computer: lowercase letters, digits and inner hyphens, at most ${SYS_MAX}`,
			);
		else if (!/^[0-9a-f]{64}$/.test(pubkey)) bad(`${who}: pubkey= must be 64 hex digits`);
		else if (pubkey === self) bad(`${who} has this computer's own key: each computer needs a key of its own`);
		else if (out.hosts.some((h) => h.sys === sys)) bad(`${who} is given twice: only the first is used`);
		else if (out.hosts.some((h) => h.pubkey === pubkey))
			bad(`${who} has the key of another entry: only the first is used`);
		else if (wrongAddr !== undefined) bad(`${who}: addr=${wrongAddr} must be tcp!<name or ip>!<port>`);
		else if (wrongOffer !== undefined) bad(`${who}: offer=${wrongOffer} must be * or an agent's name`);
		else out.hosts.push({ sys, pubkey, addrs, offer });
	}
	return out;
}

/**
 * Whether `host` may use this host's agent `a`. The agent of the user's own Pi session, whether it
 * coordinates its run or not, is not what `*` means: only its name offers it.
 */
export const offers = (host: Pick<Host, "offer">, a: { id: string; session?: boolean }): boolean =>
	host.offer.includes(a.id) || (host.offer.includes("*") && !a.session && !AUTHORS.has(a.id));

/** The text of the hosts file at `path`, if there is one, or why the file is not used at all. */
function textOf(path: string): { text?: string; bad?: string } {
	let st: Stats | undefined;
	let text: string;
	try {
		st = statSync(path, { throwIfNoEntry: false });
		if (!st) return {};
		text = readFileSync(path, "utf8");
	} catch (err) {
		return { bad: `cannot read it: ${(err as Error).message}` };
	}
	const uid = process.getuid?.();
	if (st.mode & 0o022 || (uid !== undefined && st.uid !== uid && st.uid !== 0))
		return { bad: "another user could write it, so nothing in it is used: make it yours alone, chmod go-w" };
	return { text };
}

/** The keys that the user has revoked, in the file next to the hosts file at `path`. */
const revokedBeside = (path: string): RevokedKeys => RevokedKeys.at(join(dirname(path), "revoked"));

/**
 * The hosts file at `path` now, or undefined when there is none. A file that another user could
 * write is not used at all: whoever writes it says whom this computer trusts. Nor is an entry whose
 * key the user has revoked, and nothing in it once that is this computer's own.
 */
export function readHosts(path: string, self?: string): Hosts | undefined {
	const { text, bad } = textOf(path);
	if (bad) return { hosts: [], problems: [bad], entries: [] };
	if (text === undefined) return undefined;
	const all = parseHosts(text, self);
	const revoked = revokedBeside(path);
	const own = self ? revoked.of(self) : undefined;
	const none =
		revoked.unread ??
		(own &&
			`this computer's own key was revoked${onDay(own.at)}, so it connects with no other: /swarm new-key user makes a new one`);
	if (none) return { hosts: [], problems: [...all.problems, none], entries: all.entries };
	const hosts = all.hosts.filter((h) => {
		const r = revoked.of(h.pubkey);
		if (r)
			all.problems.push(
				`sys=${h.sys} is not accepted: its key was revoked${onDay(r.at)}. Put the new key of its user in its entry, or take the entry out`,
			);
		return !r;
	});
	return { ...all, hosts };
}

/** What is wrong with `sys` as the name of one more computer beside `hosts`, if anything. */
export function sysProblem(sys: string, hosts: readonly Host[] = []): string | undefined {
	if (!isAgentId(sys) || sys.length > SYS_MAX)
		return `a computer's name has lowercase letters, digits and inner hyphens, at most ${SYS_MAX}`;
	return hosts.some((h) => h.sys === sys) ? `there is a computer called ${sys} already` : undefined;
}

/**
 * Add a computer to the hosts file at `path`, when the user has said yes to it on their screen
 * (../controller/introductions.ts). It is the entry that they would write themselves, at the end of the
 * file, with `note` above it, and without offer=: the computer may use nothing here. Nothing else in the
 * file changes, and a computer that is in it already keeps its entry. Returns the name that it has.
 * Throws, with nothing written, when the entry would not count.
 */
export function acceptHost(
	path: string,
	{ sys, pubkey, addr }: { sys: string; pubkey: string; addr?: string },
	note: string,
	self?: string,
): string {
	const { text = "", bad } = textOf(path);
	if (bad) throw new Error(`${path}: ${bad}`);
	const why = revokedBeside(path).why(pubkey);
	if (why) throw new Error(why);
	const { hosts } = parseHosts(text, self);
	const had = hosts.find((h) => h.pubkey === pubkey);
	if (had) return had.sys;
	const wrong = sysProblem(sys, hosts);
	if (wrong) throw new Error(wrong);
	// The user may be half way through writing that line.
	if (text && !text.endsWith("\n")) throw new Error(`the last line of ${path} has no line break at its end: add one`);
	const pairs = [
		{ attr: "sys", val: sys },
		{ attr: "pubkey", val: pubkey },
		...(addr ? [{ attr: "addr", val: addr }] : []),
	];
	const added = `${text ? "\n" : ""}# ${note.replace(/\s+/g, " ")}\n${formatEntry([pairs])}`;
	const then = parseHosts(text + added, self);
	if (!then.hosts.some((h) => h.pubkey === pubkey)) throw new Error(`${then.problems.at(-1) ?? "it is no entry"}`);
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, added, { mode: 0o600 });
	return sys;
}
