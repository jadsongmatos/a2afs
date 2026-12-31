// Reviews (src/board/review.ts): the form of the posts that ask for one and that answer it, and a review
// as a task of a run without Pi. Who may review, and what a finish needs, is in test/ending.test.ts, and
// real members review real work in test/controller.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { asked, nextText } from "../src/asking.ts";
import { parseReview, reviewIn, reviewWords, subjectOf, verdictOf } from "../src/board/review.ts";
import { workOf } from "../src/board/work.ts";
import { formatEntry } from "../src/member.ts";
import { draftText, entryText, parseDraft, parseEntry } from "../src/message.ts";
import type { BoardEntry } from "../src/types.ts";
import { newHost, type Run, startRun, until } from "./helpers/run.ts";

const SHA = "4f1c2e9a7b".padEnd(40, "0");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});
async function team(...ids: string[]): Promise<Run> {
	const h = newHost();
	cleanups.push(() => h.remove());
	const run = await startRun(h, ["coordinator", ...ids]);
	cleanups.push(() => run.end());
	return run;
}

describe("the form of a review", () => {
	it("says what to check, or what was found, in one form", () => {
		for (const [said, review] of [
			["all", "all"],
			[" ALL ", "all"],
			["#2", "2"],
			["task #12", "12"],
			["commit 4F1C2E9", "4f1c2e9"],
			// Seven digits are the start of a commit: no run has that many posts.
			["1234567", "1234567"],
			["Good", "good"],
			[`fault ${SHA}`, `fault ${SHA}`],
		])
			expect(parseReview(said!), said).toBe(review);
		for (const bad of ["", "0", "everything", "4f1c2e", "good enough", "good 4f1c", "2 and 3", "main"])
			expect(() => parseReview(bad), bad).toThrow("Review must be what to check (the number of a task");

		expect([subjectOf("all"), subjectOf("2"), subjectOf("4f1c2e9"), subjectOf("good"), subjectOf(undefined)]).toEqual([
			{ all: true },
			{ task: 2 },
			{ commit: "4f1c2e9" },
			undefined,
			undefined,
		]);
		expect([verdictOf("good"), verdictOf(`fault ${SHA}`), verdictOf("all"), verdictOf(undefined)]).toEqual([
			{ good: true },
			{ good: false, at: SHA },
			undefined,
			undefined,
		]);
	});

	it("goes with a brief that asks and a result that answers, and with no other post", () => {
		expect(reviewIn("brief", "#2")).toBe("2");
		expect(reviewIn("result", "good")).toBe("good");
		expect(() => reviewIn("brief", "good")).toThrow("To answer a review, set kind to result.");
		expect(() => reviewIn("result", "all")).toThrow("Set review to good, or fault when something is wrong.");
		for (const kind of ["message", "reject", undefined] as const)
			expect(() => reviewIn(kind, "all")).toThrow("only a brief, which asks for a review, and a result, which answers");
	});

	it("is one field for a model, which may leave the kind out and say more than it should", () => {
		expect(asked({ review: "2" })).toEqual({ kind: "brief", review: "2" });
		expect(asked({ review: "good" })).toEqual({ kind: "result", review: "good" });
		expect(asked({ kind: "result", review: "Fault: two tests fail" })).toEqual({ kind: "result", review: "fault" });
		expect(asked({ kind: "result", review: "  " })).toEqual({ kind: "result" });
		expect(() => asked({ review: "the parser" })).toThrow("Review must be what to check");
	});

	it("is a header of the post and a tag of its event, and reads as words", () => {
		for (const review of ["all", "2", "4f1c2e9", "good", `fault ${SHA}`]) {
			const draft = parseDraft(draftText({ text: "Hello", kind: "brief", review }));
			expect(draft).toMatchObject({ text: "Hello", review });
			const e: BoardEntry = { seq: 7, ts: 0, from: "worker-1", to: ["worker-2"], kind: "brief", text: "Hello", review };
			expect(entryText(e)).toContain(`\nReview: ${review}\n`);
			expect(parseEntry(entryText(e))).toEqual(e);
		}
		expect(workOf([["review", "good", SHA]])).toEqual({ review: `good ${SHA}` });
		expect(workOf([["review", "whatever"]])).toEqual({});
		expect(["all", "2", SHA, "good", `fault ${SHA}`].map(reviewWords)).toEqual([
			"a review of all the work",
			"a review of #2",
			"a review of commit 4f1c2e9a7b00",
			"found good",
			"found a fault at 4f1c2e9a7b00",
		]);
		const post = { seq: 7, ts: 0, from: "coordinator", to: ["worker-2"], kind: "brief" as const, text: "Hi", ref: 2 };
		expect(formatEntry({ ...post, review: "2" })).toBe(
			"#7 @coordinator → @worker-2 [brief] (re #2, a review of #2)\nHi",
		);
		// Its answer wakes whoever asked, the coordinator too.
		expect(nextText({ ...post, review: "2" })).toBe(" The answer wakes you.");
		expect(nextText(post)).toBe("");
	});
});

describe("a review as a task", () => {
	it("is asked of an agent, signed by both, and answered only by what was found", async () => {
		const run = await team("worker-1", "worker-2");
		run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Write the parser" });
		const [one, two] = [run.member("worker-1"), run.member("worker-2")];
		await one.read();
		// The author of the work asks. The review is a task of its own, and a part of the author's.
		const { entry: ask } = await one.post({ kind: "brief", to: ["worker-2"], text: "Check it, please", review: "1" });
		expect(ask).toMatchObject({ seq: 2, ref: 1, review: "1" });
		expect(await run.status(2)).toMatchObject({ agent: "worker-2", parent: "1", review: "1", state: "submitted" });
		await two.read();
		expect(await run.status(1)).toMatchObject({ state: "working", why: "@worker-1 waits for @worker-2 (task 2)" });

		// A plain result says nothing of it.
		await two.post({ kind: "result", text: "I have looked", ref: 2, to: ["worker-1"] });
		expect(await run.status(2)).toMatchObject({ state: "input-required" });

		const { entry: found } = await two.post({ kind: "result", text: "Line 3 is wrong", review: `fault ${SHA}` });
		expect(found.nostr?.tags).toContainEqual(["review", "fault", SHA]);
		// It goes to whoever asked, and wakes them.
		expect(found).toMatchObject({ to: ["worker-1"], review: `fault ${SHA}` });
		expect(await run.status(2)).toMatchObject({ found: "fault", at: SHA, state: "completed", post: "4" });

		// The same reviewer looks again: a further result of the same review.
		await two.post({ kind: "result", text: "Fixed", review: `good ${SHA}` });
		expect(await run.status(2)).toMatchObject({ found: "good", post: "5" });
		const c = await run.dial();
		expect(await c.readText("tasks/2/checked")).toBe(`${SHA}\n`);
		expect(JSON.parse(await c.readText("tasks/2/json")).metadata).toMatchObject({
			review: "1",
			found: "good",
			at: SHA,
		});
		// It delivers nothing.
		expect(await c.readText("tasks/2/artifacts/ndb")).toBe("");
		// The task under review has no such file, and is not answered by any of this.
		await expect(c.readText("tasks/1/checked")).rejects.toThrow("does not exist");
		expect(await run.status(1)).toMatchObject({ part: "2", state: "input-required" });
	});

	it("is not what a member finds without being asked, which goes to whoever has that work and ends no task", async () => {
		const run = await team("worker-1", "worker-2", "verifier");
		for (const id of ["worker-1", "worker-2"])
			run.board.postSync("coordinator", { to: [id], kind: "brief", text: `The part of ${id}` });
		const [one, two] = [run.member("worker-1"), run.member("worker-2")];
		await Promise.all([one.read(), two.read()]);
		await one.post({ to: ["worker-2"], text: "It is done" });
		const wrong = { kind: "result", text: "Line 3 is wrong", ref: 3, review: `fault ${SHA}` } as const;
		const { entry } = await two.post(wrong);
		// Whoever made it is woken, though the post does not name it.
		expect(entry).toMatchObject({ to: ["worker-1"], ref: 3 });
		expect(entry.wake ?? entry.to).toEqual(["worker-1"]);
		for (const n of [1, 2]) expect(await run.status(n)).toMatchObject({ state: "input-required" });
		// It is in the history of the work that it is about, and not in that of its author's own.
		const c = await run.dial();
		const last = async (n: number) => JSON.parse(await c.readText(`tasks/${n}/json`)).history.at(-1).parts[0].text;
		expect([await last(1), await last(2)]).toEqual(["Line 3 is wrong", "It is done"]);
		expect(run.files.results()).toEqual([{ n: 1, id: "worker-2", text: "Line 3 is wrong", found: "fault" }]);

		// A verifier is there for that: what it finds is the result of its own task, whatever its Ref.
		run.board.postSync("coordinator", { to: ["verifier"], kind: "brief", text: "Check it all" });
		await run.member("verifier").read();
		await one.post({ to: ["verifier"], text: "Line 3 is right now" });
		await run.member("verifier").post({ kind: "result", text: "It runs", ref: 6, review: `good ${SHA}` });
		expect(await run.status(5)).toMatchObject({ state: "completed", post: "7" });
	});

	it("is answered by what its author found in a part of that work, and in the work that this is a part of", async () => {
		const run = await team("worker-1", "worker-2", "worker-3");
		run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Write the parser" });
		await run.member("worker-1").post({ kind: "brief", to: ["worker-2"], text: "Its tests", ref: 1 });
		run.board.postSync("coordinator", { to: ["worker-3"], kind: "brief", text: "Check it", review: "1" });
		const three = run.member("worker-3");
		const good = { kind: "result", text: "It runs", review: `good ${SHA}` } as const;
		await three.post({ ...good, ref: 2 });
		expect(await run.status(3)).toMatchObject({ state: "completed", post: "4" });
		run.board.postSync("coordinator", { to: ["worker-3"], kind: "brief", text: "Check the tests", review: "2" });
		await three.read();
		await three.post({ ...good, ref: 1 });
		expect(await run.status(5)).toMatchObject({ state: "completed", post: "6" });
		// What was found in a part without being asked comes with what came of the whole.
		await run.member("worker-1").post({ ...good, ref: 2 });
		expect(run.files.results().filter((r) => r.found)).toEqual([
			{ n: 2, id: "worker-1", text: "It runs", found: "good" },
		]);
	});

	it("is about the task that it is asked of, when that is its author's, whatever else the author has to do", async () => {
		const run = await team("worker-1", "worker-2", "verifier");
		for (const id of ["worker-1", "worker-2"])
			run.board.postSync("coordinator", { to: [id], kind: "brief", text: `The part of ${id}` });
		const [one, two] = [run.member("worker-1"), run.member("worker-2")];
		await Promise.all([one.read(), two.read()]);
		// Asked of two agents at once, it is one more thing to do for worker-2, next to its own part.
		await one.post({ kind: "brief", to: ["worker-2", "verifier"], text: "Check it", review: "1" });
		await two.read();
		const ask = { kind: "brief" as const, to: ["verifier"], text: "Check mine" };
		expect((await two.post({ ...ask, review: "2" })).entry).toMatchObject({ seq: 4, ref: 2, review: "2" });
		expect(await run.status(4)).toMatchObject({ agent: "verifier", parent: "2" });
		// What an agent asks of others is for its own work, when it does not say what for.
		expect((await two.post({ ...ask, text: "And its docs" })).entry).toMatchObject({ seq: 5, ref: 2 });
		expect((await two.post({ ...ask, text: "And all of it", review: "all" })).entry).toMatchObject({ seq: 6, ref: 2 });
		// With two parts of its own it has to say, except in a review of one of them.
		run.board.postSync("coordinator", { to: ["worker-2"], kind: "brief", text: "One more part" });
		await two.read();
		for (const review of [undefined, "1", "all"])
			await expect(two.post({ ...ask, ...(review ? { review } : {}) }), review).rejects.toThrow(
				"you have 3 open tasks that it may be for, #2 and #3 and #7. To tell or ask something, such as for a copy, leave kind out.",
			);
		expect((await two.post({ ...ask, review: "7" })).entry).toMatchObject({ seq: 8, ref: 7, review: "7" });
	});

	it("says that it is one, to an author that gave a post a review by mistake", async () => {
		const run = await team("worker-1", "worker-2");
		run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Write the parser" });
		const one = run.member("worker-1");
		// Real models did this in a question and in a post with a copy: they had filled in every field.
		const post = { text: "@worker-2 can you send me a copy of the tests?", ...asked({ review: "all", share: "" }) };
		await expect(one.post(post)).rejects.toThrow(
			"Post not sent: it has review, so it asks for a review. Name in to who is to give it. If this post asks for no review, leave review out.",
		);
		await expect(one.post({ kind: "brief", text: "@worker-2 write the tests" })).rejects.toThrow(
			"Post not sent: name the agent that you ask for a part of #1 in to.",
		);
		expect(() => asked({ review: "placeholder" })).toThrow('not "placeholder". Any other post has none.');
	});

	it("wakes the coordinator with the answer to a review that it asked for", async () => {
		const run = await team("worker-1");
		run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Check it all", review: "all" });
		const { entry } = await run.member("worker-1").post({ text: "It works", ...asked({ review: "good" }) });
		expect(entry).toMatchObject({ kind: "result", to: ["coordinator"], review: "good" });
		// No commit and no files here to say what it was made on.
		const c = await run.dial();
		expect(await c.readText("tasks/1/checked")).toBe("");
	});

	it("may be asked of whoever asked for the work, which other work may not", async () => {
		const run = await team("worker-1", "worker-2");
		run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Write the parser" });
		await run.member("worker-1").post({ kind: "brief", to: ["worker-2"], text: "Its tests", ref: 1 });
		const two = run.member("worker-2");
		const back = { kind: "brief" as const, to: ["worker-1"], text: "Look at them", ref: 2 };
		await expect(two.post({ ...back, whole: true })).rejects.toThrow("@worker-1 had this work before you");
		const { entry } = await two.post({ ...back, review: "2" });
		expect(entry).toMatchObject({ review: "2", ref: 2 });
		expect(entry.nostr?.tags.some(([name]) => name === "had")).toBe(false);
	});

	it("stays the same review when it is handed on, and its answer goes to who asked first", async () => {
		const run = await team("worker-1", "worker-2");
		run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Check it all", review: "all" });
		const on = { kind: "brief" as const, to: ["worker-2"], text: "I have no time", whole: true };
		const one = run.member("worker-1");
		await expect(one.post({ ...on, review: "2" })).rejects.toThrow("whole hands on #1 as it was asked for");
		const { entry } = await one.post(on);
		expect(entry).toMatchObject({ whole: true, review: "all" });
		const { entry: found } = await run.member("worker-2").post({ kind: "result", text: "Good", review: "good" });
		expect(found.to.sort()).toEqual(["coordinator", "worker-1"]);
		await until(async () => (await run.status(1)).state === "completed");
		expect(await run.status(1)).toMatchObject({ found: "good", handed: "2" });
		// Work that is not a review does not become one on the way.
		run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Write it" });
		await one.read();
		await expect(one.post({ ...on, ref: 4, review: "all" })).rejects.toThrow(
			"as it was asked for, which is not a review",
		);
	});
});
