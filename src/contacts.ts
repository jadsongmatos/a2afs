// Each agent's contact list, in the style of Nostr's (NIP-02): the agents it has worked with, by
// key, with the name each had. An agent's own process keeps it in its own folder (home.ts),
// agents/<id>/contacts, an ndb file with one entry per key:
//
//	pubkey=298ba543… name=worker-1 first=2026-12-18 last=2026-12-19 runs=3 run=wordcount-20261219-140512-a3f9
//	pubkey=5a90c1d2… name=tester runs=0 introduced=2026-12-22 by=worker-1 bykey=298ba543…
//
// The second is one that another agent introduced to it (introduction.ts), on that day, and that it has
// not worked with yet. An introduction says who someone is, and gives no trust and no rights.
//
// The file has each key as the agent met it. An agent that changed its key is one contact all the same:
// its old keys lead to the one it has now (keys/changes.ts), whenever someone asks (asNow). So once the
// user revokes a key, what it had said of the next one, and whom it had introduced, count no more.
//
// An agent may be in the runs of several projects at once, with a process in each: one changes the file
// at a time (lock.ts), and what another reads meanwhile is whole.
//
// When a run starts, the agent's process adds the run's other authors (its teammates, the user and
// the system), and its whois tool answers who a name on the board is: who it is in the run, and
// whether the agent has worked with that key before, or knew another agent by that name. Agents
// never see a signature: the board checks every post against its author's key before anyone reads
// it, so a name on the board is who it says. The key is what tells two agents of one name apart.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeOf } from "./home.ts";
import { CHANGED, KeyChanges, REVOKED } from "./keys/changes.ts";
import { inWords, onDay, RevokedKeys } from "./keys/revoked.ts";
import { alone } from "./lock.ts";
import { attrValue, attrValues, type Entry, formatNdb, parseNdb } from "./ndb.ts";
import { shownPath } from "./paths.ts";
import { agentDir, type Registry } from "./registry.ts";

export const CONTACTS_FILE = "contacts";

/** One agent it has worked with, or that was introduced to it: by its key, the last one if it had others. */
export interface Contact {
	pubkey: string;
	/** The name it had, the last time. */
	name: string;
	/** The first and last days they worked in one run, YYYY-MM-DD; "" while they have not. */
	first: string;
	last: string;
	/** How many runs they shared, and the last one. */
	runs: number;
	run?: string;
	/** The first post that introduced it: its day, YYYY-MM-DD, and its author's name and key. */
	introduced?: { on: string; by: string; bykey: string };
	/**
	 * When it changed its key, an ISO time, if the agent knew it by another before; `met` says whether it
	 * has worked with the key it has now.
	 */
	changed?: { at: string; met: boolean };
	/** When the user revoked its key, an ISO time, or "" when it is not known when. */
	revoked?: string;
}

/** An agent that a post introduces to its reader: its name here and its key, who introduced it, and when. */
export interface Introduced {
	name: string;
	pubkey: string;
	by: string;
	bykey: string;
	at: number;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A key as people read it: its first 8 and last 6 hex digits. */
export const shortKey = (pubkey: string): string => `${pubkey.slice(0, 8)}…${pubkey.slice(-6)}`;

/** `id`'s contact list; empty when it has none or cannot read it. */
export const loadContacts = (id: string, env: NodeJS.ProcessEnv = process.env): Contact[] =>
	asNow(readFile(id, env), env);

/** The contacts that entries of the file stand for, as the user's files have the keys now: one for each agent. */
export function asNow(entries: readonly Contact[], env: NodeJS.ProcessEnv = process.env): Contact[] {
	const [changes, revoked] = [KeyChanges.forAgentDir(agentDir(env)), RevokedKeys.forAgentDir(agentDir(env))];
	const out = new Map<string, Contact>();
	for (const { introduced: shown, revoked: _, ...k } of entries) {
		// Nobody is introduced by a revoked key, nor known from that alone.
		const introduced = shown && !revoked.of(shown.bykey) ? shown : undefined;
		if (!k.runs && !introduced) continue;
		const pubkey = changes.latest(k.pubkey);
		const had = out.get(pubkey);
		const [at] = pubkey === k.pubkey ? [] : changes.to(pubkey, 1);
		const changed = at ? { at: at.at, met: false } : undefined;
		const gone = revoked.of(pubkey);
		const c: Contact = {
			...k,
			pubkey,
			...(introduced ? { introduced } : {}),
			...(changed ? { changed } : {}),
			...(gone ? { revoked: gone.at } : {}),
		};
		out.set(pubkey, had ? together(had, c) : c);
	}
	return [...out.values()];
}

/** Two entries of one agent, which had a key in each. */
function together(a: Contact, b: Contact): Contact {
	const [old, last] = b.last >= a.last ? [a, b] : [b, a];
	const first = [a.first, b.first].filter(Boolean).sort()[0] ?? "";
	const [introduced] = [a.introduced, b.introduced]
		.filter((i) => i !== undefined)
		.sort((x, y) => (x.on < y.on ? -1 : 1));
	const changed = a.changed ?? b.changed;
	const met = [a, b].some((c) => c.runs > 0 && (!c.changed || c.changed.met));
	return {
		...old,
		...last,
		first,
		runs: a.runs + b.runs,
		...(introduced ? { introduced } : {}),
		...(changed ? { changed: { ...changed, met } } : {}),
	};
}

/** `id`'s contacts as its file has them, one entry for each key; empty when it has none or cannot read it. */
function readFile(id: string, env: NodeJS.ProcessEnv): Contact[] {
	const file = join(homeOf(id, env), CONTACTS_FILE);
	if (!existsSync(file)) return [];
	try {
		return parseNdb(readFileSync(file, "utf8")).flatMap((entry) => {
			const v = (attr: string) => entry.flat().find((p) => p.attr === attr)?.val;
			const pubkey = v("pubkey");
			const name = v("name");
			if (!pubkey || !name) return [];
			const runs = Number(v("runs") ?? "1");
			const run = v("run");
			const [on, by, bykey] = [v("introduced"), v("by"), v("bykey")];
			const introduced = on && by && bykey ? { on, by, bykey } : undefined;
			return [
				{
					pubkey,
					name,
					first: v("first") ?? "",
					last: v("last") ?? "",
					runs: Number.isSafeInteger(runs) && runs > 0 ? runs : introduced ? 0 : 1,
					...(run ? { run } : {}),
					...(introduced ? { introduced } : {}),
				},
			];
		});
	} catch {
		return [];
	}
}

const contactNdb = (c: Contact) => [
	[
		{ attr: "pubkey", val: c.pubkey },
		{ attr: "name", val: c.name },
		...(c.runs
			? [
					{ attr: "first", val: c.first },
					{ attr: "last", val: c.last },
				]
			: []),
		{ attr: "runs", val: String(c.runs) },
		...(c.run ? [{ attr: "run", val: c.run }] : []),
		...(c.introduced
			? [
					{ attr: "introduced", val: c.introduced.on },
					{ attr: "by", val: c.introduced.by },
					{ attr: "bykey", val: c.introduced.bykey },
				]
			: []),
	],
];

/** Change `id`'s contacts, which `next` gives from those that the file has, or leaves alone. Returns those it had. */
function change(
	id: string,
	env: NodeJS.ProcessEnv,
	next: (had: Contact[]) => Iterable<Contact> | undefined,
): Contact[] {
	const file = join(homeOf(id, env), CONTACTS_FILE);
	return alone(file, () => {
		const had = readFile(id, env);
		const now = next(had);
		if (now) {
			writeFileSync(`${file}.new`, formatNdb([...now].map(contactNdb)));
			renameSync(`${file}.new`, file);
		}
		return had;
	});
}

/**
 * Add the authors of run `runId` (name and key) to `id`'s contacts, and return the file's entries as they
 * were before, one for each key (asNow). Only a process of `id`'s own calls this: the file is in its own
 * folder. A run met again (the same run id) is not counted twice.
 */
export function meetTeam(
	id: string,
	runId: string,
	people: Iterable<[name: string, pubkey: string]>,
	env: NodeJS.ProcessEnv = process.env,
	now = Date.now(),
): Contact[] {
	return change(id, env, (had) => {
		const next = new Map(had.map((c) => [c.pubkey, { ...c }]));
		const today = day(now);
		// A member has a second name too, for what it writes from another run (board/outside.ts): the first one counts.
		const met = new Set([...people].flatMap(([name, pubkey]) => (name === id ? [pubkey] : [])));
		for (const [name, pubkey] of people) {
			if (met.has(pubkey)) continue;
			met.add(pubkey);
			const c = next.get(pubkey);
			if (!c) next.set(pubkey, { pubkey, name, first: today, last: today, runs: 1, run: runId });
			else if (c.run !== runId)
				Object.assign(c, { name, first: c.first || today, last: today, runs: c.runs + 1, run: runId });
			else c.name = name;
		}
		return next.values();
	});
}

/**
 * Keep in `id`'s contacts who was introduced to it, by whom and when, as its own process has just read it
 * on the board. The first introduction of a key stands. Nobody is introduced by a key that the user has
 * revoked, or with one.
 */
export function keepIntroduced(id: string, all: readonly Introduced[], env: NodeJS.ProcessEnv = process.env): void {
	const { why } = RevokedKeys.forAgentDir(agentDir(env));
	const good = all.filter((i) => !why(i.pubkey) && !why(i.bykey));
	if (!good.length) return;
	change(id, env, (had) => {
		const contacts = new Map(had.map((c) => [c.pubkey, c]));
		const fresh = good.filter((i) => !contacts.get(i.pubkey)?.introduced);
		for (const { name, pubkey, by, bykey, at } of fresh) {
			const c = contacts.get(pubkey) ?? { pubkey, name, first: "", last: "", runs: 0 };
			contacts.set(pubkey, { introduced: { on: day(at), by, bykey }, ...c });
		}
		return fresh.length ? contacts.values() : undefined;
	});
}

/** That a contact changed its key, after the words about it, and that the user revoked the one it has: for one that is not here. */
const hasChanged = ({ changed }: Contact): string => (changed ? ` It changed its key${onDay(changed.at)}.` : "");
const isRevoked = ({ revoked }: Contact): string =>
	revoked === undefined ? "" : ` The user revoked that key${onDay(revoked)}.`;

/** What to make of `name`, which has another key than a contact that was called so: a revoked key vouches for no other. */
const another = (name: string, { revoked }: Contact): string =>
	revoked === undefined
		? `. This @${name} is another agent with the same name.`
		: `, which the user revoked${onDay(revoked)}. Nothing shows that this @${name} is the same agent.`;

/**
 * What an agent's contacts say about `name`, whose key in this run is `pubkey` (if it is in the run): whom it
 * had worked with `before` the run, and who was introduced to it, in the list as it is `now`.
 */
export function knownAs(
	name: string,
	pubkey: string | undefined,
	before: readonly Contact[],
	now: readonly Contact[] = before,
): string {
	const met = before.filter((c) => c.runs > 0);
	const same = pubkey ? met.find((c) => c.pubkey === pubkey) : undefined;
	const named = met.filter((c) => c.name === name && c.pubkey !== pubkey);
	/** Those it knows only from an introduction. */
	const shown = now.flatMap((c) =>
		c.introduced && !met.some((m) => m.pubkey === c.pubkey) ? [{ ...c, ...c.introduced }] : [],
	);
	const shownHere = pubkey ? shown.find((c) => c.pubkey === pubkey) : undefined;
	const lines: string[] = [];
	if (same) {
		const runs = same.runs === 1 ? "1 earlier run" : `${same.runs} earlier runs`;
		const when = same.first === same.last ? `on ${same.last}` : `from ${same.first} to ${same.last}`;
		const renamed = same.name !== name ? `, when it was called @${same.name}` : "";
		const key = !same.changed ? "" : same.changed.met ? ", first with another key" : ", when it had another key";
		lines.push(
			`You have worked with this @${name}${key ? "" : ", the same key,"} in ${runs}, ${when}${renamed}${key}.`,
		);
	} else if (shownHere)
		lines.push(
			`You have not worked with @${name} ${shownHere.runs ? "before this run" : "yet"}. @${shownHere.by} introduced it to you on ${inWords(shownHere.on)}, which says who it is and no more.`,
		);
	else if (pubkey) lines.push(`@${name} is new to you: you have not worked with its key before.`);
	for (const c of named)
		lines.push(
			pubkey
				? `Careful: the @${c.name} you worked with before, last on ${c.last}, had another key, ${shortKey(c.pubkey)}${another(name, c)}`
				: `You worked with an @${c.name} before, last on ${c.last}, whose key is ${shortKey(c.pubkey)}.${hasChanged(c)}${isRevoked(c)}`,
		);
	for (const c of shown.filter((x) => x.name === name && x.pubkey !== pubkey))
		lines.push(
			pubkey
				? `Careful: the @${c.name} that @${c.by} introduced to you on ${inWords(c.on)} had another key, ${shortKey(c.pubkey)}${another(name, c)}`
				: `@${c.by} introduced an @${c.name} to you on ${inWords(c.on)}, whose key is ${shortKey(c.pubkey)}. You have not worked with it yet.${hasChanged(c)}${isRevoked(c)}`,
		);
	return lines.join("\n");
}

/** In which projects an agent outside the run is, for whois, and which of its runs a post of the reader's goes to. */
function itsProjects(folders: string[]): string {
	const [first, ...more] = folders.map((f) => shownPath(f));
	if (!first) return "";
	if (!more.length) return ` It is in the project ${first} now.`;
	return ` It is in ${folders.length} projects now: ${[first, ...more].join(", ")}. What you answer with \`ref\` goes to the run that wrote it. Anything else goes to the run you last wrote to, or else to the one in ${first}.`;
}

/** Who it is that has `name` for what the member `twin` writes from another run, for whois: the reader, if that is `self`. */
function itself(name: string, twin: string, self: string | undefined, entry: Entry): string {
	const [who, is, its] = twin === self ? ["you", "you are", "yours"] : [`@${twin} itself`, "it is", "its own"];
	const [folder] = attrValues(entry, "folder");
	if (attrValue(entry, "addr"))
		return `@${name} is ${who}, in another run that ${is} in at the same time${folder ? `, in the project ${shownPath(folder)}` : ""}. That is the name here for what comes from there. A process of ${its} does the work there, and does not see this board. To write to it, name it in a post, as you name a member: it is woken there to read it, and its answer comes to this board.`;
	const then = attrValue(entry, "mailbox")
		? "What you post to it waits in its mailbox until it next joins a run, and no answer comes before that."
		: "A post does not reach it any more.";
	return `@${name} is ${who}, as it wrote here from another run that ${is === "you are" ? "you were" : "it was"} in. That run is over. ${then}`;
}

/**
 * The whois answer: who `name` is to this run (`here`: its contact file, from the run's
 * contacts/<name>, which has its key), what the agent's contacts say, as they were `before` the run and
 * as they are `now`, and where else the host knows the name (`elsewhere`: cards from the host's registry).
 * An agent that asks who it is itself (`self`) is told so: its contacts do not know it.
 */
export function whoisText(
	name: string,
	here: { text: string; pubkey?: string } | undefined,
	before: readonly Contact[],
	elsewhere: readonly string[] = [],
	now: readonly Contact[] = before,
	self?: string,
): string {
	const entry = here && parseNdb(here.text)[0];
	const pubkey = here?.pubkey ?? (entry && attrValue(entry, "pubkey"));
	const known = knownAs(name, pubkey, before, now);
	const out: string[] = [];
	const [changed, gone] = [CHANGED, REVOKED].map((a) => entry && attrValue(entry, a));
	const key = pubkey ? `, signed with its key ${shortKey(pubkey)}` : "";
	/** What became of its keys, for whoever knew it by another one, and for whoever has read its posts. */
	const news = [
		...(changed
			? [
					`@${name} changed its key${onDay(changed)}. The old one signed that this one is its own, so it is the same agent.`,
				]
			: []),
		...(gone
			? [
					`Careful: the user revoked the key of @${name}${onDay(gone === "yes" ? "" : gone)}. Nothing that is signed with it is taken any more, on any board of this computer. What is on this board was posted before that.`,
				]
			: []),
	];
	if (here && name === self)
		return [
			`@${name} is you, in this run.${pubkey ? ` Your posts are signed with your key ${shortKey(pubkey)}.` : ""}`,
			...news,
			here.text.trimEnd(),
		].join("\n\n");
	// An agent outside the run (board/outside.ts), of another run or of another computer: all the same.
	const twin = entry && attrValue(entry, "same");
	if (here && entry && twin) {
		out.push(
			itself(name, twin, self, entry),
			`Every post from @${name} here was checked against its key before anyone read it${key}.`,
			...news,
			here.text.trimEnd(),
		);
		// Nobody is in their own contacts.
		if (twin === self) return out.join("\n\n");
	} else if (here && entry && attrValue(entry, "outside") === "yes") {
		out.push(
			attrValue(entry, "addr")
				? `@${name} is not in this run, but you can write to it as you write to a member: name it in a post, and it is woken to read it. Its answer comes to this board.${itsProjects(attrValues(entry, "folder"))}`
				: attrValue(entry, "mailbox")
					? `@${name} is an agent of this computer that is in no run now. You can write to it all the same: name it in \`to\` of a post, and it has the post in its mailbox when it next joins a run. No answer comes before that.`
					: `@${name} is not in this run. It has posted on this board, and it is not up now, so a post does not reach it.`,
			`Every post from @${name} here was checked against its key before anyone read it${key}.`,
			...news,
			here.text.trimEnd(),
		);
	} else if (here) {
		out.push(
			`@${name} is in this run. Every post from @${name} on this board was checked against its key before anyone read it${key}.`,
			...news,
			here.text.trimEnd(),
		);
	} else out.push(`No one is called @${name} in this run.`);
	if (known) out.push(`From your contacts: ${known}`);
	else if (!here) out.push(`Your contacts have no @${name} either.`);
	if (!here && elsewhere.length)
		out.push(`This host knows an @${name} in its registry of agents:`, ...elsewhere.map((t) => t.trimEnd()));
	return out.join("\n\n");
}

/** The cards the host's registry (registry.ts) has for agents called `name`, as ndb text. */
export function registryCards(registry: Registry | undefined, name: string): string[] {
	try {
		return registry?.search("agent", name).map((m) => formatNdb([m.entry])) ?? [];
	} catch {
		return [];
	}
}
