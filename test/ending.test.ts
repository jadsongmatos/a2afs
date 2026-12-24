// When a run may end (src/controller/ending.ts), by facts alone, and which checks of the work count toward
// that (src/controller/reviews.ts), with real repositories and folders but without Pi. Real members review
// real work in test/controller.test.ts and test/no-coordinator.test.ts.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Unfinished } from "../src/board/tasks.ts";
import { type Check, type RunNow, stillMissing, type TeamWork, unanswered } from "../src/controller/ending.ts";
import { folderFiles } from "../src/controller/folders.ts";
import { type Reviewer, Reviews, type ReviewsHost } from "../src/controller/reviews.ts";
import type { Draft } from "../src/message.ts";
import type { BoardEntry } from "../src/types.ts";
import { repository } from "./helpers/repository.ts";
import { newHost, startRun } from "./helpers/run.ts";

const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];

type Commits = Extract<TeamWork, { kind: "commits" }>;
/** Two workers have landed a commit each. */
const commits = (more: Partial<Commits> = {}): Commits => ({
	kind: "commits",
	branch: "team",
	head: B,
	pieces: [
		{ id: A, by: "worker-1" },
		{ id: B, by: "worker-2" },
	],
	makers: ["worker-1", "worker-2"],
	...more,
});
/** The verifier's sign-off on all of that, in its own words. */
const check = (more: Partial<Check> = {}): Check => ({
	seq: 9,
	by: "verifier",
	review: "all",
	of: "all",
	asked: false,
	at: B,
	ran: true,
	named: true,
	authors: ["worker-1", "worker-2"],
	...more,
});
/** A run that has all it needs, unless `more` says otherwise. The members in `gone` do not run any more. */
const now = (more: Partial<RunNow> = {}, gone: string[] = []): RunNow => ({
	lead: "coordinator",
	members: ["worker-1", "worker-2", "worker-3", "verifier"].map((id) => ({
		id,
		role: id === "verifier" ? "verifier" : "worker",
		runs: !gone.includes(id),
	})),
	working: [],
	resuming: [],
	joining: [],
	refused: [],
	questions: [],
	tasks: [],
	work: commits(),
	checks: [check()],
	free: ["worker-3", "verifier"].filter((id) => !gone.includes(id)),
	suggest: true,
	...more,
});
const texts = (run: RunNow) => stillMissing(run).map((u) => u.text);
const who = (run: RunNow) => stillMissing(run).map((u) => u.who);
/** A task that worker `id` has and that has no result. */
const task = (n: number, id: string, more: Partial<Unfinished> = {}): Unfinished => ({
	n,
	id,
	from: "user",
	state: "input-required",
	outside: false,
	...more,
});

describe("what a run still lacks", () => {
	it("is nothing once the last commit is signed off, in words or as a review", () => {
		expect(stillMissing(now())).toEqual([]);
		expect(stillMissing(now({ checks: [check({ found: "good" })] }))).toEqual([]);
		// Its reviews may cover the work together, and a plan without a verifier needs no sign-off.
		const parts = [check({ found: "good", review: "1", of: [A] }), check({ found: "good", review: "2", of: [B] })];
		expect(stillMissing(now({ checks: parts }))).toEqual([]);
		expect(stillMissing(now({ checks: [], members: now().members.slice(0, 3) }))).toEqual([]);
	});

	it("is every turn that is not over, and every agent that is joining: they end by themselves", () => {
		const resuming = [{ id: "verifier", why: "its model's API failed; it resumes at 10:00" }];
		expect(stillMissing(now({ working: ["worker-1", "worker-2"], resuming, joining: ["docs"] }))).toEqual([
			{ text: "@worker-1, @worker-2 are still working (a turn is in progress).", who: [], busy: true },
			{
				text: "@verifier is still working (its model's API failed; it resumes at 10:00).",
				who: [],
				busy: true,
			},
			{ text: "@docs is still working (it is joining the run).", who: [], busy: true },
		]);
	});

	it("is the coordinator's answer to each request that a member refused", () => {
		const post = (seq: number, from: string, more: Partial<BoardEntry>): BoardEntry => ({
			seq,
			ts: 0,
			from,
			to: [],
			kind: "message",
			text: "",
			...more,
		});
		const posts = [
			post(1, "coordinator", { kind: "brief", to: ["worker-1"] }),
			post(2, "worker-1", { kind: "reject", ref: 1, to: ["coordinator"] }),
			post(3, "worker-2", { kind: "brief", to: ["worker-1"] }),
			post(4, "worker-1", { kind: "reject", ref: 3, to: ["worker-2"] }),
		];
		const refused = unanswered(posts, "coordinator");
		expect(refused).toEqual([{ seq: 2, by: "worker-1", asked: 1 }]);
		expect(stillMissing(now({ refused }))).toEqual([
			{
				text: "@worker-1 refused #1 in #2, and @coordinator has not answered it: post a corrected brief to @worker-1 with ref 2, or say there why that work is dropped.",
				who: ["coordinator"],
			},
		]);
		// A word about it, a later brief to that member, or another agent's corrected brief answers it.
		for (const answer of [
			post(5, "coordinator", { ref: 2 }),
			post(5, "coordinator", { kind: "brief", to: ["worker-1"] }),
			post(5, "worker-2", { kind: "brief", ref: 2, to: ["worker-1"] }),
		])
			expect(unanswered([...posts, answer], "coordinator")).toEqual([]);
		expect(unanswered([...posts, post(5, "worker-2", { ref: 2 })], "coordinator")).toHaveLength(1);
	});

	it("is work, before there is any to sign off", () => {
		const none = now({ work: { kind: "commits", branch: "team", pieces: [], makers: [] }, checks: [] });
		expect(stillMissing(none)).toEqual([
			{
				text: "No member has landed a commit on `team` yet.",
				who: ["worker-1", "worker-2", "worker-3"],
			},
		]);
	});

	it("is the sign-off of each verifier that runs, on the last commit, tested there and named", () => {
		const missing = "@verifier has not signed off on the last commit of `team` (bbbbbbb): ";
		for (const [checks, why] of [
			[[], "a sign-off is a post to @coordinator with kind result that names bbbbbbb"],
			[[check({ at: A })], "its last sign-off (#9) was posted with its checkout at aaaaaaa, so it covers that"],
			[[check({ ran: false })], "its last sign-off (#9) was posted at bbbbbbb, but none of its commands ran there"],
			[[check({ named: false })], "its last sign-off (#9) was made at bbbbbbb but must name that commit."],
			[[check({ found: "good", review: "1", of: [A] })], "its last review (#9) was not of all the work."],
		] as [Check[], string][]) {
			const gaps = stillMissing(now({ checks }));
			expect(gaps).toHaveLength(1);
			expect(gaps[0]!.text).toContain(missing + why);
			expect(gaps[0]!.who).toEqual(["verifier"]);
		}
		// Another's review takes the place of no verifier that runs, and a second verifier signs off too.
		const other = check({ by: "worker-3", asked: true, found: "good" });
		expect(who(now({ checks: [other] }))).toEqual([["verifier"]]);
		const two = now({ members: [...now().members, { id: "verifier-2", role: "verifier", runs: true }] });
		expect(who(two)).toEqual([["verifier-2"]]);
	});

	it("is the fix of a fault that a review found, and then a new review that finds it gone", () => {
		const fault = check({ found: "fault", authors: ["worker-1"], review: "1", of: [A] });
		// Nothing has changed since: whoever made it fixes it. Nobody is asked to sign off on it before that.
		expect(stillMissing(now({ checks: [fault] }))).toEqual([
			{
				text: "@verifier found a fault in #1: see #9. @worker-1 can fix it, and then it needs a new review that finds it good: a post with kind brief and review 1, to an agent that did not make it.",
				who: ["worker-1"],
			},
		]);
		expect(who(now({ checks: [fault] }, ["worker-1"]))).toEqual([["coordinator"]]);
		// There is a new commit: whoever found it looks again, or a verifier when that one is gone.
		const fixed = commits({ head: C, pieces: [...commits().pieces, { id: C, by: "worker-1" }] });
		const [again] = stillMissing(now({ work: fixed, checks: [fault] }));
		expect(again).toEqual({
			text: "@verifier found a fault in #1: see #9. There is new work since: @verifier checks whether it is gone, and posts a result with review good, or fault when it is not.",
			who: ["verifier"],
		});
		const theirs = { ...fault, by: "worker-3", asked: true };
		expect(who(now({ work: fixed, checks: [theirs] }))).toEqual([["worker-3"]]);
		expect(who(now({ work: fixed, checks: [theirs] }, ["worker-3"]))).toEqual([["verifier"]]);
		expect(who(now({ work: fixed, checks: [theirs] }, ["worker-3", "verifier"]))).toEqual([["coordinator"]]);

		// Whoever found it may take it back; another only once there is something new, and words alone never.
		const later = (more: Partial<Check>) =>
			texts(now({ work: fixed, checks: [fault, check({ seq: 10, at: C, ...more })] }));
		expect(later({ found: "good" })).toEqual([]);
		expect(later({})).toEqual([expect.stringContaining("found a fault in #1")]);
		const by3 = { by: "worker-3", asked: true, found: "good" as const };
		const good = check({ seq: 11, at: C });
		const standing = (c: Partial<Check>) =>
			texts(now({ work: fixed, checks: [fault, check({ seq: 10, ...by3, ...c }), good] }));
		expect(standing({ at: C })).toEqual([]);
		expect(standing({ at: B })).toHaveLength(1);
		// It has to be about the same work.
		expect(standing({ at: C, review: "2", of: [B] })).toHaveLength(1);
		expect(standing({ at: C, review: "2", of: [A, B] })).toEqual([]);
		expect(later({ found: "good", review: "2", of: [B] })).toEqual([expect.stringContaining("found a fault in #1")]);
	});

	it("is a review by agents that made none of the work, when no verifier runs any more", () => {
		const gone = (more: Partial<RunNow>, ...ids: string[]) => now(more, ["verifier", ...ids]);
		// What the verifier signed off before it went still counts.
		expect(stillMissing(gone({}))).toEqual([]);
		expect(stillMissing(gone({ checks: [] }))).toEqual([
			{
				text: "@verifier has not signed off on the last commit of `team` (bbbbbbb), and is not running any more. Ask @worker-3, who made none of the work, for a review: a post with kind brief and review all.",
				who: ["coordinator"],
			},
		]);
		const review = (more: Partial<Check>) => check({ by: "worker-3", asked: true, found: "good", ...more });
		expect(stillMissing(gone({ checks: [review({})] }))).toEqual([]);
		expect(stillMissing(gone({ checks: [review({ of: [A] }), review({ of: [B] })] }))).toEqual([]);
		for (const [c, why] of [
			[review({ by: "worker-1" }), "@worker-1's review (#9) is not enough: @worker-1 made some of the work itself."],
			[review({ at: A }), "@worker-3's review (#9) was made at aaaaaaa, so it says nothing of bbbbbbb."],
			[review({ of: [A] }), "@worker-3's review (#9) was not of all the work."],
		] as [Check, string][])
			expect(texts(gone({ checks: [c] }))).toEqual([
				expect.stringMatching(new RegExp(`${why.replace(/[().]/g, "\\$&")}$`)),
			]);
		// Nobody is left that can: a new agent could be.
		expect(texts(gone({ checks: [] }, "worker-3"))).toEqual([
			expect.stringContaining(
				"No one here can review it, since each has made some of it: suggest a new verifier with suggest_agent.",
			),
		]);
		expect(texts(gone({ checks: [], suggest: false }, "worker-3"))[0]).toMatch(/each has made some of it\.$/);
	});

	it("is, without git, each worker's files, and a check of them as they are", () => {
		const work: TeamWork = {
			kind: "folders",
			head: "h2",
			pieces: [{ id: "worker-1", by: "worker-1" }],
			makers: ["worker-1"],
			empty: ["worker-2"],
		};
		expect(stillMissing(now({ work, checks: [] }))).toEqual([
			{ text: "@worker-2's folder is empty.", who: ["worker-2"] },
			{
				text: "@verifier has not signed off (a post to @coordinator with kind result).",
				who: ["verifier"],
			},
		]);
		const all = { ...work, empty: [] };
		const gap = { text: "app.py is not in its folder.", who: ["coordinator"] };
		const of = (c: Partial<Check>) => stillMissing(now({ work: all, checks: [check({ at: "h2", ...c })] }));
		expect(of({})).toEqual([]);
		expect(of({ at: "h1" })[0]!.text).toBe("Files in the workers' folders changed after @verifier's sign-off (#9).");
		expect(of({ gap })).toEqual([
			{ text: `@verifier's sign-off (#9) does not count: ${gap.text}`, who: ["coordinator"] },
		]);
		expect(of({ ran: false })[0]!.text).toContain("so that command did not run on them");
	});

	it("is, in a checkout that all share, a verifier's word", () => {
		const shared = (checks: Check[], gone: string[] = []) =>
			stillMissing(now({ work: { kind: "checkout" }, checks, free: [] }, gone));
		expect(shared([check()])).toEqual([]);
		expect(shared([])).toEqual([
			{
				text: "@verifier has not signed off yet (a post to @coordinator with kind result).",
				who: ["verifier"],
			},
		]);
		expect(shared([], ["verifier"])[0]!.text).toContain("who made what is not known: suggest a new verifier");
	});
});

describe("what a run without a coordinator still lacks", () => {
	const alone = (more: Partial<RunNow> = {}, gone: string[] = []) =>
		now({ lead: "user", checks: [check({ found: "good" })], ...more }, gone);

	it("is first the user's answers, and a result for each task that was given out", () => {
		expect(stillMissing(alone())).toEqual([]);
		// Whoever signs off is not asked before the rest is done, and neither is one that has a task to check it.
		const checks: Check[] = [];
		expect(stillMissing(alone({ checks, tasks: [task(1, "worker-1"), task(3, "verifier")] }))).toEqual([
			{
				text: "#1 has no result: @worker-1 goes on with it, or posts what came of it with kind result and ref 1.",
				who: ["worker-1"],
			},
		]);
		expect(
			stillMissing(alone({ checks, questions: [{ seq: 5, from: "worker-1" }], tasks: [task(1, "worker-1")] })),
		).toEqual([{ text: "@worker-1 waits for the user's answer to #5.", who: [] }]);
		const refused = { state: "rejected", refusal: 6 } as const;
		expect(who(alone({ tasks: [task(1, "worker-1", refused)] }))).toEqual([[]]);
		expect(who(alone({ tasks: [task(4, "worker-1", { ...refused, from: "worker-2" })] }))).toEqual([["worker-2"]]);
		expect(who(alone({ tasks: [task(1, "tester", { outside: true })] }))).toEqual([[]]);
	});

	it("gives the task of an agent that is gone to another, but not a review: the sign-off may come from anyone", () => {
		const failed = { state: "failed" } as const;
		const gone = (tasks: Unfinished[], ...ids: string[]) => stillMissing(alone({ tasks }, ["worker-1", ...ids]));
		expect(gone([task(1, "worker-1", failed), task(2, "worker-2")])[0]).toEqual({
			text: "@worker-1 is not running any more, and #1 has no result: @worker-3 takes it on, and posts what came of it with kind result and ref 1.",
			who: ["worker-3"],
		});
		// With nobody left to take it on, the run cannot go on.
		expect(gone([task(1, "worker-1", failed)], "worker-2", "worker-3")).toEqual([
			{ text: "@worker-1 is not running any more, and #1 has no result.", who: ["worker-1"] },
		]);
		expect(gone([task(4, "worker-1", { ...failed, review: "all" })])).toEqual([]);
		// One that is still there answers it.
		expect(stillMissing(alone({ tasks: [task(4, "worker-3", { review: "1" })] }))).toEqual([
			{
				text: "#4 has no result: @worker-3 makes the review, or posts what came of it with kind result, ref 4 and review good or fault.",
				who: ["worker-3"],
			},
		]);
	});

	it("is a sign-off that says that the work is good: nobody there judges words", () => {
		const [gap] = stillMissing(alone({ checks: [check()] }));
		expect(gap).toEqual({
			text: "@verifier has not signed off on the last commit of `team` (bbbbbbb): its last sign-off (#9) does not say whether the work is good. It posts that again with review good, or fault when something is wrong.",
			who: ["verifier"],
		});
		expect(texts(alone({ checks: [] }))[0]).toContain(
			"a sign-off is a post with kind result and review good, made while",
		);
		// The verifier's words do not count when it is gone, either.
		expect(texts(alone({ checks: [check()] }, ["verifier"]))[0]).toContain("Ask @worker-3");
	});

	it("asks a member for what a coordinator would do, and no one when nobody can", () => {
		const gone = (more: Partial<RunNow>, ...ids: string[]) => who(alone({ checks: [], ...more }, ["verifier", ...ids]));
		// Whoever made the latest work asks for its review, and not the one that is to make it.
		expect(gone({})).toEqual([["worker-2"]]);
		expect(gone({}, "worker-2")).toEqual([["worker-1"]]);
		expect(gone({}, "worker-1", "worker-2")).toEqual([["verifier"]]);
		// Nobody is free: one of them suggests a new agent, if the user wants to be asked.
		expect(gone({}, "worker-3")).toEqual([["worker-2"]]);
		expect(gone({ suggest: false }, "worker-3")).toEqual([["verifier"]]);

		const fault = check({ found: "fault", authors: ["worker-1"] });
		expect(who(alone({ checks: [fault] }))).toEqual([["worker-1"]]);
		// Its author is gone: another worker fixes it, and not the one that is to look at it again.
		expect(who(alone({ checks: [fault] }, ["worker-1"]))).toEqual([["worker-2"]]);
		expect(who(alone({ checks: [{ ...fault, by: "worker-2" }] }, ["worker-1"]))).toEqual([["worker-3"]]);
		// A fault is fixed while others are still at their tasks.
		expect(who(alone({ checks: [fault], tasks: [task(2, "worker-2")] }))).toEqual([["worker-2"], ["worker-1"]]);
	});
});

// Each test here runs dozens of git processes, which take a while on a busy machine.
describe("which checks count", { timeout: 60_000 }, () => {
	const cleanups: (() => unknown)[] = [];
	afterEach(async () => {
		for (const fn of cleanups.splice(0).reverse()) await fn();
	});
	const IDS = ["worker-1", "worker-2", "worker-3", "verifier"];

	/** A board whose coordinator gave worker-1 task #1 and worker-2 task #2, and the reviews of that work. */
	async function reviewsOf(team: ReviewsHost["team"], place: (id: string) => Pick<Reviewer, "cwd" | "worktree">) {
		const h = newHost();
		cleanups.push(() => h.remove());
		const run = await startRun(h, ["coordinator", ...IDS]);
		cleanups.push(() => run.end());
		const scratch = mkdtempSync(join(tmpdir(), "swarm-scratch-"));
		cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
		const gone = new Set<string>();
		const reviews = new Reviews({
			board: run.board,
			lead: "coordinator",
			tasks: () => run.files.reviews!,
			members: () =>
				IDS.map((id) => ({
					id,
					verifier: id === "verifier",
					...place(id),
					scratch: join(scratch, id),
					runs: !gone.has(id),
				})),
			team,
		});
		run.board.subscribe((e) => reviews.onPost(e));
		for (const id of ["worker-1", "worker-2"])
			run.board.postSync("coordinator", { kind: "brief", to: [id], text: `The work of ${id}` });
		/** Post as `id`'s own session does (controller.ts): checked first, and answered with a note, if any. */
		const post = async (id: string, draft: Draft, ran: Parameters<Reviews["ranOn"]>[1] = {}) => {
			await reviews.check(id, draft, ran);
			const { entry } = await run.member(id).post(draft);
			return { entry, note: await reviews.ranOn(entry, ran) };
		};
		/** `id` has been told of all the posts so far. */
		const told = (id: string) => run.board.markRead(id, run.board.entries.length);
		const brief = (to: string, review: string, more: Partial<Draft> = {}): Draft => ({
			kind: "brief",
			to: [to],
			text: "Please check it",
			review,
			...more,
		});
		return { run, reviews, scratch, gone, post, told, brief };
	}

	async function inGit() {
		const t = await repository(IDS);
		const team = { root: t.root, branch: t.branch, base: t.base };
		const r = await reviewsOf(
			() => team,
			(id) => ({ cwd: t.at(id), worktree: t.at(id) }),
		);
		return { ...t, ...r, tip: () => t.git("root", "rev-parse", t.branch) };
	}

	it("asks for a review only of an agent that made none of the work", async () => {
		const t = await inGit();
		t.commit("worker-1", "a.py", "a\n", "Add a");
		t.land("worker-1");
		t.git("worker-2", "merge", "-q", "--ff-only", t.branch);
		t.commit("worker-2", "b.py", "b\n", "Add b");
		t.land("worker-2");
		const one = "nobody signs off their own work. Ask one of @worker-3 and @verifier.";
		await expect(t.post("worker-1", t.brief("worker-2", "all"))).rejects.toThrow(
			`Post not sent: @worker-2 made some of all the work itself, and ${one}`,
		);
		await expect(t.post("coordinator", t.brief("worker-1", "1"))).rejects.toThrow("@worker-1 made some of #1 itself");
		await expect(t.post("worker-1", t.brief("worker-1", "2"))).rejects.toThrow();
		// Its own part it does not check, but another's it does.
		expect((await t.post("worker-1", t.brief("worker-2", "1"))).entry).toMatchObject({ review: "1", to: ["worker-2"] });
		// Whoever changes the same file is an author of it too, though it has landed nothing of that.
		t.commit("worker-3", "a.py", "a, better\n", "Improve a");
		await expect(t.post("coordinator", t.brief("worker-3", "1"))).rejects.toThrow("@worker-3 made some of #1 itself");
		await expect(t.post("coordinator", t.brief("worker-3", t.git("worker-1", "rev-parse", "HEAD")))).rejects.toThrow(
			"@worker-3 made some of commit",
		);
		// One that is gone is not named, and one that is not a member cannot be asked.
		t.gone.add("verifier");
		await expect(t.post("worker-1", t.brief("coordinator", "all"))).rejects.toThrow(
			"a review by @coordinator would not count, since it does not work where the team's work can be checked. No other member of this run can: suggest a new agent for it.",
		);
		for (const [review, why] of [
			["9", "#9 belongs to no task. Set review to the number of the brief that asked for the work."],
			["3", "#3 is a review itself. Set review to the task that it checks, or to all."],
			["abcdef1", "there is no commit abcdef1 here."],
			[t.base, "was there before this run, so it is not the team's work."],
		])
			await expect(t.post("worker-1", t.brief("verifier", review!)), review).rejects.toThrow(why);
	});

	it("takes a review as good only from whoever was asked, and ran something on that work", async () => {
		const t = await inGit();
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		const good = { kind: "result", text: "It works", review: "good" } as const;
		await expect(t.post("worker-3", good, { tested: a })).rejects.toThrow("nobody asked you for a review.");
		await t.post("worker-1", t.brief("worker-3", "1"));
		await expect(t.post("worker-3", { kind: "result", text: "Looks fine" })).rejects.toThrow(
			"#3 asks you for a review of #1. Set review to good, or to fault when something is wrong, and post this again with ref 3.",
		);
		await expect(t.post("worker-3", good, { tested: a })).rejects.toThrow(
			"nothing of #1 is on `swarm/run/main` yet. Whoever makes it lands it first, or asks for a review of a commit.",
		);
		t.land("worker-1");
		// Its last command ran at another commit, or with files changed there: then its process names none.
		const steps = "Run git checkout --detach swarm/run/main, run the checks there, and post this again right after";
		await expect(t.post("worker-3", good)).rejects.toThrow(steps);
		const at = (tested: string) => t.post("worker-3", { ...good, review: `good ${tested}` }, { tested });
		await expect(at(t.base)).rejects.toThrow("which does not have #1");
		// A review of all the work is made at a commit of the team's, and not at one of its own.
		await t.post("worker-1", t.brief("worker-2", "all"));
		t.told("worker-2");
		const own = t.commit("worker-2", "c.py", "c\n", "Try something");
		await expect(t.post("worker-2", { ...good, review: `good ${own}` }, { tested: own })).rejects.toThrow(
			"which is no commit of `swarm/run/main`.",
		);
		t.git("worker-2", "reset", "-q", "--hard", t.base);
		// Whoever has two reviews to answer says which one this is.
		await t.post("coordinator", t.brief("worker-3", "1"));
		t.told("worker-3");
		await expect(at(a)).rejects.toThrow("you have 2 open reviews, #3 and #5: set ref to the number of the one");
		await t.post("worker-3", { ...good, ref: 5, review: `good ${a}` }, { tested: a });
		// A fault is worth knowing, however it was found.
		await t.post("worker-3", { kind: "result", text: "a.py prints nothing", review: "fault" });
		const { entry, note } = await at(a);
		expect(entry).toMatchObject({ to: ["worker-1"], review: `good ${a}` });
		expect(note).toBeUndefined();
		// More has landed since: it is a review of that commit, and says nothing of the rest.
		t.commit("worker-2", "b.py", "b\n", "Add b");
		t.git("worker-2", "pull", "-q", "--rebase", ".", t.branch);
		t.land("worker-2");
		expect((await at(a)).note).toContain("which is still to be checked before the run can end.");
		// Who made any of it may not say that it is good, though it was asked before.
		t.commit("worker-3", "a.py", "a, better\n", "Improve a");
		await expect(at(a)).rejects.toThrow("you made some of #1 yourself, and nobody signs off their own work.");
	});

	it("knows what each check was of, who made the work, and who could still check it", async () => {
		const t = await inGit();
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		t.land("worker-1");
		await t.post("worker-1", t.brief("worker-3", "1"));
		await t.post("worker-3", { kind: "result", text: "Good", review: `good ${a}` }, { tested: a });
		t.git("verifier", "checkout", "-q", "--detach", a);
		await t.post(
			"verifier",
			{ kind: "result", to: ["coordinator"], text: `All good at ${a.slice(0, 7)}` },
			{ tested: a },
		);
		// What it tells a teammate is no sign-off: that goes to whoever gave out the work.
		await t.post("verifier", { kind: "result", to: ["worker-1"], text: "I ran your part" }, { tested: a });
		const facts = await t.reviews.facts();
		expect(facts.work).toEqual({
			kind: "commits",
			branch: t.branch,
			head: a,
			pieces: [{ id: a, by: "worker-1" }],
			makers: ["worker-1"],
		});
		expect(facts.free).toEqual(["worker-2", "worker-3", "verifier"]);
		expect(facts.checks).toEqual([
			{
				seq: 4,
				by: "worker-3",
				found: "good",
				review: "1",
				of: [a],
				asked: true,
				at: a,
				ran: true,
				named: true,
				authors: ["worker-1"],
			},
			{
				seq: 5,
				by: "verifier",
				review: "all",
				of: "all",
				asked: false,
				at: a,
				ran: true,
				named: true,
				authors: ["worker-1"],
			},
		]);
	});

	it("tells a verifier why its sign-off does not count, and what its checkout has that no one committed", async () => {
		const t = await inGit();
		const signs = (text: string, tested?: string) =>
			t.post("verifier", { kind: "result", to: ["coordinator"], text }, tested ? { tested } : {});
		expect((await signs("All good", t.base)).note).toBe(
			"No one has landed a commit on `swarm/run/main` yet, so there is nothing to sign off, and this does not count. Call swarm_wait: a handoff wakes you.",
		);
		const verdict = (review: string, at: string) =>
			t.post(
				"verifier",
				{ kind: "result", to: ["coordinator"], text: "Checked", review: `${review} ${at}` },
				{ tested: at },
			);
		await expect(verdict("good", t.base)).rejects.toThrow(
			"no one has landed a commit on `swarm/run/main` yet, so there is nothing to check.",
		);
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		t.land("worker-1");
		expect((await signs("All good", t.base)).note).toContain(`so this sign-off does not count for ${a.slice(0, 7)}.`);
		t.git("verifier", "checkout", "-q", "--detach", a);
		expect((await signs("All good", t.base)).note).toContain(`nothing you ran tested ${a.slice(0, 7)}`);
		expect((await signs("All good", a)).note).toBeUndefined();
		writeFileSync(join(t.at("verifier"), "answer.txt"), "42\n");
		const extra = `Your checkout also has changes that are not in ${a.slice(0, 7)}: answer.txt.`;
		expect((await signs("All good", a)).note).toContain(extra);
		expect((await verdict("good", a)).note).toContain(extra);
		// It was moved to another commit after its last command, so what it has there now is not what it checked.
		t.git("verifier", "checkout", "-q", "--detach", t.base);
		await expect(verdict("good", a)).rejects.toThrow("with your checkout still there, and none ran so.");
		t.git("verifier", "checkout", "-q", "--detach", a);
		// Its words do not take back a fault that it found.
		await verdict("fault", a);
		expect((await signs("All good now", a)).note).toContain("If it is gone, post this again with review good.");
	});

	it("without git, goes by the files that a reviewer ran something on", async () => {
		const root = mkdtempSync(join(tmpdir(), "swarm-folders-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		for (const id of IDS) mkdirSync(join(root, id));
		const t = await reviewsOf(
			() => "folders",
			(id) => ({ cwd: join(root, id) }),
		);
		const save = (id: string, path: string, text: string) => writeFileSync(join(root, id, path), text);
		save("worker-1", "a.py", "a\n");
		await expect(t.post("coordinator", t.brief("worker-3", A))).rejects.toThrow("this run has no team branch");
		await expect(t.post("worker-2", t.brief("worker-1", "1"))).rejects.toThrow("@worker-1 made some of #1 itself");
		await t.post("worker-1", t.brief("worker-3", "1"));

		// It checks a copy, in a folder of its scratch folder that is for that.
		const copy = join(t.scratch, "worker-3", "review");
		mkdirSync(copy, { recursive: true });
		const good = { kind: "result", text: "Good", review: "good" } as const;
		const files = () => Object.fromEntries(folderFiles(copy));
		const ran = () => ({ ran: { before: files(), after: files() } });
		await expect(t.post("worker-3", good, ran())).rejects.toThrow(
			"a.py (@worker-1's) is not in $TMPDIR/review. Copy them there unchanged (mkdir -p $TMPDIR/review && cp -r",
		);
		cpSync(join(root, "worker-1"), copy, { recursive: true });
		// Copied by the command that ran the checks, maybe after them: they may have run on nothing.
		await expect(t.post("worker-3", good, { ran: { before: {}, after: files() } })).rejects.toThrow(
			"a.py (@worker-1's) is not in $TMPDIR/review.",
		);
		const { entry } = await t.post("worker-3", good, ran());
		expect(entry).toMatchObject({ review: "good", to: ["worker-1"] });
		expect(t.reviews.checked(entry.seq)).toEqual(files());
		const { work, checks, free } = await t.reviews.facts();
		// Whoever was asked for work has to have files; whoever was only asked for a review has none to save.
		expect(work).toMatchObject({ kind: "folders", makers: ["worker-1"], empty: ["worker-2"] });
		expect(checks).toMatchObject([{ by: "worker-3", found: "good", of: ["worker-1"], ran: true }]);
		expect(free).toEqual(["worker-2", "worker-3", "verifier"]);
	});

	it("in a checkout that all share, is a verifier's", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-shared-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const t = await reviewsOf(
			() => "checkout",
			() => ({ cwd }),
		);
		await expect(t.post("worker-1", t.brief("worker-3", "all"))).rejects.toThrow(
			"the members of this run share one checkout, so who made what is not known, and only a verifier can review it. Ask @verifier.",
		);
		await t.post("worker-1", t.brief("verifier", "all"));
		await t.post("verifier", { kind: "result", text: "Good", review: "good" });
		expect(await t.reviews.facts()).toMatchObject({
			work: { kind: "checkout" },
			checks: [{ by: "verifier", found: "good", of: "all" }],
			free: ["verifier"],
		});
	});
});
