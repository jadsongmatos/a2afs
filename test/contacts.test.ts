// Each agent's contact list (contacts.ts), and the whois answer made from it.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { knownAs, loadContacts, meetTeam, registryCards, shortKey, whoisText } from "../src/contacts.ts";
import { homeOf, makeHome } from "../src/home.ts";
import { Registry } from "../src/registry.ts";

const K = (c: string) => c.repeat(64);
const DAY1 = Date.parse("2026-12-18T10:00:00Z");
const DAY2 = Date.parse("2026-12-19T10:00:00Z");

const dirs: string[] = [];
const agentHost = () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-contacts-"));
	dirs.push(dir);
	return { PI_CODING_AGENT_DIR: dir } as NodeJS.ProcessEnv;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("contacts", () => {
	it("adds a run's other authors once, by key, and counts the runs they shared", () => {
		const env = agentHost();
		makeHome("worker-1", env);
		const team: [string, string][] = [
			["worker-1", K("1")],
			["verifier", K("2")],
			["user", K("3")],
		];
		expect(meetTeam("worker-1", "run-a", team, env, DAY1)).toEqual([]);
		const first = loadContacts("worker-1", env);
		expect(first.map((c) => c.name)).toEqual(["verifier", "user"]);
		expect(first[0]).toEqual({
			pubkey: K("2"),
			name: "verifier",
			first: "2026-12-18",
			last: "2026-12-18",
			runs: 1,
			run: "run-a",
		});
		// The same run met again is not counted twice.
		expect(meetTeam("worker-1", "run-a", team, env, DAY1)).toEqual(first);
		expect(loadContacts("worker-1", env)).toEqual(first);
		// A later run: the same keys, one under a new name, and a new agent that took an old name.
		const before = meetTeam(
			"worker-1",
			"run-b",
			[
				["checker", K("2")],
				["user", K("3")],
				["verifier", K("4")],
			],
			env,
			DAY2,
		);
		expect(before).toEqual(first);
		const now = loadContacts("worker-1", env);
		expect(now.find((c) => c.pubkey === K("2"))).toMatchObject({
			name: "checker",
			first: "2026-12-18",
			last: "2026-12-19",
			runs: 2,
			run: "run-b",
		});
		expect(now.find((c) => c.pubkey === K("4"))).toMatchObject({ name: "verifier", runs: 1 });
		// The file is ndb, in the agent's own folder.
		const file = readFileSync(join(homeOf("worker-1", env), "contacts"), "utf8");
		expect(file).toContain(`pubkey=${K("2")} name=checker first=2026-12-18 last=2026-12-19 runs=2 run=run-b`);
	});

	it("says whether the agent has worked with a name's key before, or knew another agent by that name", () => {
		const env = agentHost();
		makeHome("worker-1", env);
		meetTeam("worker-1", "run-a", [["verifier", K("2")]], env, DAY1);
		meetTeam("worker-1", "run-b", [["verifier", K("2")]], env, DAY2);
		const before = loadContacts("worker-1", env);
		expect(knownAs("verifier", K("2"), before)).toBe(
			"You have worked with this @verifier, the same key, in 2 earlier runs, from 2026-12-18 to 2026-12-19.",
		);
		expect(knownAs("checker", K("2"), before)).toBe(
			"You have worked with this @checker, the same key, in 2 earlier runs, from 2026-12-18 to 2026-12-19, when it was called @verifier.",
		);
		expect(knownAs("verifier", K("9"), before)).toBe(
			[
				"@verifier is new to you: you have not worked with its key before.",
				`Careful: the @verifier you worked with before, last on 2026-12-19, had another key, ${shortKey(K("2"))}. This @verifier is another agent with the same name.`,
			].join("\n"),
		);
		expect(knownAs("verifier", undefined, before)).toBe(
			`You worked with an @verifier before, last on 2026-12-19, whose key is ${shortKey(K("2"))}.`,
		);
		expect(knownAs("ghost", undefined, before)).toBe("");
		expect(shortKey(`ab${"0".repeat(60)}cd`)).toBe("ab000000…0000cd");
	});

	it("answers whois from the run, the agent's contacts and the host's registry", () => {
		const env = agentHost();
		makeHome("worker-1", env);
		meetTeam("worker-1", "run-a", [["verifier", K("2")]], env, DAY1);
		const before = loadContacts("worker-1", env);
		const card = "agent=verifier name=verifier\n\trole=verifier\n";
		const here = whoisText("verifier", { text: card, pubkey: K("2") }, before);
		expect(here).toBe(
			[
				`@verifier is in this run. Every post from @verifier on this board was checked against its key before anyone read it, signed with its key ${shortKey(K("2"))}.`,
				card.trimEnd(),
				"From your contacts: You have worked with this @verifier, the same key, in 1 earlier run, on 2026-12-18.",
			].join("\n\n"),
		);
		expect(whoisText("ghost", undefined, before)).toBe(
			"No one is called @ghost in this run.\n\nYour contacts have no @ghost either.",
		);
		// A name not in the run, that the host's registry knows.
		const registry = Registry.forAgentDir(env.PI_CODING_AGENT_DIR!);
		registry.ensure();
		// The host's cards written by hand, as the user does in local.
		writeFileSync(registry.local, "agent=reviewer name=reviewer\n");
		const cards = registryCards(registry, "reviewer");
		expect(cards).toEqual(["agent=reviewer name=reviewer\n"]);
		expect(whoisText("reviewer", undefined, before, cards)).toBe(
			[
				"No one is called @reviewer in this run.",
				"Your contacts have no @reviewer either.",
				"This host knows an @reviewer in its registry of agents:",
				"agent=reviewer name=reviewer",
			].join("\n\n"),
		);
		expect(registryCards(undefined, "reviewer")).toEqual([]);
	});

	it("reads no contacts when the agent has none, or the file is not ndb", () => {
		const env = agentHost();
		expect(loadContacts("worker-1", env)).toEqual([]);
		makeHome("worker-1", env);
		expect(loadContacts("worker-1", env)).toEqual([]);
	});
});
