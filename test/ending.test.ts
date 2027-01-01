// When a run may end (src/controller/ending.ts), by facts alone, and which checks of the work count toward
// that (src/controller/reviews.ts), with real repositories and folders but without Pi. Real members review
// real work in test/controller.test.ts and test/no-coordinator.test.ts.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Unfinished } from "../src/board/tasks.ts";
import {
	type Check,
	type RunNow,
	stillMissing,
	type TeamWork,
	unanswered,
	whoWaits,
} from "../src/controller/ending.ts";
import { folderFiles } from "../src/controller/folders.ts";
import { type Reviewer, Reviews, type ReviewsHost } from "../src/controller/reviews.ts";
import { Sharing } from "../src/controller/sharing.ts";
import { copyNow } from "../src/copy.ts";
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
	free: ["worker-3", "verifier"].filter((id) => !gone.includes(id)).map((id) => ({ id, closed: [] })),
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
			[
				[check({ at: A })],
				"its last sign-off (#9) was posted with its checkout at aaaaaaa, so it covers that commit, not bbbbbbb. @mention it to check bbbbbbb (each wake moves its checkout there) and to sign off with a post to @coordinator with kind result: a message does not count.",
			],
			[
				[check({ ran: false })],
				"its last sign-off (#9) was posted at bbbbbbb, but none of its commands ran on the files of that commit",
			],
			[[check({ named: false })], "its last sign-off (#9) was made at bbbbbbb but must name that commit."],
			[[check({ found: "good", review: "1", of: [A] })], "its last review (#9) was not of all the work."],
		] as [Check[], string][]) {
			const gaps = stillMissing(now({ checks }));
			expect(gaps).toHaveLength(1);
			expect(gaps[0]!.text).toContain(missing + why);
			expect(gaps[0]!.who).toEqual(["verifier"]);
		}
		// Another's review takes the place of no verifier that runs, and a second verifier signs off too.
		const other = check({ by: "worker-3", found: "good" });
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
		const theirs = { ...fault, by: "worker-3" };
		expect(who(now({ work: fixed, checks: [theirs] }))).toEqual([["worker-3"]]);
		expect(who(now({ work: fixed, checks: [theirs] }, ["worker-3"]))).toEqual([["verifier"]]);
		expect(who(now({ work: fixed, checks: [theirs] }, ["worker-3", "verifier"]))).toEqual([["coordinator"]]);

		// Whoever found it may take it back; another only once there is something new, and words alone never.
		const later = (more: Partial<Check>) =>
			texts(now({ work: fixed, checks: [fault, check({ seq: 10, at: C, ...more })] }));
		expect(later({ found: "good" })).toEqual([]);
		expect(later({})).toEqual([expect.stringContaining("found a fault in #1")]);
		const by3 = { by: "worker-3", found: "good" as const };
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
		// It sees no work that was not opened to it: an agent that was shown all of it comes first.
		const shown = (closed: Record<string, string[]>) =>
			texts(gone({ checks: [], free: Object.entries(closed).map(([id, c]) => ({ id, closed: c })) }))[0];
		expect(shown({ "worker-3": ["worker-1", "worker-2"] })).toMatch(
			/Ask @worker-3, who made none of the work, for a review: a post with kind brief and review all\. It sees only work that was opened to it, so @worker-1 and @worker-2 each send it a copy, in a post with copy true\.$/,
		);
		expect(shown({ "worker-3": ["worker-1"], "worker-4": [] })).toMatch(
			/Ask @worker-4, who made none of the work, for a review: a post with kind brief and review all\.$/,
		);
		const review = (more: Partial<Check>) => check({ by: "worker-3", found: "good", ...more });
		expect(stillMissing(gone({ checks: [review({})] }))).toEqual([]);
		expect(stillMissing(gone({ checks: [review({ of: [A] }), review({ of: [B] })] }))).toEqual([]);
		for (const [c, why] of [
			[review({ by: "worker-1" }), "@worker-1's review (#9) is not enough: @worker-1 made some of the work itself."],
			[review({ at: A }), "@worker-3's review (#9) was made at aaaaaaa, so it says nothing of bbbbbbb."],
			[review({ of: [A] }), "@worker-3's review (#9) was not of all the work."],
			[
				review({ of: [A], partial: true }),
				"@worker-3's review (#9) does not count for the work of @worker-2, which was not opened to @worker-3.",
			],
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
			unsent: [],
		};
		expect(stillMissing(now({ work, checks: [] }))).toEqual([
			{ text: "@worker-2's folder is empty.", who: ["worker-2"] },
			{
				text: "@verifier has not signed off (a post to @coordinator with kind result).",
				who: ["verifier"],
			},
		]);
		// Two workers with different files at one path: whatever a verifier finds, only they can change that.
		const split = { text: "@worker-1 and @worker-2 have different versions of a.py", who: ["worker-1", "worker-2"] };
		const both: TeamWork = { ...work, empty: [], makers: split.who, split };
		const one = {
			text: `${split.text}, and nobody can sign off while the run would deliver more than one. Whoever does not own the file deletes it from its folder, or puts its author's version there, then sends a new copy.`,
			who: split.who,
		};
		expect(stillMissing(now({ work: both, checks: [] }))).toEqual([one]);
		expect(stillMissing(now({ work: both, checks: [check({ at: "h2", of: "all" })] }))).toEqual([one]);
		const fault = check({ seq: 12, found: "fault", at: "h1", of: ["worker-1"] });
		expect(stillMissing(now({ work: both, checks: [fault] }))).toEqual([
			one,
			{
				text: "@verifier found a fault in the work: see #12. There is new work since, to be checked once there is one version of each file.",
				who: [],
			},
		]);
		expect(who(now({ work: both, checks: [] }, ["worker-2"]))).toEqual([["worker-1"]]);
		expect(who(now({ work: both, checks: [] }, split.who))).toEqual([["coordinator"]]);
		// Nobody has to check the work of a plan without a verifier.
		expect(stillMissing(now({ work: both, checks: [], members: now().members.slice(0, 3) }))).toEqual([]);
		// A verifier checks what the workers send it, and they are the ones to send it.
		const unsent = (...by: string[]) => {
			const late = { ...work, empty: [], unsent: by.map((id) => ({ by: id, to: "verifier" })) };
			return stillMissing(now({ work: late, checks: [] }, ["worker-3"]));
		};
		expect(unsent("worker-1")).toEqual([
			{
				text: "@verifier cannot check all the files yet: @worker-1 has not sent it a copy of its own as they are now (a post to @verifier with copy true).",
				who: ["worker-1"],
			},
		]);
		expect(unsent("worker-1", "worker-2")).toMatchObject([{ who: ["worker-1", "worker-2"] }]);
		// Nobody can ask one that is gone, whose folder is open.
		expect(unsent("worker-3")).toMatchObject([{ who: ["verifier"] }]);
		const all = { ...work, empty: [] };
		const gap = { text: "app.py is not in its folder.", who: ["coordinator"] };
		const of = (c: Partial<Check>) => stillMissing(now({ work: all, checks: [check({ at: "h2", ...c })] }));
		expect(of({})).toEqual([]);
		expect(of({ at: "h1" })[0]!.text).toBe(
			"Files in the workers' folders changed after @verifier's sign-off (#9). It checks them again, and signs off with a post to @coordinator with kind result: a message does not count.",
		);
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
			stillMissing(
				alone({ checks, questions: [{ seq: 5, from: "worker-1", of: ["user"] }], tasks: [task(1, "worker-1")] }),
			),
		).toEqual([{ text: "@worker-1 waits for the user's answer to #5.", who: [] }]);
		const refused = { state: "rejected", refusal: 6 } as const;
		expect(who(alone({ tasks: [task(1, "worker-1", refused)] }))).toEqual([[]]);
		expect(who(alone({ tasks: [task(4, "worker-1", { ...refused, from: "worker-2" })] }))).toEqual([["worker-2"]]);
		const far = { outside: true } as const;
		expect(stillMissing(alone({ tasks: [task(1, "tester", far), task(2, "", far)] }))).toEqual([
			{ text: "#1 is with @tester, an agent outside this run, and has no result.", who: [] },
			{ text: "#2 is with an agent outside this run, and has no result.", who: [] },
		]);
		const lost = { ...far, state: "failed" } as const;
		expect(
			stillMissing(alone({ tasks: [task(1, "tester", lost), task(2, "tester", { ...lost, from: "worker-2" })] })),
		).toEqual([
			{ text: "#1 has no result, and none comes from @tester, an agent outside this run.", who: [] },
			{
				text: "#2 has no result, and none comes from @tester, an agent outside this run: @worker-2 does that work, or gives it to another, and posts what came of it with kind result and ref 2.",
				who: ["worker-2"],
			},
		]);
	});

	it("is the answers that may still come from outside the run, each with who may give it", () => {
		const q = (from: string, ...of: string[]) => ({ seq: 5, from, of });
		expect(
			stillMissing(
				alone({ questions: [q("worker-1", "tester"), q("worker-2", "user", "tester")], tasks: [task(1, "worker-1")] }),
			),
		).toEqual([
			{ text: "@worker-1 waits for @tester's answer to #5, from outside this run.", who: [] },
			{ text: "@worker-2 waits for the user's or @tester's answer to #5, from outside this run.", who: [] },
		]);
		expect(whoWaits(q("worker-1", "tester"), "worker-1")).toBe(
			"you wait for @tester's answer to #5, from outside this run",
		);
		expect(whoWaits(q("worker-1", "user"), "worker-2")).toBe("@worker-1 waits for the user's answer to #5");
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
		// Whoever asks opens its own work with that, so only the others have to send a copy of theirs.
		const shown = (...closed: string[]) =>
			texts(alone({ checks: [], free: [{ id: "worker-3", closed }] }, ["verifier"]))[0];
		expect(shown("worker-1", "worker-2")).toMatch(
			/review all\. It sees only work that was opened to it, so @worker-1 sends it a copy, in a post with copy true\.$/,
		);
		expect(shown("worker-2")).toMatch(/review all\.$/);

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
	async function reviewsOf(
		team: ReviewsHost["team"],
		place: (id: string) => Pick<Reviewer, "cwd" | "worktree">,
		workers = ["worker-1", "worker-2"],
	) {
		const h = newHost();
		cleanups.push(() => h.remove());
		const run = await startRun(h, ["coordinator", ...IDS]);
		cleanups.push(() => run.end());
		const scratch = mkdtempSync(join(tmpdir(), "swarm-scratch-"));
		cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
		const gone = new Set<string>();
		// What the members have opened to each other, by their posts, as in a run (controller.ts).
		const runDir = mkdtempSync(join(tmpdir(), "swarm-run-"));
		cleanups.push(() => rmSync(runDir, { recursive: true, force: true }));
		const workOf = (id: string) => {
			const { cwd, worktree } = place(id);
			if (id === "verifier" || team() === "checkout") return undefined;
			return worktree ? { worktree } : { folder: cwd };
		};
		const sharing = new Sharing({ runDir, board: run.board, workOf, gone: () => [...gone] });
		for (const id of ["coordinator", ...IDS]) sharing.meet(id);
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
			opened: (owner, reader) => sharing.opened(owner, reader),
			filesSent: (owner, reader) => sharing.filesSent(owner, reader),
			team,
		});
		run.board.subscribe((e) => {
			sharing.onPost(e);
			reviews.onPost(e);
		});
		for (const id of workers) run.board.postSync("coordinator", { kind: "brief", to: [id], text: `The work of ${id}` });
		/** Post as `id`'s own session does (controller.ts): checked first, and answered with a note, if any. */
		const post = async (id: string, draft: Draft, ran: Parameters<Reviews["ranOn"]>[1] = {}) => {
			await reviews.check(id, draft, ran);
			await sharing.check(id, draft);
			const { entry } = await run.member(id).post(draft);
			return { entry, note: await reviews.ranOn(entry, ran) };
		};
		/** The draft with a copy of `id`'s work as it is now, as its own process makes it. */
		const withCopy = async (id: string, draft: Draft): Promise<Draft> => {
			const { cwd, worktree } = place(id);
			return { ...draft, copy: (await copyNow(worktree ? "commit" : "files", cwd)).copy };
		};
		/** `id` sends the others a copy of its work. */
		const sends = async (id: string, ...to: string[]) =>
			post(id, await withCopy(id, { to, text: "Here is a copy of my work" }));
		/** `id` has been told of all the posts so far. */
		const told = (id: string) => run.board.markRead(id, run.board.entries.length);
		const brief = (to: string, review: string, more: Partial<Draft> = {}): Draft => ({
			kind: "brief",
			to: [to],
			text: "Please check it",
			review,
			...more,
		});
		return { run, reviews, sharing, scratch, gone, post, withCopy, sends, told, brief };
	}

	async function inGit(workers?: string[]) {
		const t = await repository(IDS);
		const team = { root: t.root, branch: t.branch, base: t.base };
		const r = await reviewsOf(
			() => team,
			(id) => ({ cwd: t.at(id), worktree: t.at(id) }),
			workers,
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
		// Of two that are asked, one can. A small model reported a review of its own like that, and was told that no one could.
		const both = t.post("worker-1", { ...t.brief("verifier", "2"), to: ["verifier", "worker-2"] });
		await expect(both).rejects.toThrow(
			"Post not sent: @worker-2 made some of #2 itself, and nobody signs off their own work. Name only @verifier in to: the text can name the others. This post asks for a review: to say what you found in one, set review to good or fault.",
		);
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

	it("takes a review as good only from whoever ran something on that work", async () => {
		const t = await inGit();
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		const good = { kind: "result", text: "It works", review: "good" } as const;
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
		await t.post("worker-1", t.brief("worker-3", "1"));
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

	/** Two workers have landed a commit each, the second on top of the first. `opened`: each has sent the others a copy, in #3 and #4. */
	async function landedTwo(opened = true) {
		const t = await inGit();
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		t.land("worker-1");
		t.git("worker-2", "merge", "-q", "--ff-only", t.branch);
		const b = t.commit("worker-2", "b.py", "b\n", "Add b");
		t.land("worker-2");
		if (opened) {
			await t.sends("worker-1", "worker-2", "worker-3");
			await t.sends("worker-2", "worker-1", "worker-3");
		}
		/** `id` says what it found, after it ran something at the last commit. */
		const found = (id: string, verdict: "good" | "fault", ref?: number) =>
			t.post(
				id,
				{ kind: "result", text: "I ran it", review: `${verdict} ${b}`, ...(ref ? { ref } : {}) },
				{ tested: b },
			);
		return { ...t, a, b, found };
	}

	it("takes what a member found in the work of others, asked or not, once it says in whose", async () => {
		const t = await landedTwo();
		// Which work it is, nobody guesses: a model may mean its own.
		const which =
			"Set ref to the number of the task whose work it was: #1 (@worker-1). In a report on your own work, leave review out: others check that.";
		await expect(t.found("worker-2", "good")).rejects.toThrow(
			`Post not sent: this does not say which work you checked. ${which}`,
		);
		await expect(t.found("worker-2", "fault", 2)).rejects.toThrow(
			`Post not sent: #2 is your own work, and nobody signs off their own work. ${which}`,
		);
		await expect(t.found("worker-3", "good")).rejects.toThrow("whose work it was: #1 (@worker-1), #2 (@worker-2).");

		// A handoff is enough, and so is what the coordinator says to both: for each, that is about the other's work.
		const { entry: handoff } = await t.post("worker-1", { to: ["worker-2"], text: `a.py is at ${t.a}` });
		const { entry, note } = await t.found("worker-2", "good", handoff.seq);
		expect(entry).toMatchObject({ to: ["worker-1"], review: `good ${t.b}` });
		expect(note).toBe("This counts as a review of the work in #1 (@worker-1).");
		expect((await t.found("worker-3", "good", handoff.seq)).entry.to).toEqual(["worker-1"]);
		const both = t.run.board.postSync("coordinator", { to: ["worker-1", "worker-2"], text: "Check each other's part" });
		expect((await t.found("worker-1", "fault", both.seq)).entry.to).toEqual(["worker-2"]);
		expect((await t.reviews.facts()).checks).toMatchObject([
			{ by: "worker-2", found: "good", review: "1", of: [t.a], at: t.b, ran: true, named: true, authors: ["worker-1"] },
			{ by: "worker-3", found: "good", review: "1" },
			{ by: "worker-1", found: "fault", review: "2", of: [t.b], authors: ["worker-2"] },
		]);

		// It takes the same as when somebody had asked.
		await expect(t.post("worker-3", { kind: "result", text: "Good", review: "good", ref: 1 })).rejects.toThrow(
			"a review is of the commit that your last command ran at",
		);
		await expect(t.found("coordinator", "good", 1)).rejects.toThrow(
			"you do not work where the team's work can be checked, so this would not count.",
		);
		t.commit("worker-3", "a.py", "a, better\n", "Improve a");
		await expect(t.found("worker-3", "good", 1)).rejects.toThrow(
			"you made some of #1 yourself, and nobody signs off their own work. Leave review out, and say what you found in a message to whoever made the work.",
		);

		const alone = await inGit(["worker-1"]);
		await expect(alone.post("worker-1", { kind: "result", text: "It works", review: "good" })).rejects.toThrow(
			"nobody signs off their own work, and there is no task here that you have no part in. Leave review out,",
		);
	});

	it("signs the work off by what an agent with no part in it found, when no verifier is left", async () => {
		const t = await landedTwo();
		const missing = async () => texts(now(await t.reviews.facts(), ["verifier"]));
		await t.found("worker-3", "good", 1);
		expect(await missing()).toEqual([expect.stringContaining("@worker-3's review (#5) was not of all the work.")]);
		await t.found("worker-3", "good", 2);
		expect(await missing()).toEqual([]);
		// A fault that nobody asked for holds it up like any other.
		await t.found("worker-1", "fault", 2);
		expect(await missing()).toEqual([
			expect.stringMatching(/^@worker-1 found a fault in #2: see #7\. @worker-2 can fix it/),
		]);
	});

	it("tells the answer to a review that was asked for from what its author found elsewhere", async () => {
		const t = await landedTwo();
		await t.post("worker-1", t.brief("worker-3", "1"));
		const { entry: other } = await t.post("worker-2", { to: ["worker-3"], text: `b.py is at ${t.b}` });
		// The review itself is no work that anyone could check.
		await expect(t.found("worker-2", "good", 5)).rejects.toThrow("this does not say which work you checked.");
		// Both could be meant while the review is open.
		await expect(t.found("worker-3", "good", other.seq)).rejects.toThrow(
			"you have an open review, #5, of #1. Set ref to 5 to answer it, or to 2 if you checked the work of @worker-2.",
		);
		expect((await t.found("worker-3", "good", 2)).note).toBe("This counts as a review of the work in #2 (@worker-2).");
		// A Ref to the work that it was asked to check is an answer.
		const answer = await t.found("worker-3", "good", 1);
		expect(answer.entry.to).toEqual(["worker-1"]);
		expect(answer.note).toBeUndefined();
		await t.found("worker-3", "fault", other.seq);
		// Without a Ref, it is a further result of the last review.
		await t.found("worker-3", "good");
		const { checks } = await t.reviews.facts();
		expect(checks.map((c) => [c.found, c.review])).toEqual([
			["good", "2"],
			["good", "1"],
			["fault", "2"],
			["good", "1"],
		]);
		// A report on its own task is none, though a review is what its author still has to answer.
		await t.post("worker-1", t.brief("worker-2", "1"));
		t.told("worker-2");
		await expect(t.found("worker-2", "good", 2)).rejects.toThrow("#2 is your own work, and nobody signs off their own");
		expect((await t.found("worker-2", "good")).note).toBeUndefined();
	});

	it("a review of a commit says nothing of what its author made below it", async () => {
		const t = await landedTwo();
		await t.post("worker-2", t.brief("worker-1", t.b));
		t.told("worker-1");
		await t.found("worker-1", "good");
		const { checks } = await t.reviews.facts();
		expect(checks).toMatchObject([{ by: "worker-1", review: t.b, of: [t.b], authors: ["worker-2"] }]);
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
		// Whoever asked for a review has shown its work with that, for that review alone.
		expect(facts.free).toEqual([
			{ id: "worker-2", closed: ["worker-1"] },
			{ id: "worker-3", closed: ["worker-1"] },
			{ id: "verifier", closed: [] },
		]);
		expect(facts.checks).toEqual([
			{
				seq: 4,
				by: "worker-3",
				found: "good",
				review: "1",
				of: [a],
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
		// It mended the file that the team made: what it ran then, which is no commit, is not what the user gets.
		writeFileSync(join(t.at("verifier"), "a.py"), "a, mended\n");
		const mended =
			"your checkout has its own version of a.py, so what you ran is not what the user gets: that is only what is on `swarm/run/main`. If the work needs your change, do not sign off: post a result with review fault to whoever made it, and say what has to change. If it does not, run git checkout --force --detach swarm/run/main and the checks in one command, then post this again right after it.";
		expect((await signs("All good")).note).toBe(`This sign-off does not count: ${mended}`);
		await expect(
			t.post("verifier", { kind: "result", to: ["coordinator"], text: "Checked", review: "good" }),
		).rejects.toThrow(mended);
		t.git("verifier", "checkout", "-q", "--force", "--detach", "swarm/run/main");
		expect((await verdict("good", a)).note).toContain(extra);
		// It was moved to another commit after its last command, so what it has there now is not what it checked.
		t.git("verifier", "checkout", "-q", "--detach", t.base);
		await expect(verdict("good", a)).rejects.toThrow("with your checkout still there, and none ran so.");
		t.git("verifier", "checkout", "-q", "--detach", a);
		// Its words do not take back a fault that it found.
		await verdict("fault", a);
		expect((await signs("All good now", a)).note).toContain("If it is gone, post this again with review good.");
	});

	const ONLY_SAID =
		"This is a message, so it does not count as a sign-off. If you have checked all of the work and it is good, post that again with kind result and review good.";

	it("tells a verifier that has just tested the latest work that a message is no sign-off", async () => {
		const t = await inGit();
		const says = async (text: string, tested: string, to = "coordinator", id = "verifier") =>
			(await t.post(id, { to: [to], text }, { tested })).note;
		expect(await says(`I start at ${t.base.slice(0, 7)}`, t.base)).toBeUndefined();
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		t.land("worker-1");
		t.git("verifier", "checkout", "-q", "--detach", a);
		const sha = a.slice(0, 7);
		expect(await says(`Signed off at ${sha}`, a)).toBe(ONLY_SAID);
		// These are about something else: they name no commit, or come before its tests, or are not for the lead.
		expect(await says("Which input do you mean?", a)).toBeUndefined();
		expect(await says(`I will check ${sha}`, t.base)).toBeUndefined();
		expect(await says(`Is ${sha} all of it?`, a, "worker-1")).toBeUndefined();
		expect(await says(`${sha} is in`, a, "coordinator", "worker-1")).toBeUndefined();
		// Once it has said what it found there, it may write more about it.
		const found: Draft = { kind: "result", to: ["coordinator"], text: `Checked ${sha}`, review: `good ${a}` };
		await t.post("verifier", found, { tested: a });
		expect(await says(`As I said, ${sha} is good`, a)).toBeUndefined();
		// That was of another state of the work.
		const b = t.commit("worker-1", "b.py", "b\n", "Add b");
		t.land("worker-1");
		t.git("verifier", "checkout", "-q", "--detach", b);
		expect(await says(`Signed off at ${b.slice(0, 7)}`, b)).toBe(ONLY_SAID);
	});

	it("tells it so without git too, once it has run something on the workers' files", async () => {
		const root = mkdtempSync(join(tmpdir(), "swarm-folders-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		for (const id of IDS) mkdirSync(join(root, id));
		const t = await reviewsOf(
			() => "folders",
			(id) => ({ cwd: join(root, id) }),
		);
		const files = () => Object.fromEntries(folderFiles(join(root, "verifier")));
		const says = async (ran = { before: files(), after: files() }) =>
			(await t.post("verifier", { to: ["coordinator"], text: "All good" }, { ran })).note;
		expect(await says()).toBeUndefined();
		writeFileSync(join(root, "worker-1", "a.py"), "a\n");
		expect(await says()).toBeUndefined();
		cpSync(join(root, "worker-1"), join(root, "verifier"), { recursive: true });
		expect(await says({ before: {}, after: files() })).toBeUndefined();
		expect(await says()).toBe(ONLY_SAID);
	});

	it("tells a worker that sends its files when another has one of them too, and not the same", async () => {
		const root = mkdtempSync(join(tmpdir(), "swarm-folders-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		for (const id of IDS) mkdirSync(join(root, id));
		const t = await reviewsOf(
			() => "folders",
			(id) => ({ cwd: join(root, id) }),
		);
		const save = (id: string, path: string, text: string) => writeFileSync(join(root, id, path), text);
		const sends = async (id: string) =>
			(await t.post(id, await t.withCopy(id, { to: ["verifier"], text: "Here are my files" }))).note;
		save("worker-1", "table.py", "real\n");
		save("worker-2", "table.py", "stub\n");
		save("worker-3", "docs.md", "docs\n");
		// Only the verifier was told, and it can change neither: the run could not end.
		expect(await sends("worker-2")).toBe(
			"@worker-1 and @worker-2 have different versions of table.py, and nobody can sign off while the run would deliver more than one. Where the file is not yours, delete it from your folder, or put its author's version there, then send a new copy.",
		);
		expect(await sends("worker-3")).toBeUndefined();
		expect((await t.post("worker-2", { to: ["verifier"], text: "Which one do you need?" })).note).toBeUndefined();
		expect((await t.reviews.facts()).work).toMatchObject({
			split: { text: "@worker-1 and @worker-2 have different versions of table.py", who: ["worker-1", "worker-2"] },
		});
		// A verifier that is refused is told whom to tell: one that only heard of it went to sleep.
		await expect(
			t.post("verifier", { kind: "result", to: ["coordinator"], text: "All good", review: "good" }),
		).rejects.toThrow(
			"@worker-1 and @worker-2 have different versions of table.py, so there is no telling which one you checked, and only they can change that. Tell them in a post now:",
		);
		save("worker-2", "table.py", "real\n");
		expect(await sends("worker-2")).toBeUndefined();
		expect((await t.reviews.facts()).work).not.toHaveProperty("split");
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
		// Whoever asks for a review of its own files sends them along.
		await expect(t.post("worker-1", t.brief("worker-3", "1"))).rejects.toThrow(
			"Post not sent: @worker-3 cannot see your work, since no one does until you send a copy. Set copy to true in this post, and it goes along with it.",
		);
		await t.post("worker-1", await t.withCopy("worker-1", t.brief("worker-3", "1")));
		const theirs = t.sharing.filesSent("worker-1", "worker-3")[0]!.dir;

		// It checks a copy, in a folder of its scratch folder that is for that.
		const copy = join(t.scratch, "worker-3", "review");
		mkdirSync(copy, { recursive: true });
		const good = { kind: "result", text: "Good", review: "good" } as const;
		const files = () => Object.fromEntries(folderFiles(copy));
		const ran = () => ({ ran: { before: files(), after: files() } });
		await expect(t.post("worker-3", good, ran())).rejects.toThrow(
			`a.py (@worker-1's) is not in $TMPDIR/review. Copy them there unchanged (mkdir -p $TMPDIR/review && cp -r ${theirs}/. $TMPDIR/review/), run`,
		);
		cpSync(theirs, copy, { recursive: true });
		// Copied by the command that ran the checks, maybe after them: they may have run on nothing.
		await expect(t.post("worker-3", good, { ran: { before: {}, after: files() } })).rejects.toThrow(
			"a.py (@worker-1's) is not in $TMPDIR/review.",
		);
		const { entry } = await t.post("worker-3", good, ran());
		expect(entry).toMatchObject({ review: "good", to: ["worker-1"] });
		expect(t.reviews.checked(entry.seq)).toEqual(files());
		// Asked or not, it is the same.
		const mine = join(t.scratch, "worker-2", "review");
		const unasked = { ...good, ref: 1 };
		await expect(t.post("worker-2", unasked, ran())).rejects.toThrow("@worker-1 has not opened its work to you");
		await t.sends("worker-1", "worker-2");
		await expect(t.post("worker-2", unasked)).rejects.toThrow("a.py (@worker-1's) is not in $TMPDIR/review.");
		cpSync(copy, mine, { recursive: true });
		expect((await t.post("worker-2", unasked, ran())).note).toBe(
			"This counts as a review of the work in #1 (@worker-1).",
		);
		const { work, checks, free } = await t.reviews.facts();
		// Whoever was asked for work has to have files; whoever was only asked for a review has none to save.
		expect(work).toMatchObject({ kind: "folders", makers: ["worker-1"], empty: ["worker-2"] });
		expect(checks).toMatchObject([
			{ by: "worker-3", found: "good", of: ["worker-1"], ran: true },
			{ by: "worker-2", found: "good", of: ["worker-1"], ran: true },
		]);
		expect(work).toMatchObject({ unsent: [{ by: "worker-1", to: "verifier" }] });
		expect(free).toEqual([
			{ id: "worker-2", closed: [] },
			{ id: "worker-3", closed: [] },
			{ id: "verifier", closed: ["worker-1"] },
		]);

		// Its files changed after it sent them: whoever checks them needs a new copy.
		save("worker-1", "a.py", "a, better\n");
		await expect(t.post("worker-3", good, ran())).rejects.toThrow(
			"a.py (@worker-1's) is not the same in $TMPDIR/review. @worker-1 has not sent you a copy of its files as they are now: ask for one, then check that.",
		);
		await expect(t.post("worker-1", t.brief("worker-3", "1"))).rejects.toThrow("Set copy to true in this post");
		const signs = () => t.post("verifier", { kind: "result", to: ["coordinator"], text: "All good" });
		expect((await signs()).note).toContain(
			"@verifier did not check the workers' files as they are: a.py (@worker-1's) is not in its folder. @worker-1 has not sent @verifier a copy of its files as they are now, with a post to @verifier that has copy true.",
		);
		await t.sends("worker-1", "verifier");
		expect((await signs()).note).toContain(
			"It copies the files that each worker sent it into its own folder, unchanged",
		);
		expect((await t.reviews.facts()).work).toMatchObject({ unsent: [] });
		// A copy is of the files as they are now also when its author sent another one since.
		save("worker-1", "a.py", "a\n");
		await t.sends("worker-1", "verifier");
		save("worker-1", "a.py", "a, better\n");
		expect((await t.reviews.facts()).work).toMatchObject({ unsent: [] });
		// The folder of one that is gone is open, and has its last files.
		save("worker-1", "a.py", "a, the best\n");
		t.gone.add("worker-1");
		expect((await t.reviews.facts()).work).toMatchObject({ unsent: [] });
		await expect(t.post("worker-3", good, ran())).rejects.toThrow(`cp -r ${join(root, "worker-1")}/. $TMPDIR/review/`);
	});

	it("counts for the work that its author was shown, and for no other", async () => {
		const t = await landedTwo(false);
		const closed =
			"Post not sent: @worker-1 has not opened its work to you, and nobody reviews work that is not open to them. Ask @worker-1 to send you a copy or to share a space with you, check that, then post this again. If you only came across something, tell it in a message.";
		// It is on the team's branch, and the coordinator asks for it, but it is worker-1's to show.
		for (const verdict of ["good", "fault"] as const)
			await expect(t.found("worker-3", verdict, 1)).rejects.toThrow(closed);
		const { entry: ask } = await t.post("coordinator", t.brief("worker-3", "all"));
		await expect(t.found("worker-3", "good", ask.seq)).rejects.toThrow(
			"Post not sent: @worker-1 and @worker-2 have not opened their work to you,",
		);
		// The verifier is there to check what lands.
		t.git("verifier", "checkout", "-q", "--detach", t.b);
		await t.found("verifier", "good");
		expect((await t.reviews.facts()).checks).toMatchObject([{ by: "verifier", of: "all" }]);
		expect((await t.reviews.facts()).checks[0]).not.toHaveProperty("partial");

		// With a copy from one of the two, it is of that one's work.
		await t.sends("worker-1", "worker-3");
		const { note } = await t.found("worker-3", "fault", ask.seq);
		expect(note).toBe(
			"It does not count for the work of @worker-2, which was not opened to you: ask for a copy to review that too.",
		);
		expect((await t.reviews.facts()).checks.at(-1)).toMatchObject({ found: "fault", of: [t.a], partial: true });
		await t.found("worker-3", "good", ask.seq);
		// What came later does not make it a review of what it was not shown then.
		await t.sends("worker-2", "worker-3");
		expect((await t.reviews.facts()).checks.at(-1)).toMatchObject({ found: "good", of: [t.a], partial: true });
	});

	it("is by an agent that was shown all of the work, once no verifier is left", async () => {
		const t = await landedTwo(false);
		t.gone.add("verifier");
		const missing = async () => texts(now(await t.reviews.facts(), ["verifier"]));
		const { entry: ask } = await t.post("coordinator", t.brief("worker-3", "all"));
		await t.sends("worker-1", "worker-3");
		expect(await missing()).toEqual([
			expect.stringMatching(/so @worker-2 sends it a copy, in a post with copy true\.$/),
		]);
		await t.found("worker-3", "good", ask.seq);
		expect(await missing()).toEqual([
			expect.stringMatching(
				/@worker-3's review \(#5\) does not count for the work of @worker-2, which was not opened to @worker-3\.$/,
			),
		]);
		await t.sends("worker-2", "worker-3");
		expect(await missing()).toHaveLength(1);
		expect((await t.found("worker-3", "good", ask.seq)).note).toBeUndefined();
		expect(await missing()).toEqual([]);
	});

	it("needs no copy when the user asks, when its author asks, in a space of both, or of one that is gone", async () => {
		const t = await landedTwo(false);
		const byUser = t.run.board.postSync("user", t.brief("worker-3", "1"));
		t.told("worker-3");
		expect((await t.found("worker-3", "good", byUser.seq)).note).toBeUndefined();
		// That is for what the user asked for.
		await expect(t.found("worker-3", "good", 2)).rejects.toThrow("@worker-2 has not opened its work to you");
		const { entry: asked } = await t.post("worker-2", t.brief("worker-3", "2"));
		await t.found("worker-3", "good", asked.seq);
		// A review that was handed on is not one that the author asked of whoever has it now.
		await t.post("worker-1", t.brief("worker-2", "1"));
		t.told("worker-2");
		const { entry: on } = await t.post("worker-2", {
			kind: "brief",
			to: ["worker-3"],
			text: "I have no time",
			ref: asked.seq + 2,
			whole: true,
		});
		await expect(t.found("worker-3", "good", on.seq)).rejects.toThrow("@worker-1 has not opened its work to you");

		await t.post("worker-1", { to: ["worker-2"], text: "Let us work there", share: "parser" });
		await expect(t.found("worker-2", "good", 1)).resolves.toBeDefined();
		await expect(t.found("worker-1", "good", 2)).rejects.toThrow("@worker-2 has not opened its work to you");
		await t.post("worker-2", { to: ["worker-1"], text: "Yes", share: "parser" });
		await expect(t.found("worker-1", "good", 2)).resolves.toBeDefined();

		t.gone.add("worker-1");
		await expect(t.found("worker-3", "good", on.seq)).resolves.toBeDefined();
	});

	it("is asked for with a copy of what only its author has", async () => {
		const t = await inGit();
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		const ask = t.brief("worker-3", a);
		await expect(t.post("worker-1", ask)).rejects.toThrow(
			"Post not sent: @worker-3 cannot see your work, since no one does until you send a copy.",
		);
		await t.post("worker-1", await t.withCopy("worker-1", ask));
		// It has one now, so the next brief needs none. Nor does work that has landed.
		await t.post("worker-1", ask);
		t.land("worker-1");
		await t.post("worker-1", t.brief("worker-2", "1"));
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
		const fails = { kind: "result", text: "It fails", review: "fault", ref: 1 } as const;
		await expect(t.post("worker-2", fails)).rejects.toThrow(
			"so who made what is not known, and only a verifier can review it. Leave review out, and say what you found in a message to whoever made the work.",
		);
		await t.post("worker-1", t.brief("verifier", "all"));
		await t.post("verifier", { kind: "result", text: "Good", review: "good" });
		expect(await t.reviews.facts()).toMatchObject({
			work: { kind: "checkout" },
			checks: [{ by: "verifier", found: "good", of: "all" }],
			free: [{ id: "verifier", closed: [] }],
		});
	});
});
