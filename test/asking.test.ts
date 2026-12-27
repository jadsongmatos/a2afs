// The tools for work that agents ask of each other (src/asking.ts): the fields of post_message, how a
// brief reads, what the user types for one, and who has a skill. test/controller.test.ts has them in
// real members.
import { afterEach, describe, expect, it } from "vitest";
import { asked, given, nextText, skillText, userDraft } from "../src/asking.ts";
import { memberCard } from "../src/card.ts";
import { formatEntry, postedText } from "../src/member.ts";
import type { BoardEntry } from "../src/types.ts";
import { type Host, newHost, type Run, startRun } from "./helpers/run.ts";

const NOW = Date.UTC(2026, 11, 23, 12);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});
const run = async (h: Host, ids: string[]): Promise<Run> => {
	const r = await startRun(h, ids);
	cleanups.push(() => r.end());
	return r;
};
const brief = (more: Partial<BoardEntry> = {}): BoardEntry => ({
	seq: 5,
	ts: NOW,
	from: "worker-1",
	to: ["worker-2"],
	kind: "brief",
	text: "The docs, please",
	ref: 2,
	...more,
});

describe("asking for work", () => {
	it("makes a draft of the fields, and leaves out those a model fills in with nothing", () => {
		expect(asked({ kind: "brief", due: 1.5 }, NOW)).toEqual({ kind: "brief", due: NOW + 90_000 });
		// To hand a task on is to ask for work.
		expect(asked({ whole: true }, NOW)).toEqual({ kind: "brief", whole: true });
		expect(asked({ kind: "result", whole: false, due: 0 }, NOW)).toEqual({ kind: "result" });
		expect(asked({}, NOW)).toEqual({});
		// A word that says there is nothing is nothing, and one that only begins so is not.
		for (const nothing of ["", "  ", "None", "none.", "N/A", "null", '""', "[]", "-", "No blockers", "Nenhum"]) {
			expect(given(nothing), nothing).toBeUndefined();
			expect(asked({ review: nothing, share: nothing }, NOW), nothing).toEqual({});
		}
		for (const word of ["none of them answers", "no-op", "nothing-new", "O modelo caiu", "模型没有响应", "7"])
			expect(given(` ${word} `)).toBe(word);
		expect(asked({ review: " good: it runs ", share: "no-op" }, NOW)).toEqual({
			kind: "result",
			review: "good",
			share: "no-op",
		});
		// A time, where the field asks for minutes.
		expect(() => asked({ kind: "brief", due: NOW }, NOW)).toThrow(
			`Post not sent: due is in how many minutes you need the result, such as 30, not ${NOW}.`,
		);
	});

	it("reads as what it is, to those who get it and to its author", () => {
		expect(formatEntry(brief())).toBe("#5 @worker-1 → @worker-2 [brief] (re #2)\nThe docs, please");
		const due = Date.now() + 90_400;
		expect(formatEntry(brief({ whole: true, due }))).toMatch(
			/^#5 @worker-1 → @worker-2 \[brief\] \(re #2, all of that task, needed in 1 min (29|30) s\)\n/,
		);
		expect(formatEntry(brief({ due: Date.now() - 1 }))).toContain("(re #2, its time is over)");
		expect(formatEntry(brief({ kind: "message" }))).toContain("[message] (re #2)");

		expect(postedText(brief())).toBe("Posted #5 to @worker-2. The answer wakes you.");
		const more = brief({ to: ["worker-2", "verifier", "user"], told: ["verifier", "user"] });
		expect(formatEntry(more)).toBe(
			"#5 @worker-1 → @worker-2 [brief] (re #2, only told: @verifier, @user)\nThe docs, please",
		);
		expect(postedText(more)).toBe("Posted #5 to @worker-2 (only told: @verifier, @user). The answer wakes you.");
		expect(postedText(brief({ whole: true, to: ["user", "worker-2"] }))).toBe(
			"Posted #5 to @user, @worker-2. That task is @worker-2's now: the result goes to whoever asked you for it. If @worker-2 refuses it, it is yours again, and you are woken.",
		);
		// The coordinator's own briefs are answered as before: by a post that names it.
		expect(nextText(brief({ from: "coordinator" }))).toBe("");
		expect(postedText(brief({ kind: "result" }))).toBe("Posted #5 to @worker-2.");
		const { ref: _, ...message } = brief({ kind: "message" });
		expect(postedText(message, "message")).toBe("Posted #5 to @worker-2.");
		expect(postedText({ ...message, ref: 2 }, "brief")).toBe(
			"Posted #5 to @worker-2, as a message: they had this work before you, and a brief cannot give it back.",
		);
		// One that is about no task is the coordinator's, sent again as the run started.
		expect(postedText(message, "brief")).toBe(
			"Posted #5 to @worker-2, as a message: they have their brief from the plan, and a second one would ask for the same work twice.",
		);
	});

	it("is about its author's one open task, and gives no more time than that has left", async () => {
		const h = newHost();
		cleanups.push(() => h.remove());
		const here = await run(h, ["coordinator", "worker-1", "worker-2"]);
		const due = Math.floor(Date.now() / 1000) * 1000 + 60_000;
		here.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Write the docs", due });
		// The member's own process signs both, so it has to know them.
		const ask = { kind: "brief" as const, to: ["worker-2"], text: "The examples, please" };
		const part = await here.member("worker-1").post({ ...ask, due: due + 3_600_000 });
		expect(part.entry).toMatchObject({ ref: 1, due });
		expect(await here.status(2)).toMatchObject({ parent: "1", agent: "worker-2" });
	});

	it("goes as a message to those who had its work before, unless it can only ask for work", async () => {
		const h = newHost();
		cleanups.push(() => h.remove());
		const here = await run(h, ["coordinator", "worker-1", "worker-2", "verifier"]);
		const work = (to: string, text: string) => here.board.postSync("coordinator", { to: [to], kind: "brief", text });
		work("worker-1", "Write the docs");
		const one = here.member("worker-1");
		const ask = { kind: "brief" as const, text: "Which docs do you mean?" };
		const sha = "ab12".repeat(10);
		const { entry } = await one.post({ ...ask, to: ["@coordinator", "user"], copy: `commit ${sha}` });
		expect(entry).toMatchObject({ kind: "message", to: ["coordinator", "user"], copy: `commit ${sha}` });
		// It is no task of theirs, and says nothing of who had the work.
		const tasks = await (await here.dial()).readdir("tasks");
		expect(tasks.map((d) => d.name).filter(Number)).toEqual(["1"]);
		expect(entry.nostr?.tags.some(([name]) => name === "had")).toBe(false);

		// One that is also for someone who did not have it, or that sets a time, or hands on the whole, asks for work.
		for (const more of [{ to: ["coordinator", "worker-2"] }, { due: Date.now() + 3_600_000 }, { whole: true }])
			await expect(one.post({ ...ask, to: ["coordinator"], ...more })).rejects.toThrow(
				"@coordinator had this work before you, and nobody gets the same work twice: #1 went from @coordinator to you",
			);
		expect((await one.post({ ...ask, to: ["worker-2"] })).entry).toMatchObject({ kind: "brief", ref: 1 });

		// With several tasks, a Ref says which it is about.
		work("worker-1", "Write the examples");
		await one.read();
		await expect(one.post({ ...ask, to: ["coordinator"] })).rejects.toThrow("To tell or ask something, such as for");
		const about = await one.post({ ...ask, to: ["coordinator"], ref: 1 });
		expect(about.entry).toMatchObject({ kind: "message", ref: 1 });
		// Whoever asked for a part of it had it too.
		const two = await here.member("worker-2").post({ ...ask, to: ["worker-1", "coordinator"] });
		expect(two.entry).toMatchObject({ kind: "message", to: ["worker-1", "coordinator"] });
	});

	it("takes the user's, typed on one line, for the agents it names first", () => {
		expect(userDraft("brief: @worker-1, @verifier: agree on the tests, @worker-2 has them")).toEqual({
			kind: "brief",
			to: ["worker-1", "verifier"],
			text: "agree on the tests, @worker-2 has them",
		});
		expect(userDraft("Brief: write the docs, @worker-2")).toEqual({ kind: "brief", text: "write the docs, @worker-2" });
		for (const plain of ["@worker-1 use tabs", "In brief: it works", "brief:  "])
			expect(userDraft(plain)).toEqual({ text: plain });
	});
});

describe("finding who can do it", () => {
	const agent = (id: string, role: string, about = "Does it") => ({
		id,
		card: memberCard({ id, role, brief: about }, { version: "0.1.0" }),
	});

	it("lists the agents with a skill, in one form, and not oneself", () => {
		const all = [
			agent("lead", "coordinator"),
			agent("a", "Tester", "x".repeat(400)),
			agent("b", "tester", "Runs them"),
		];
		expect(skillText(" tester ", all, "b")).toBe(
			`With the skill tester:\n@a: ${`The Tester of a swarmfs team: ${"x".repeat(400)}`.slice(0, 199)}…`,
		);
		expect(skillText("spec", all, "a")).toBe("With the skill spec:\n@lead: The coordinator of a swarmfs team: Does it");
		// With none, the skills there are.
		expect(skillText("rust", all, "lead")).toBe(
			"No other agent has the skill rust. These are there: Tester (@a); tester (@b).",
		);
		expect(skillText("rust", all.slice(0, 1), "lead")).toBe(
			"No other agent has the skill rust. There is no other agent now.",
		);
	});

	it("finds those of the run and those outside it, from the run's files", async () => {
		const h = newHost();
		cleanups.push(() => h.remove());
		const here = await run(h, ["coordinator", "worker-1", "worker-2"]);
		// A worker of another run on this host. That run's worker-2 is a name of this run's own.
		await run(h, ["tester", "worker-2"]);
		const found = skillText("worker", await here.member("worker-1").agents(), "worker-1");
		expect(found.split("\n").map((l) => l.split(":")[0])).toEqual(["With the skill worker", "@worker-2", "@tester"]);
		// The coordinator's own session asks the same of the files it serves.
		expect(skillText("worker", here.files.agents(), "worker-1")).toBe(found);
	});
});
