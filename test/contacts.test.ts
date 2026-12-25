// Each agent's contact list (contacts.ts), and the whois answer made from it.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	keepIntroduced,
	knownAs,
	loadContacts,
	meetTeam,
	registryCards,
	shortKey,
	whoisText,
} from "../src/contacts.ts";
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
		// One that asked who it is itself was told that it had never worked with that agent.
		expect(whoisText("verifier", { text: card, pubkey: K("2") }, before, [], before, "verifier")).toBe(
			`@verifier is you, in this run. Your posts are signed with your key ${shortKey(K("2"))}.\n\n${card.trimEnd()}`,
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

	it("keeps who introduced an agent it has not worked with, and when, until they work together", () => {
		const env = agentHost();
		makeHome("worker-2", env);
		const file = () => readFileSync(join(homeOf("worker-2", env), "contacts"), "utf8");
		const tester = { name: "tester", pubkey: K("5"), by: "worker-1", bykey: K("1"), at: DAY1 };
		const again = { ...tester, by: "verifier", bykey: K("2"), at: DAY2 };
		keepIntroduced("worker-2", [tester, again], env);
		expect(file()).toBe(`pubkey=${K("5")} name=tester runs=0 introduced=2026-12-18 by=worker-1 bykey=${K("1")}\n`);
		const introduced = { on: "2026-12-18", by: "worker-1", bykey: K("1") };
		const contact = { pubkey: K("5"), name: "tester", first: "", last: "", runs: 0, introduced };
		expect(loadContacts("worker-2", env)).toEqual([contact]);
		// The first introduction stands, whether the second is read with it or later.
		keepIntroduced("worker-2", [again], env);
		expect(loadContacts("worker-2", env)).toEqual([contact]);
		// They meet in a run, and it stays known who introduced them.
		expect(meetTeam("worker-2", "run-a", [["tester", K("5")]], env, DAY2)).toEqual([contact]);
		const worked = { first: "2026-12-19", last: "2026-12-19", runs: 1, run: "run-a" };
		expect(loadContacts("worker-2", env)).toEqual([{ ...contact, ...worked }]);
		expect(file()).toContain("first=2026-12-19 last=2026-12-19 runs=1 run=run-a introduced=2026-12-18 by=worker-1 ");
		// One it has worked with can be introduced to it as well: what it knows of it stays.
		meetTeam("worker-2", "run-b", [["checker", K("6")]], env, DAY2);
		keepIntroduced("worker-2", [{ ...tester, name: "checker", pubkey: K("6"), at: DAY2 }], env);
		expect(loadContacts("worker-2", env)[1]).toMatchObject({ runs: 1, introduced: { by: "worker-1" } });
	});

	it("says in whois who introduced an agent, and that this is no more than who it is", () => {
		const env = agentHost();
		makeHome("worker-2", env);
		const now = () => loadContacts("worker-2", env);
		keepIntroduced("worker-2", [{ name: "tester", pubkey: K("5"), by: "worker-1", bykey: K("1"), at: DAY1 }], env);
		const by = "@worker-1 introduced it to you on 18 December 2026, which says who it is and no more.";
		// Introduced in this run or in an earlier one, it is the same.
		for (const before of [[], now()])
			expect(knownAs("tester", K("5"), before, now())).toBe(`You have not worked with @tester yet. ${by}`);
		// Another agent has the name here, or none.
		expect(knownAs("tester", K("9"), [], now())).toBe(
			[
				"@tester is new to you: you have not worked with its key before.",
				`Careful: the @tester that @worker-1 introduced to you on 18 December 2026 had another key, ${shortKey(K("5"))}. This @tester is another agent with the same name.`,
			].join("\n"),
		);
		expect(whoisText("tester", undefined, [], [], now())).toBe(
			`No one is called @tester in this run.\n\nFrom your contacts: @worker-1 introduced an @tester to you on 18 December 2026, whose key is ${shortKey(K("5"))}. You have not worked with it yet.`,
		);
		// In the run where they meet it is still new; in the next one, they have worked together.
		const before = meetTeam("worker-2", "run-a", [["tester", K("5")]], env, DAY2);
		expect(knownAs("tester", K("5"), before, now())).toBe(`You have not worked with @tester before this run. ${by}`);
		expect(knownAs("tester", K("5"), now(), now())).toBe(
			"You have worked with this @tester, the same key, in 1 earlier run, on 2026-12-19.",
		);
		// From then on that is what counts, also for a name that is not in the run.
		expect(knownAs("tester", undefined, now())).toBe(
			`You worked with an @tester before, last on 2026-12-19, whose key is ${shortKey(K("5"))}.`,
		);
		for (const text of [by, knownAs("tester", K("5"), [], now())]) expect(text).not.toMatch(/trust|safe|may|can /i);
	});

	it("reads no contacts when the agent has none, or the file is not ndb", () => {
		const env = agentHost();
		expect(loadContacts("worker-1", env)).toEqual([]);
		makeHome("worker-1", env);
		expect(loadContacts("worker-1", env)).toEqual([]);
	});
});
