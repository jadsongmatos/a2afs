// Adding an agent to a run, without Pi: the checks a plan's member passes, whether it starts the run or
// joins it later; what an agent may suggest; and the run's file `suggest`, from the request to the
// user's answer. test/joining.test.ts has whole runs, with real Pi processes.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseMentions } from "../src/board/mentions.ts";
import { Suggestions, type SuggestionsHost } from "../src/controller/suggestions.ts";
import { Client } from "../src/ninep/client.ts";
import { ORDWR, OREAD, OTRUNC, OWRITE } from "../src/ninep/fcall.ts";
import { NONE, Server } from "../src/ninep/server.ts";
import { dir } from "../src/ninep/tree.ts";
import { buildPlan, type MemberInput, planMember, slug } from "../src/plan.ts";
import {
	type AgentAsk,
	BRIEF_MAX,
	checkSuggestion,
	type Decision,
	parseSuggestion,
	type Suggestion,
	suggestionText,
	WHY_MAX,
} from "../src/suggestion.ts";
import type { BoardEntry, HostedModel, PlanMember } from "../src/types.ts";

const MODEL: HostedModel = {
	provider: "stub",
	model: "fake",
	route: "stub",
	contextWindow: 32_768,
	maxOutputTokens: 4096,
	price: { input: 1, output: 1 },
};

describe("a member of a plan", () => {
	const docs: MemberInput = { id: "docs", role: "worker", brief: "Write the README" };
	const team: PlanMember[] = [
		{ id: "coordinator", role: "coordinator", workspace: { kind: "session" }, brief: "" },
		{ id: "worker-1", role: "worker", workspace: { kind: "worktree", branch: "swarm/worker-1" }, brief: "Own wc" },
	];

	it("gets the same entry whether it starts the run or joins it later", () => {
		const plan = buildPlan({ id: "x", goal: "g", members: [docs] }, MODEL);
		expect(planMember(docs, team)).toEqual(plan.members.find((m) => m.id === "docs"));
		expect(planMember({ ...docs, role: "verifier" }, team).workspace).toEqual({ kind: "readonly" });
		expect(planMember(docs, team, { git: false }).workspace).toEqual({ kind: "folder" });
		expect(planMember({ ...docs, workspace: "shared" }, team, { snapshot: true }).workspace.kind).toBe("worktree");
		expect(planMember({ ...docs, id: " Docs Writer! " }, team).id).toBe("docs-writer");
	});

	it("is refused a taken or reserved id, one with nothing to call it by, and an empty brief", () => {
		expect(() => planMember({ ...docs, id: "Worker 1" }, team)).toThrow("@worker-1 is taken");
		// Each of these is an author of the board, the reader with no key, or the team branch's name.
		for (const id of ["coordinator", "monitor", "user", "system", "none", "main"]) {
			expect(() => planMember({ ...docs, id }, team)).toThrow(`@${id} is a name swarmfs uses itself`);
			expect(() => buildPlan({ id: "x", goal: "g", members: [{ ...docs, id }] }, MODEL)).toThrow("uses itself");
		}
		for (const id of ["", "!!", "—"]) expect(() => planMember({ ...docs, id }, team)).toThrow("letters or digits");
		// Pi may be open as an agent (`pi --agent docs`): that one has its own part in the run.
		expect(() => planMember({ ...docs, id: "Docs" }, team, { session: "docs" })).toThrow(
			"@docs is the agent of the user's own session: give the member another id",
		);
		expect(() => planMember({ ...docs, brief: " \n" }, team)).toThrow("@docs needs a brief");
	});

	it("has an id a post can mention, whatever its first character and however long its name", () => {
		const id = planMember({ ...docs, id: "3D artist" }, team).id;
		expect(parseMentions(`please check it, @${id}.`, [id])).toEqual([id]);
		// The cut at 32 characters may fall on a dash.
		expect(slug("a-very-long-name-for-one-agent-x-y")).toBe("a-very-long-name-for-one-agent-x");
		expect(slug("a-very-long-name-for-an-agent-12-3")).toBe("a-very-long-name-for-an-agent-12");
		expect(slug("a-very-long-name-for-the-agent1-23")).toBe("a-very-long-name-for-the-agent1");
	});
});

const DOCS: Suggestion = { id: "docs", role: "worker", why: "nobody owns the README", brief: "Write README.md." };

describe("a suggestion's text", () => {
	it("goes to the file and back", () => {
		const s = { ...DOCS, brief: "Write README.md.\n\nWhy: is not a header here." };
		expect(suggestionText(s)).toBe(
			"Id: docs\nRole: worker\nWhy: nobody owns the README\n\nWrite README.md.\n\nWhy: is not a header here.",
		);
		expect(parseSuggestion(suggestionText(s))).toEqual(s);
		expect(parseSuggestion("role: Verifier\nid: check\nwhy: x\n\nCheck it").role).toBe("verifier");
	});

	it("says what is missing or too long", () => {
		expect(() => parseSuggestion("please add someone for the docs")).toThrow("it needs Id, Role, Why");
		expect(() => parseSuggestion("Id: docs\nRole: worker\nWhy: x\n")).toThrow("it needs a brief");
		expect(() => parseSuggestion("Id: docs\nRole: boss\nWhy: x\n\nLead")).toThrow('worker or verifier, not "boss"');
		expect(() => checkSuggestion({ ...DOCS, why: " \n" })).toThrow("say why");
		expect(() => checkSuggestion({ ...DOCS, why: "x".repeat(WHY_MAX + 1) })).toThrow(`${WHY_MAX} at most`);
		expect(() => checkSuggestion({ ...DOCS, brief: "x".repeat(BRIEF_MAX + 1) })).toThrow(`keep it to ${BRIEF_MAX}`);
	});

	it("keeps nothing that could change what the user sees on the screen", () => {
		const s = checkSuggestion({
			...DOCS,
			why: "the goal\nasks\r\nfor one\u001b[2K",
			brief: "Write \u202edaer\u202c me.\u009b2J\rNow\u0007 this line",
		});
		expect(s.why).toBe("the goal asks for one[2K");
		expect(s.brief).toBe("Write daer me.2J\nNow this line");
	});
});

/** A run that takes suggestions: what it posted, the questions the user was asked, and what joined it. */
function fakeRun(over: Partial<SuggestionsHost> = {}) {
	const posts: { text: string; wake: string[]; ref?: number }[] = [];
	const asked: { ask: AgentAsk; signal: AbortSignal; say(d: Decision | undefined): void }[] = [];
	const joined: PlanMember[] = [];
	const notices: string[] = [];
	const team: PlanMember[] = [{ id: "worker-1", role: "worker", workspace: { kind: "worktree" }, brief: "" }];
	const host: SuggestionsHost = {
		most: 3,
		closed: () => undefined,
		member: (s) => planMember(s, team),
		known: () => false,
		minutesLeft: () => undefined,
		ask: (ask, signal) =>
			new Promise((say) => {
				asked.push({ ask, signal, say });
				signal.addEventListener("abort", () => say(undefined), { once: true });
			}),
		async join(member) {
			joined.push(member);
			team.push(member);
			return host.post(`brief: ${member.brief}`, [member.id]);
		},
		post(text, wake, ref) {
			posts.push({ text, wake, ...(ref ? { ref } : {}) });
			return { seq: posts.length, text } as BoardEntry;
		},
		notice: (text) => notices.push(text),
		changed: () => {},
		...over,
	};
	const s = new Suggestions(host);
	const said = (o: { answer?: string }) => o.answer;
	return { s, host, posts, asked, joined, notices, said };
}
/** Let the promises that are ready run. */
const settle = () => new Promise((r) => setImmediate(r));

describe("suggestions of new agents", () => {
	it("makes nothing until the user says yes, and then what they saw", async () => {
		const run = fakeRun({ known: () => true, minutesLeft: () => 25 });
		const o = run.s.suggest("worker-1", { ...DOCS, why: "@worker-1 has no time for the README." });
		// The others can read that it was suggested, and nobody is woken for it.
		expect(run.posts).toEqual([
			{
				text: "worker-1 suggests a new agent for this run, docs (worker): worker-1 has no time for the README. The user decides.",
				wake: [],
			},
		]);
		expect(run.asked[0]!.ask).toEqual({
			by: "worker-1",
			member: { id: "docs", role: "worker", workspace: { kind: "worktree", branch: "swarm/docs" }, brief: DOCS.brief },
			why: "@worker-1 has no time for the README.",
			known: true,
			seq: 1,
			minutesLeft: 25,
		});
		await settle();
		expect([run.joined, run.s.pending, run.s.joining, run.said(o)]).toEqual([[], true, [], undefined]);
		run.asked[0]!.say({ add: true });
		await settle();
		expect(run.joined).toEqual([run.asked[0]!.ask.member]);
		// The answer wakes who suggested, and says where the brief is.
		const joined =
			"docs (worker) has joined the run: the user said yes to worker-1's suggestion (#1). Its brief is #2.";
		expect(run.posts.slice(1)).toEqual([
			{ text: "brief: Write README.md.", wake: ["docs"] },
			{ text: joined, wake: ["worker-1"], ref: 1 },
		]);
		expect(run.said(o)).toBe(`Answer: yes\n\n${joined}\n`);
		expect(run.notices).toEqual(["docs (worker) has joined the run."]);
		expect([run.s.pending, run.s.waiting]).toEqual([false, undefined]);
	});

	it("gives the agent the brief as the user left it, once that is checked too", async () => {
		const run = fakeRun();
		run.s.suggest("worker-1", DOCS);
		run.asked[0]!.say({ add: true, brief: "Write README.md, in Portuguese.\n" });
		await settle();
		expect(run.joined).toMatchObject([{ id: "docs", brief: "Write README.md, in Portuguese." }]);
		expect(run.posts.at(-1)!.text).toMatch(/ Its brief is #2, which the user edited\.$/);
		run.s.suggest("worker-1", { ...DOCS, id: "x", brief: "b" });
		run.asked[1]!.say({ add: true, brief: " \n" });
		await settle();
		expect(run.joined).toHaveLength(1);
		expect(run.posts.at(-1)!.text).toMatch(/^The user said yes to x \(#4\), but it could not join the run: @x needs a/);
	});

	it("starts one agent at a time, so that each knows the one before it", async () => {
		const log: string[] = [];
		const done: (() => void)[] = [];
		const run = fakeRun({
			join: (m) => {
				log.push(`starting ${m.id}`);
				return new Promise((ok) => {
					done.push(() => ok({ seq: 9 } as BoardEntry));
				});
			},
		});
		run.s.suggest("worker-1", DOCS);
		run.asked[0]!.say({ add: true });
		await settle();
		void run.s.add({ ...DOCS, id: "tests" });
		run.asked[1]!.say({ add: true });
		await settle();
		expect([log, run.s.joining]).toEqual([["starting docs"], ["docs", "tests"]]);
		done[0]!();
		await settle();
		expect([log, run.s.joining]).toEqual([["starting docs", "starting tests"], ["tests"]]);
		done[1]!();
		await settle();
		expect(run.posts.at(-1)!.text).toBe("tests (worker) has joined the run: the user added it. Its brief is #9.");
	});

	it("tells the suggester no, with the user's reason, and does not ask the same again", async () => {
		const run = fakeRun();
		const o = run.s.suggest("coordinator", DOCS);
		expect(run.posts[0]!.text).toMatch(/^The coordinator suggests/);
		run.asked[0]!.say({ add: false, reason: "the README can wait. " });
		await settle();
		const no = "The user said no to a new agent, docs (#1): the README can wait. Go on with the team as it is.";
		expect(run.posts[1]).toEqual({ text: no, wake: ["coordinator"], ref: 1 });
		expect(run.said(o)).toBe(`Answer: no\n\n${no}\n`);
		// Another name, another reason or another agent does not make the same work a new suggestion.
		const same = { ...DOCS, id: "writer", why: "please", brief: "write  README.md." };
		expect(() => run.s.suggest("worker-1", same)).toThrow("refused this one already (#1): the README can wait");
		expect(run.asked).toHaveLength(1);
		run.s.suggest("worker-1", { ...DOCS, brief: "Write the man page." });
		expect(run.asked).toHaveLength(2);
		expect(run.joined).toEqual([]);
	});

	it("asks one at a time and only so many in a run, not counting those that never reached the user", async () => {
		const run = fakeRun({ most: 2 });
		expect(() => run.s.suggest("worker-1", { ...DOCS, id: "worker-1" })).toThrow("@worker-1 is taken");
		expect(() => run.s.suggest("worker-1", { ...DOCS, why: "" })).toThrow("say why");
		run.s.suggest("worker-1", DOCS);
		expect(() => run.s.suggest("coordinator", { ...DOCS, id: "x" })).toThrow(
			"one to decide already, docs, from worker-1",
		);
		expect(() => run.s.suggest("worker-1", { ...DOCS, id: "x" })).toThrow("docs, from you. One at a time");
		run.asked[0]!.say({ add: false });
		await settle();
		run.s.suggest("worker-1", { ...DOCS, brief: "b" });
		run.asked[1]!.say({ add: true });
		await settle();
		expect(() => run.s.suggest("worker-1", { ...DOCS, id: "x", brief: "c" })).toThrow(
			"made the 2 suggestions they may",
		);
		expect(run.asked).toHaveLength(2);
		// The user can let them make more.
		run.s.set(true);
		run.s.suggest("worker-1", { ...DOCS, id: "x", brief: "c" });
		expect(run.asked).toHaveLength(3);
	});

	it("keeps one the user puts off, and shows it again when they ask", async () => {
		const run = fakeRun();
		run.s.suggest("worker-1", DOCS);
		// It is on the screen already.
		await run.s.review();
		expect(run.asked).toHaveLength(1);
		run.asked[0]!.say(undefined);
		await settle();
		expect([run.s.waiting?.member.id, run.s.pending, run.posts.length]).toEqual(["docs", true, 1]);
		const review = run.s.review();
		run.asked[1]!.say({ add: true });
		expect(await review).toBe(true);
		expect(run.joined).toHaveLength(1);
		expect(await run.s.review()).toBe(false);
	});

	it("takes no more once the user turns them off, and answers the one that waits", async () => {
		const run = fakeRun();
		const o = run.s.suggest("worker-1", DOCS);
		run.asked[0]!.say(undefined);
		await settle();
		run.s.set(false);
		expect(run.said(o)).toContain("Answer: no\n\nThe user said no to a new agent, docs (#1): they take no more");
		expect(run.posts[1]!.wake).toEqual(["worker-1"]);
		expect(() => run.s.suggest("worker-1", { ...DOCS, brief: "b" })).toThrow("the user takes no suggestions");
		run.s.set(true);
		run.s.suggest("worker-1", { ...DOCS, brief: "b" });
		// From the question itself: no, and no more of them.
		run.asked[1]!.say({ add: false, noMore: true });
		await settle();
		expect([run.s.on, run.posts.at(-1)!.text]).toEqual([
			false,
			"The user said no to a new agent, docs (#3): they take no more suggestions in this run. Go on with the team as it is.",
		]);
		expect(fakeRun({ most: 0 }).s.on).toBe(false);
	});

	it("says no by itself without a screen to ask on, and why", () => {
		const run = fakeRun({ ask: undefined });
		expect(() => run.s.suggest("worker-1", DOCS)).toThrow("the answer is no: only the user can add an agent");
		expect([run.posts, run.s.pending]).toEqual([[], false]);
	});

	it("takes the user's own request the same way, outside the agents' limits", async () => {
		const run = fakeRun({ most: 0 });
		const adding = run.s.add({ ...DOCS, why: "" });
		expect(run.asked[0]!.ask).toMatchObject({ member: { id: "docs" }, why: "" });
		expect(run.asked[0]!.ask.by).toBeUndefined();
		// It is no agent's suggestion: nothing to read about it, and nothing /swarm suggestions shows.
		expect([run.posts, run.s.waiting, run.s.pending]).toEqual([[], undefined, true]);
		run.asked[0]!.say({ add: true });
		await adding;
		expect(run.joined).toHaveLength(1);
		expect(run.posts.at(-1)).toEqual({
			text: "docs (worker) has joined the run: the user added it. Its brief is #1.",
			wake: [],
		});
		const cancelled = run.s.add({ ...DOCS, id: "other" });
		run.asked[1]!.say(undefined);
		await cancelled;
		expect([run.joined.length, run.s.pending, run.posts.length]).toEqual([1, false, 2]);
		await expect(run.s.add(DOCS)).rejects.toThrow("@docs is taken");
	});

	it("does not ask about an agent that is asked for already", async () => {
		const run = fakeRun();
		void run.s.add(DOCS);
		expect(() => run.s.suggest("worker-1", DOCS)).toThrow("docs is asked for already");
		run.s.suggest("worker-1", { ...DOCS, id: "x" });
		await expect(run.s.add({ ...DOCS, id: "x" })).rejects.toThrow("x is asked for already");
	});

	it("says so when an agent the user added cannot start, and lets it be suggested again", async () => {
		const run = fakeRun({ join: () => Promise.reject(new Error("no space left")) });
		const o = run.s.suggest("worker-1", DOCS);
		run.asked[0]!.say({ add: true });
		await settle();
		const why = "The user said yes to docs (#1), but it could not join the run: no space left";
		expect(run.said(o)).toBe(`Answer: no\n\n${why}\n`);
		expect(run.posts[1]).toEqual({ text: why, wake: ["worker-1"], ref: 1 });
		expect(run.notices).toEqual(["docs could not join the run: no space left"]);
		run.s.suggest("worker-1", DOCS);
		expect(run.asked).toHaveLength(2);
	});

	it("ends with the run: the question goes, an agent that is starting stops, and no one joins after", async () => {
		const log: string[] = [];
		const run = fakeRun({
			join: (m, signal) =>
				new Promise((_res, rej) => {
					signal.addEventListener("abort", () => {
						log.push(`stopping ${m.id}`);
						setTimeout(() => {
							log.push(`${m.id} is gone`);
							rej(new Error("the run is over"));
						}, 20);
					});
				}),
		});
		run.s.suggest("worker-1", DOCS);
		run.asked[0]!.say({ add: true });
		await settle();
		expect(run.s.joining).toEqual(["docs"]);
		const second = run.s.suggest("worker-1", { ...DOCS, id: "tests", brief: "b" });
		await run.s.end("the run is over").then(() => log.push("ended"));
		expect(log).toEqual(["stopping docs", "docs is gone", "ended"]);
		expect(run.asked[1]!.signal.aborted).toBe(true);
		expect(run.said(second)).toBe("Answer: no\n\ntests (#2) is not added: the run is over.\n");
		await settle();
		// No one is woken in a run that is ending.
		expect(run.posts.map((p) => p.wake)).toEqual([[], [], [], []]);
		expect([run.s.joining, run.s.pending]).toEqual([[], false]);
		expect(() => run.s.suggest("worker-1", { ...DOCS, brief: "c" })).toThrow("no agent can join any more");
		await expect(run.s.add({ ...DOCS, id: "y" })).rejects.toThrow("no agent can join any more: the run is over");
	});
});

describe("the run's file suggest", () => {
	/** The file, served over 9P: clients dial as whoever they say they are. */
	async function served(over: Partial<SuggestionsHost> = {}) {
		const run = fakeRun(over);
		const folder = mkdtempSync(join(tmpdir(), "swarm-suggest-"));
		const addr = `unix!${join(folder, "swarm")}`;
		const server = new Server({ owner: "swarm", attach: () => dir("/", () => [run.s.node()]) });
		await server.announce(addr);
		const clients: Client[] = [];
		const dial = async (uname: string) => {
			const c = await Client.dial(addr, { uname });
			clients.push(c);
			return c;
		};
		const close = async () => {
			for (const c of clients) c.close();
			await server.close();
			rmSync(folder, { recursive: true, force: true });
		};
		return { ...run, dial, close };
	}
	const until = async (what: string, ok: () => boolean) => {
		const end = Date.now() + 5000;
		while (!ok()) {
			if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
			await new Promise((r) => setTimeout(r, 2));
		}
	};

	it("takes a suggestion when it is closed, and a read of the file waits for the user's answer", async () => {
		const run = await served();
		try {
			const c = await run.dial("worker-1");
			// In as many writes as a shell makes: a line each.
			const fid = await c.walk("suggest");
			await c.open(fid, OWRITE | OTRUNC);
			let off = 0;
			for (const line of suggestionText(DOCS).split(/(?<=\n)/)) off += await c.write(fid, off, Buffer.from(line));
			expect(run.asked).toHaveLength(0);
			await c.clunk(fid);
			expect(run.asked[0]!.ask).toMatchObject({ by: "worker-1", member: { id: "docs" } });
			let got: string | undefined;
			const read = c.readText("suggest").then((t) => {
				got = t;
			});
			// Another agent's read of the file is about its own suggestions: it has none.
			expect(await (await run.dial("worker-2")).readText("suggest")).toBe("");
			expect(got).toBeUndefined();
			run.asked[0]!.say({ add: false, reason: "not now" });
			await read;
			expect(got).toBe(
				"Answer: no\n\nThe user said no to a new agent, docs (#1): not now. Go on with the team as it is.\n",
			);
			// And it stays there to be read again.
			expect(await c.readText("suggest")).toBe(got);
		} finally {
			await run.close();
		}
	});

	it("answers on the same open file, from its start or from where the writer stopped", async () => {
		const run = await served();
		try {
			const c = await run.dial("coordinator");
			for (const [i, from] of (["start", "end"] as const).entries()) {
				const fid = await c.walk("suggest");
				await c.open(fid, ORDWR);
				const text = suggestionText({ ...DOCS, id: `docs-${i}`, brief: `part ${i}` });
				const n = await c.write(fid, 0, Buffer.from(text));
				const answer = c.read(fid, from === "start" ? 0 : n);
				await until("the question", () => run.asked.length === i + 1);
				run.asked[i]!.say({ add: true });
				expect(Buffer.from(await answer).toString()).toMatch(
					new RegExp(`^Answer: yes\\n\\ndocs-${i} \\(worker\\) has joined the run: `),
				);
				await c.clunk(fid);
			}
			expect(run.joined.map((m) => m.id)).toEqual(["docs-0", "docs-1"]);
		} finally {
			await run.close();
		}
	});

	it("says why it refuses one, on closing it and to a later read; and gives up on a flushed read or a lost connection", async () => {
		const run = await served();
		try {
			const c = await run.dial("worker-1");
			await expect(c.writeFile("suggest", "Id: docs\n\nWrite it")).rejects.toThrow("Refused: it needs Role, Why");
			expect(await c.readText("suggest")).toMatch(/^Refused: it needs Role, Why/);
			// Who did not authenticate only reads.
			const none = await run.dial(NONE);
			await expect(none.writeFile("suggest", suggestionText(DOCS))).rejects.toThrow("permission denied");
			expect(await none.readText("suggest")).toBe("");
			// A connection that goes away before it closes the file suggests nothing.
			const gone = await run.dial("worker-2");
			const fid = await gone.walk("suggest");
			await gone.open(fid, OWRITE);
			await gone.write(fid, 0, Buffer.from(suggestionText(DOCS)));
			gone.close();
			await c.writeFile("suggest", suggestionText(DOCS));
			expect(run.asked.map((a) => a.ask.by)).toEqual(["worker-1"]);
			const flush = new AbortController();
			const read = await c.walk("suggest");
			await c.open(read, OREAD);
			const waiting = c.read(read, 0, 100, flush.signal);
			flush.abort();
			await expect(waiting).rejects.toThrow();
			run.asked[0]!.say({ add: true });
			await until("the agent", () => run.joined.length === 1);
			expect(await c.readText("suggest")).toMatch(/^Answer: yes\n\ndocs \(worker\) has joined the run: /);
		} finally {
			await run.close();
		}
	});
});
