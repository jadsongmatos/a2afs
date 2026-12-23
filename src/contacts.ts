// Each agent's contact list, in the style of Nostr's (NIP-02): the agents it has worked with, by
// key, with the name each had. An agent's own process keeps it in its own folder (home.ts),
// agents/<id>/contacts, an ndb file with one entry per key:
//
//	pubkey=298ba543… name=worker-1 first=2026-12-18 last=2026-12-19 runs=3 run=wordcount-20261219-140512-a3f9
//
// When a run starts, the agent's process adds the run's other authors (its teammates, the user and
// the system), and its whois tool answers who a name on the board is: who it is in the run, and
// whether the agent has worked with that key before, or knew another agent by that name. Agents
// never see a signature: the board checks every post against its author's key before anyone reads
// it, so a name on the board is who it says. The key is what tells two agents of one name apart.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeOf } from "./home.ts";
import { attrValue, formatNdb, parseNdb } from "./ndb.ts";
import type { Registry } from "./registry.ts";

export const CONTACTS_FILE = "contacts";

/** One key the agent has worked with. */
export interface Contact {
	pubkey: string;
	/** The name it had, the last time. */
	name: string;
	/** The first and last days they worked in one run, YYYY-MM-DD. */
	first: string;
	last: string;
	/** How many runs they shared, and the last one. */
	runs: number;
	run?: string;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A key as people read it: its first 8 and last 6 hex digits. */
export const shortKey = (pubkey: string): string => `${pubkey.slice(0, 8)}…${pubkey.slice(-6)}`;

/** `id`'s contact list, as its file says; empty when it has none or cannot read it. */
export function loadContacts(id: string, env: NodeJS.ProcessEnv = process.env): Contact[] {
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
			return [
				{
					pubkey,
					name,
					first: v("first") ?? "",
					last: v("last") ?? "",
					runs: Number.isSafeInteger(runs) && runs > 0 ? runs : 1,
					...(run ? { run } : {}),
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
		{ attr: "first", val: c.first },
		{ attr: "last", val: c.last },
		{ attr: "runs", val: String(c.runs) },
		...(c.run ? [{ attr: "run", val: c.run }] : []),
	],
];

/**
 * Add the authors of run `runId` (name and key) to `id`'s contacts, and return the contacts as they
 * were before. Only `id`'s own process calls this: the file is in its own folder. A run met again
 * (the same run id) is not counted twice.
 */
export function meetTeam(
	id: string,
	runId: string,
	people: Iterable<[name: string, pubkey: string]>,
	env: NodeJS.ProcessEnv = process.env,
	now = Date.now(),
): Contact[] {
	const before = loadContacts(id, env);
	const next = new Map(before.map((c) => [c.pubkey, { ...c }]));
	const today = day(now);
	for (const [name, pubkey] of people) {
		if (name === id) continue;
		const c = next.get(pubkey);
		if (!c) next.set(pubkey, { pubkey, name, first: today, last: today, runs: 1, run: runId });
		else if (c.run !== runId) Object.assign(c, { name, last: today, runs: c.runs + 1, run: runId });
		else c.name = name;
	}
	writeFileSync(join(homeOf(id, env), CONTACTS_FILE), formatNdb([...next.values()].map(contactNdb)));
	return before;
}

/** What an agent's contacts say about `name`, whose key in this run is `pubkey` (if it is in the run). */
export function knownAs(name: string, pubkey: string | undefined, before: readonly Contact[]): string {
	const same = pubkey ? before.find((c) => c.pubkey === pubkey) : undefined;
	const named = before.filter((c) => c.name === name && c.pubkey !== pubkey);
	const lines: string[] = [];
	if (same) {
		const runs = same.runs === 1 ? "1 earlier run" : `${same.runs} earlier runs`;
		const when = same.first === same.last ? `on ${same.last}` : `from ${same.first} to ${same.last}`;
		const renamed = same.name !== name ? `, when it was called @${same.name}` : "";
		lines.push(`You have worked with this @${name}, the same key, in ${runs}, ${when}${renamed}.`);
	} else if (pubkey) lines.push(`@${name} is new to you: you have not worked with its key before.`);
	for (const c of named)
		lines.push(
			pubkey
				? `Careful: the @${c.name} you worked with before, last on ${c.last}, had another key, ${shortKey(c.pubkey)}. This @${name} is another agent with the same name.`
				: `You worked with an @${c.name} before, last on ${c.last}, whose key is ${shortKey(c.pubkey)}.`,
		);
	return lines.join("\n");
}

/**
 * The whois answer: who `name` is to this run (`here`: its contact file, from the run's
 * contacts/<name>, which has its key), what the agent's contacts say, and where else the host knows
 * the name (`elsewhere`: cards from the host's registry).
 */
export function whoisText(
	name: string,
	here: { text: string; pubkey?: string } | undefined,
	before: readonly Contact[],
	elsewhere: readonly string[] = [],
): string {
	const entry = here && parseNdb(here.text)[0];
	const pubkey = here?.pubkey ?? (entry && attrValue(entry, "pubkey"));
	const known = knownAs(name, pubkey, before);
	const out: string[] = [];
	const key = pubkey ? `, signed with its key ${shortKey(pubkey)}` : "";
	// An agent outside the run (board/outside.ts), of another run or of another computer: all the same.
	if (here && entry && attrValue(entry, "outside") === "yes") {
		out.push(
			attrValue(entry, "addr")
				? `@${name} is not in this run, but you can write to it as you write to a member: name it in a post, and it is woken to read it. Its answer comes to this board.`
				: attrValue(entry, "mailbox")
					? `@${name} is an agent of this computer that is in no run now. You can write to it all the same: name it in \`to\` of a post, and it has the post in its mailbox when it next joins a run. No answer comes before that.`
					: `@${name} is not in this run. It has posted on this board, and it is not up now, so a post does not reach it.`,
			`Every post from @${name} here was checked against its key before anyone read it${key}.`,
			here.text.trimEnd(),
		);
	} else if (here) {
		out.push(
			`@${name} is in this run. Every post from @${name} on this board was checked against its key before anyone read it${key}.`,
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
