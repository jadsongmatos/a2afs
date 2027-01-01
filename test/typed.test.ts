// What the user types with an agent's name first (mail/typed.ts), from a session that has no run.
import { afterEach, describe, expect, it } from "vitest";
import { addressees } from "../src/board/mentions.ts";
import { OUTSIDE_MAX } from "../src/board/store.ts";
import { mailboxOf, makeHome } from "../src/home.ts";
import { makeKey, publicKeyOf } from "../src/identity.ts";
import { had, take, waiting } from "../src/mail/maildir.ts";
import { placesFor, reachable, sendTyped, whichRuns } from "../src/mail/typed.ts";
import { type Host, newHost, type Run, startRun } from "./helpers/run.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});
const host = (...agents: string[]): Host => {
	const h = newHost();
	cleanups.push(() => h.remove());
	for (const id of agents) makeHome(id, h.env);
	return h;
};
const run = async (h: Host, ids: string[], opts: Parameters<typeof startRun>[2] = {}): Promise<Run> => {
	const r = await startRun(h, ids, opts);
	cleanups.push(() => r.end());
	return r;
};
const send = (h: Host, text: string, to: string[]) =>
	sendTyped(text, to, { registry: h.registry, folder: "/home/me/proj", env: h.env });

describe("the agents a text names first", () => {
	const known = (id: string) => ["ana", "worker-1", "worker-2"].includes(id);
	it.each([
		["@worker-1 use tabs", ["worker-1"]],
		["  @worker-1: use tabs", ["worker-1"]],
		["@worker-1\nuse tabs", ["worker-1"]],
		["@worker-1 — use tabs", ["worker-1"]],
		["@worker-1—use tabs", ["worker-1"]],
		["@Worker-1, @ana; use tabs", ["worker-1", "ana"]],
		["@worker-1 @worker-1 use tabs", ["worker-1"]],
		// Only those before its other words.
		["@worker-1 and @worker-2 use tabs", ["worker-1"]],
		["@worker-1 @src/a.ts is yours", ["worker-1"]],
	])("%j is for %j", (text, to) => expect(addressees(text, known)).toEqual(to));

	it.each([
		"use tabs",
		"tell @worker-1 to use tabs",
		"@worker-1",
		"@worker-1, @ana",
		"@nobody @worker-1 use tabs",
		"@worker-1.ts is wrong",
		"@worker-1/notes.md is wrong",
		"@worker-10 use tabs",
		"ana@worker-1 use tabs",
		"@ worker-1 use tabs",
		"",
	])("%j is for no agent", (text) => expect(addressees(text, known)).toEqual([]));
});

describe("a text typed to agents without a run", () => {
	it("goes to no one once the user has revoked their own key, and says so", async () => {
		const h = host("tester");
		await run(h, ["ana"]);
		h.registry.revoked.add(publicKeyOf("user", h.env)!, { name: "user" }, Date.parse("2026-12-23T10:15:00Z"));
		expect(await send(h, "@ana @tester stop", ["ana", "tester"])).toEqual({
			failed: ["ana", "tester"],
			notes: [
				"@ana, @tester did not get it: you revoked your own key on 23 December 2026, so nobody takes it as yours. /swarm new-key user makes a new one",
			],
		});
		expect(waiting("tester", h.env)).toEqual([]);
	});

	it("is on the board of each one that is up, once per board, and in the mailbox of each that is not", async () => {
		const h = host("tester");
		const a = await run(h, ["ana", "bruno"]);
		const b = await run(h, ["carla"]);
		const text = "@ana @bruno @carla @tester o prazo é sexta";
		const { notes, failed } = await send(h, `${text}\n`, ["ana", "bruno", "carla", "tester"]);
		expect(failed).toEqual([]);
		expect(notes).toEqual([
			"@ana, @bruno have it on their run's board.",
			"@carla has it on its run's board.",
			"@tester is not up now: this waits in its mailbox until it next joins a run.",
		]);
		expect(a.board.entries).toMatchObject([{ from: "user", to: ["ana", "bruno"], text }]);
		expect(b.board.entries).toMatchObject([{ from: "user", to: ["carla"], text }]);
		expect([a.board.unreadFor("ana"), a.board.unreadFor("bruno"), b.board.unreadFor("carla")]).toEqual([[1], [1], [1]]);
		expect(waiting("tester", h.env)).toMatchObject([
			{ message: { from: "user", text, folder: "/home/me/proj", nostr: { pubkey: publicKeyOf("user", h.env) } } },
		]);
	});

	it("says once for all of them that it waits in the mailboxes of those that are not up", async () => {
		const h = host("ana", "bruno", "carla");
		const { notes, failed } = await send(h, "@all o prazo é sexta", ["ana", "bruno", "carla"]);
		expect([notes, failed]).toEqual([
			["@ana, @bruno, @carla are not up now: this waits in their mailboxes until they next join a run."],
			[],
		]);
		for (const id of ["ana", "bruno", "carla"]) expect(waiting(id, h.env)).toHaveLength(1);
	});

	it("does not go around a board that takes no posts of the user's", async () => {
		const h = host();
		const a = await run(h, ["ana"], { userPosts: false });
		const { notes, failed } = await send(h, "@ana hi", ["ana"]);
		expect(failed).toEqual(["ana"]);
		expect(notes).toEqual([expect.stringMatching(/^@ana did not get it: .*through the coordinator/)]);
		expect(a.board.entries).toEqual([]);
		expect(waiting("ana", h.env)).toEqual([]);
	});

	it("goes to the mailbox when the run it was in ended without a word", async () => {
		const h = host("ana");
		const card = { id: "ana", role: "worker" as const, brief: "b" };
		const { memberCard } = await import("../src/card.ts");
		const addr = `unix!${h.dir}/gone/swarm`;
		const pubkey = makeKey("ana", h.env);
		await h.registry.register("gone", [
			{ id: "ana", card: { ...memberCard(card, { version: "0.1.0", addr }), pubkey } },
		]);
		const { notes, failed } = await send(h, "@ana hi", ["ana"]);
		expect([notes, failed]).toEqual([["@ana is not up now: this waits in its mailbox until it next joins a run."], []]);
		expect(waiting("ana", h.env)).toHaveLength(1);
	});

	it("says what is too long for a post, and sends none of it", async () => {
		const h = host("tester");
		const { notes, failed } = await send(h, "x".repeat(OUTSIDE_MAX + 1), ["tester"]);
		expect(failed).toEqual(["tester"]);
		expect(notes).toEqual([
			`@tester did not get it: it is ${OUTSIDE_MAX + 1} characters, and a message has at most ${OUTSIDE_MAX}`,
		]);
		expect(waiting("tester", h.env)).toEqual([]);
	});

	it("can be to the agents that are up and those with a folder here, and to no other name", async () => {
		const h = host("tester", "worker-9");
		for (const id of ["user", "system", "monitor", "coordinator"]) makeKey(id, h.env);
		await run(h, ["coordinator", "ana"]);
		expect([...reachable(h.registry, h.env)]).toEqual([
			["ana", true],
			["tester", false],
			["worker-9", false],
		]);
	});
});

describe("a text typed to an agent that is in several runs", () => {
	const SITE = "/home/ana/site";
	const DOCS = "/home/ana/docs";
	/** Two runs with worker-1 in them, each of a project. */
	const two = async (projects: [string, string] = [SITE, DOCS]) => {
		const h = host("worker-1");
		const site = await run(h, ["worker-1", "verifier"], { project: projects[0] });
		const docs = await run(h, ["worker-1", "friend"], { project: projects[1] });
		const texts = () => [site, docs].map((r) => r.board.entries.map((e) => e.text));
		return { h, site, docs, texts };
	};
	/** What the user answers, in order, and what they were asked. */
	const user = (...answers: (number | undefined)[]) => {
		const asked: [string, string[]][] = [];
		const ask = async (question: string, runs: string[]) => {
			asked.push([question, runs]);
			const n = answers.shift();
			return n === undefined ? undefined : runs[n];
		};
		return { ask, asked };
	};

	const where = async (...args: Parameters<typeof whichRuns>) => {
		const at = await whichRuns(...args);
		if (typeof at === "string") throw new Error(at);
		return at;
	};

	it("is for its run in this folder", async () => {
		const { h, texts } = await two();
		const sent = await sendTyped("@worker-1 use tabs", ["worker-1"], {
			registry: h.registry,
			folder: DOCS,
			env: h.env,
		});
		expect(sent).toEqual({ notes: ["@worker-1 has it on its run's board."], failed: [] });
		expect(texts()).toEqual([[], ["@worker-1 use tabs"]]);
		// One that is in a single run has it there, wherever it was typed, and the user is told where that is.
		const other = await sendTyped("@verifier run them", ["verifier"], {
			registry: h.registry,
			folder: DOCS,
			env: h.env,
		});
		expect(other.notes).toEqual([`@verifier has it on the board of its run in ${SITE}.`]);
		const { ask, asked } = user();
		for (const ids of [["worker-1"], ["verifier", "worker-1", "nobody"]])
			expect([...(await where(placesFor(ids, h.registry, DOCS), new Map(), ask)).keys()].sort()).toEqual(
				ids.filter((id) => id !== "nobody").sort(),
			);
		expect(asked).toEqual([]);
	});

	it("is for the one that the user says, when none is in this folder", async () => {
		const { h, docs, texts } = await two();
		const latest = new Map<string, string>();
		const { ask, asked } = user(1, 0);
		const which = () => where(placesFor(["worker-1"], h.registry, "/home/ana"), latest, ask);
		const up = await which();
		const sent = await sendTyped("@worker-1 use tabs", ["worker-1"], {
			registry: h.registry,
			folder: "/home/ana",
			up,
			env: h.env,
		});
		expect(sent).toEqual({ notes: [`@worker-1 has it on the board of its run in ${DOCS}.`], failed: [] });
		expect(texts()).toEqual([[], ["@worker-1 use tabs"]]);
		// The one they said last comes first.
		await which();
		const question = "@worker-1 is in 2 runs now. Which one is this for?";
		expect(asked).toEqual([
			[question, [SITE, DOCS]],
			[question, [DOCS, SITE]],
		]);
		expect([...latest]).toEqual([["worker-1", docs.addr]]);
	});

	it("is asked about once for all that are in the run they say, and again for the others", async () => {
		const { h, site, docs } = await two();
		const lab = await run(h, ["friend", "worker-1"], { project: "/home/ana/lab" });
		const ids = ["worker-1", "verifier", "friend"];
		const { ask, asked } = user(0, 1);
		const at = await where(placesFor(ids, h.registry, "/home/ana"), new Map(), ask);
		expect(Object.fromEntries([...at].map(([id, a]) => [id, a.map((x) => x.addr)]))).toEqual({
			verifier: [site.addr],
			"worker-1": [site.addr],
			friend: [lab.addr],
		});
		expect(asked).toEqual([
			[
				"@worker-1, @friend are in 3 runs now. Which one is this for?",
				[`${SITE} · @worker-1`, `${DOCS} · @worker-1, @friend`, "/home/ana/lab · @worker-1, @friend"],
			],
			["@friend is in 2 runs now. Which one is this for?", [DOCS, "/home/ana/lab"]],
		]);
		expect(docs.board.entries).toEqual([]);
	});

	it("names the run too when two are of one project", async () => {
		const { h, site, docs } = await two([SITE, SITE]);
		const runs = [site, docs].map(
			(r) =>
				h.registry
					.search("addr", r.addr)[0]!
					.entry.flat()
					.find((p) => p.attr === "run")!.val,
		);
		const { ask, asked } = user(1);
		await whichRuns(placesFor(["worker-1"], h.registry, SITE), new Map(), ask);
		expect(asked[0]![1]).toEqual(runs.map((id) => `${SITE}, in the run ${id}`));
	});

	it("is not sent when the user does not say, or cannot be asked", async () => {
		const { h } = await two();
		const places = placesFor(["worker-1"], h.registry, "/home/ana");
		expect(await whichRuns(places, new Map(), user(undefined).ask)).toBe(
			"Not sent: @worker-1 is in 2 runs now, and you did not say which one it is for.",
		);
		expect(await whichRuns(places, new Map())).toBe(
			`Not sent: @worker-1 is in 2 runs now, in ${SITE} and in ${DOCS}. Write from the folder of the run you mean, or in its own Pi.`,
		);
	});

	it("is on the board of each run, for everyone, and in no mailbox while one of them has it", async () => {
		const { h, docs, texts } = await two();
		const all = placesFor(["worker-1", "verifier", "friend"], h.registry, "/home/ana");
		const everyone = (text: string) =>
			sendTyped(text, [...all.keys()], { registry: h.registry, folder: "/home/ana", up: all, env: h.env });
		expect((await everyone("@all stop")).notes).toEqual([
			`@worker-1, @verifier have it on the board of their run in ${SITE}.`,
			`@worker-1, @friend have it on the board of their run in ${DOCS}.`,
		]);
		expect(texts()).toEqual([["@all stop"], ["@all stop"]]);
		await docs.end();
		const { notes, failed } = await everyone("@all go on");
		expect([notes, failed]).toEqual([
			[
				`@worker-1, @verifier have it on the board of their run in ${SITE}.`,
				"@friend is not up now: this waits in its mailbox until it next joins a run.",
			],
			[],
		]);
		expect(waiting("worker-1", h.env)).toEqual([]);
	});
});

describe("the mail that a mailbox gave its owner", () => {
	it("stays in cur, the last ones last", async () => {
		const h = host("tester");
		for (const text of ["one", "two", "three"]) await send(h, text, ["tester"]);
		for (const m of waiting("tester", h.env)) take(m);
		expect(had("tester", 2, h.env).map((m) => m.message?.text)).toEqual(["two", "three"]);
		expect(mailboxOf("tester", h.env)).toBe(`${h.dir}/mail/tester`);
	});
});
