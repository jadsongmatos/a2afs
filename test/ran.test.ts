// What a member's own process says of the commands it ran (src/ran.ts), for the run to know which work a
// check was made on. Real members say it in test/controller.test.ts and test/no-coordinator.test.ts.
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commandsRan, onlyGit } from "../src/ran.ts";
import { repository } from "./helpers/repository.ts";

describe("where a member's commands ran", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const fn of cleanups.splice(0)) fn();
	});

	it("is, for a verifier, the commit that its checkout is at, and every post says it", async () => {
		const t = await repository(["verifier"]);
		const ran = commandsRan({ head: "1" }, t.at("verifier"));
		expect(ran.said(undefined)).toEqual({});
		ran.ended("1", "git status");
		expect(ran.said(undefined)).toEqual({ tested: t.base });
		expect(ran.said("good")).toEqual({ review: `good ${t.base}`, tested: t.base });
		// What it asks of others has no commit put to it.
		expect(ran.said("all")).toEqual({ review: "all", tested: t.base });
	});

	it("is no commit, for a verifier with a version of its own of a file that the run made", async () => {
		const t = await repository(["worker-1", "verifier"]);
		const at = t.at("verifier");
		mkdirSync(join(t.at("worker-1"), "__pycache__"));
		t.commit("worker-1", "__pycache__/a.pyc", "1", "Add a cache by mistake");
		t.commit("worker-1", "relatório b.py", "b\n", "Add b");
		const made = t.commit("worker-1", "a.py", "a\n", "Add a");
		t.git("verifier", "checkout", "-q", "--detach", made);
		let n = 0;
		/** What it says after a command that did this, which is not told apart from what it had changed before. */
		const says = (ran: ReturnType<typeof commandsRan>, does = () => {}, command = "python3 a.py") => {
			ran.starts(`${++n}`);
			does();
			ran.ended(`${n}`, command);
			return ran.said("good");
		};
		const write = (path: string, text: string) => () => {
			writeFileSync(join(at, path), text);
			utimesSync(join(at, path), n, n);
		};
		const ran = commandsRan({ head: t.base }, at);
		const counts = { review: `good ${made}`, tested: made };
		expect(says(ran)).toEqual(counts);
		// What is not the team's: its own new files, the user's files that no one changed, and caches.
		write("notes.txt", "x\n")();
		write("old.txt", "changed\n")();
		write("__pycache__/a.pyc", "2")();
		expect(says(ran)).toEqual(counts);
		// What the command itself writes is its output, until the next one runs on that.
		expect(says(ran, write("a.py", "a, mended\n"))).toEqual(counts);
		expect(says(ran)).toEqual({ review: "good" });
		expect(ran.said(undefined)).toEqual({});
		expect(says(ran, write("a.py", "a, mended again\n"))).toEqual(counts);
		expect(says(ran)).toEqual({ review: "good" });
		// The members of a run that share one checkout have no commit to hold it against.
		expect(says(commandsRan({ head: "1" }, at))).toEqual(counts);
		// It goes back in the same command as the checks, or before it.
		const back = () => void t.git("verifier", "checkout", "-q", "--force", "--detach", made);
		expect(says(ran, back)).toEqual(counts);
		unlinkSync(join(at, "relatório b.py"));
		expect(says(ran)).toEqual({ review: "good" });
		back();
		expect(says(ran)).toEqual(counts);
	});

	it("is, for one that works in its worktree, a commit with the files as it has them", async () => {
		const t = await repository(["worker-1"]);
		const at = t.at("worker-1");
		const ran = commandsRan({ head: "clean" }, at);
		// To go to a commit is not to check it.
		ran.ended("1", "git checkout --detach main && git log -1");
		expect(ran.said("good")).toEqual({ review: "good" });
		ran.ended("2", "python3 -m unittest");
		expect(ran.said("good")).toEqual({ review: `good ${t.base}`, tested: t.base });
		expect(ran.said("fault")).toEqual({ review: `fault ${t.base}`, tested: t.base });
		// Only an answer to a review says it: its other posts are about its own work.
		expect(ran.said(undefined)).toEqual({});
		expect(ran.said("1")).toEqual({ review: "1" });
		// A new file beside them changes nothing, and a change to one of them does.
		writeFileSync(join(at, "notes.txt"), "x\n");
		ran.ended("3", "python3 -m unittest");
		expect(ran.said("good").tested).toBe(t.base);
		t.commit("worker-1", "a.py", "a\n", "Add a");
		writeFileSync(join(at, "a.py"), "a, changed\n");
		ran.ended("4", "python3 a.py");
		expect(ran.said("good")).toEqual({ review: "good" });
	});

	it("is, without git, what a folder held before and after the last command", () => {
		const own = mkdtempSync(join(tmpdir(), "swarm-ran-"));
		cleanups.push(() => rmSync(own, { recursive: true, force: true }));
		const ran = commandsRan({ folder: "1" }, own);
		ran.starts("1");
		writeFileSync(join(own, "a.py"), "a\n");
		ran.ended("1", "cp ../worker-1/a.py .");
		const { before, after } = ran.said(undefined).ran!;
		expect([before, Object.keys(after)]).toEqual([{}, ["a.py"]]);
		// Any other member checks a copy in a folder of its own for that, and says so with a review only.
		const other = commandsRan({ folder: own }, "/");
		other.starts("2");
		other.ended("2", "python3 a.py");
		expect(other.said("good").ran).toEqual({ before: after, after });
		expect(other.said(undefined)).toEqual({});
	});

	it("knows a command that only runs git", () => {
		for (const c of ["git checkout --detach main", "cd sub && git log", "A=1 git status; git diff"])
			expect(onlyGit(c), c).toBe(true);
		for (const c of ["git checkout main && python3 a.py", "make", "git log | sh"]) expect(onlyGit(c), c).toBe(false);
	});
});
