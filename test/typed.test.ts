// What the user types with an agent's name first (mail/typed.ts), from a session that has no run.
import { afterEach, describe, expect, it } from "vitest";
import { OUTSIDE_MAX } from "../src/board/store.ts";
import { mailboxOf, makeHome } from "../src/home.ts";
import { makeKey, publicKeyOf } from "../src/identity.ts";
import { had, take, waiting } from "../src/mail/maildir.ts";
import { addressees, reachable, sendTyped } from "../src/mail/typed.ts";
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

describe("the mail that a mailbox gave its owner", () => {
	it("stays in cur, the last ones last", async () => {
		const h = host("tester");
		for (const text of ["one", "two", "three"]) await send(h, text, ["tester"]);
		for (const m of waiting("tester", h.env)) take(m);
		expect(had("tester", 2, h.env).map((m) => m.message?.text)).toEqual(["two", "three"]);
		expect(mailboxOf("tester", h.env)).toBe(`${h.dir}/mail/tester`);
	});
});
