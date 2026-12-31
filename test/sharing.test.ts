// What agents see of each other's work: nothing, until its author opens it with a post. Here are the file
// that says what each of them sees (src/ns.ts), the copies that they send (src/copy.ts) and the spaces that
// they agree on (src/controller/sharing.ts), with real repositories and folders but without Pi. Real members
// send each other copies in test/controller.test.ts.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { filesState } from "../src/controller/folders.ts";
import { Sharing, type SharingHost } from "../src/controller/sharing.ts";
import { copyNow } from "../src/copy.ts";
import { formatEntry } from "../src/member.ts";
import type { Draft } from "../src/message.ts";
import {
	closedCommits,
	closedWork,
	copyPath,
	emptyNs,
	type Namespace,
	nsFile,
	nsText,
	parseNs,
	readNs,
	spacesIn,
} from "../src/ns.ts";
import type { BoardEntry } from "../src/types.ts";
import { repository } from "./helpers/repository.ts";
import { newHost, startRun } from "./helpers/run.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});
const tempDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-share-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};
const save = (path: string, text: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};
const SHA = "3f2a9c1".padEnd(40, "0");
const HASH = "9be1c0ffee12".padEnd(64, "0");

describe("what an agent sees, as a file", () => {
	const ns: Namespace = {
		agent: "worker-2",
		copies: [
			{ by: "worker-1", what: `commit ${SHA}`, post: 14 },
			{ by: "worker-3", what: `files ${HASH}`, post: 17 },
		],
		spaces: [{ name: "parser", with: ["worker-1", "worker-3"], post: 19 }],
		gone: ["worker-4"],
	};

	it("is one entry of ndb, a line for each thing that was opened, and reads back as it was", () => {
		expect(nsText(ns).trimEnd().split("\n")).toEqual([
			"agent=worker-2",
			`\tcopy=worker-1 commit=${SHA} post=14`,
			`\tcopy=worker-3 files=${HASH} path=copies/worker-3/9be1c0ffee12 post=17`,
			"\tspace=parser path=shared/parser with=worker-1 with=worker-3 post=19",
			"\tgone=worker-4",
		]);
		expect(parseNs(nsText(ns))).toEqual(ns);
		expect(parseNs(nsText(emptyNs("worker-1")))).toEqual(emptyNs("worker-1"));
	});

	it("opens nothing when it is not there", () => {
		expect(readNs("/nowhere/ns/worker-2")).toEqual(emptyNs("worker-2"));
		expect(spacesIn("/nowhere/ns/worker-2")).toEqual([]);
	});

	it("says in a post what it opens, and to whom", () => {
		const run = tempDir();
		const file = nsFile(run, "worker-2");
		save(file, nsText(ns));
		const post = (more: Partial<BoardEntry>): BoardEntry => ({
			seq: 14,
			ts: 0,
			from: "worker-1",
			to: ["worker-2"],
			kind: "message",
			text: "Here",
			...more,
		});
		const about = (more: Partial<BoardEntry>) => /\((.*)\)\n/.exec(formatEntry(post(more), file))?.[1];
		expect(about({ copy: `commit ${SHA}` })).toBe("sends you a copy of its work: commit 3f2a9c1");
		expect(about({ seq: 17, from: "worker-3", copy: `files ${HASH}` })).toBe(
			`sends you a copy of its files: ${run}/copies/worker-3/9be1c0ffee12`,
		);
		// To others it only says that there is one.
		expect(about({ seq: 18, to: ["worker-3"], copy: `commit ${SHA}` })).toBe(
			"with a copy of its work for those it is to",
		);
		expect(about({ seq: 19, share: "parser" })).toBe(`in the space parser: ${run}/shared/parser`);
		expect(about({ seq: 20, share: "docs" })).toBe("offers you the space docs: to agree, answer it with share docs");
		expect(about({ seq: 20, to: ["worker-3"], share: "docs" })).toBe("about the space docs");
		expect(about({})).toBeUndefined();
	});
});

describe("the files that are closed to an agent", () => {
	const run = () => join(tempDir(), ".pi", "swarms", "run");

	it("are everyone else's in the run, and those it has of all of them", () => {
		const dir = run();
		const why = closedWork(nsFile(dir, "worker-2"), "swarm/run/main");
		for (const part of ["worktrees", "folders", "scratch", "kept"]) {
			expect(why(join(dir, part, "worker-1", "src", "a.py")), part).toBe(
				`${join(dir, part, "worker-1", "src", "a.py")} is @worker-1's work, which no one else sees until @worker-1 opens it to them. Ask @worker-1 on the board to land its work on \`swarm/run/main\`, to send you a copy, or to share a space with you. A file that is on \`swarm/run/main\` already may not be @worker-1's.`,
			);
			// Its own is open, and is no reason to read the file that says what else is.
			expect(why(join(dir, part, "worker-2", "a.py")), part).toBeUndefined();
			expect(why(join(dir, part)), part).toContain("has the work of every agent of the run in it");
		}
		for (const all of [dir, dirname(dir), join(dir, "copies"), join(dir, "shared")])
			expect(why(all), all).toMatch(
				/opened to it\. Nothing of theirs is open to you yet: ask on the board for a copy\.$/,
			);
		expect(why(nsFile(dir, "worker-2"))).toContain("only the run uses it.");
		expect(why(join(dir, "copies", "worker-1", "0123456789ab", "a.py"))).toContain("is @worker-1's work");
		expect(why(join(dir, "copies", "worker-2", "0123456789ab", "a.py"))).toBeUndefined();
		expect(why(join(dir, "shared", "parser", "a.py"))).toContain("is a space that other agents share");
		// The project's own files are no one's, and nor are the run's others.
		for (const open of [dirname(dirname(dir)), dirname(dirname(dirname(dir))), join(dir, "results.json")])
			expect(why(open), open).toBeUndefined();
		// Without git nothing lands.
		expect(closedWork(nsFile(dir, "worker-2"))(join(dir, "folders", "worker-1"))).toMatch(/share a space with you\.$/);
	});

	it("are not in a folder with an agent's name beside them, where someone took them to be", () => {
		// A coordinator that wrote both workers' files itself put them there, and told the verifier that
		// they were the workers'.
		const dir = run();
		const file = nsFile(dir, "worker-2");
		for (const id of ["worker-1", "worker-2"]) save(nsFile(dir, id), nsText(emptyNs(id)));
		const [guess, own] = ["worker-1", "worker-2"].map((id) => join(dir, id, "a.py")) as [string, string];
		const why = closedWork(file);
		expect(why(guess)).toBe(
			`${guess} is not where @worker-1 works, and nothing in it is its work. Ask @worker-1 on the board to send you a copy, or to share a space with you.`,
		);
		expect(why(own)).toBeUndefined();
		expect(why(join(dir, "worker-9", "a.py"))).toBeUndefined();
		const at = join(dir, copyPath("worker-1", HASH));
		save(
			file,
			nsText({ ...emptyNs("worker-2"), copies: [{ by: "worker-1", what: `files ${HASH}`, post: 3 }], gone: [] }),
		);
		expect(why(guess)).toBe(
			`${guess} is not where @worker-1 works. You see the copy that it sent you in #3: its files are in ${at}. For its work as it is now, ask @worker-1 for another.`,
		);
	});

	it("are not those of a name that no agent of the run has", () => {
		const dir = run();
		for (const id of ["verifier", "worker-1", "worker-2"]) save(nsFile(dir, id), nsText(emptyNs(id)));
		// One that the run is about to replace.
		save(`${nsFile(dir, "worker-1")}.new`, nsText(emptyNs("worker-1")));
		const why = closedWork(nsFile(dir, "worker-2"), "swarm/run/main");
		for (const part of ["worktrees", "copies"])
			expect(why(join(dir, part, "worker-verifier", "a.py"))).toBe(
				`${join(dir, part, "worker-verifier", "a.py")} is no one's work, since there is no @worker-verifier in this run. Its agents are @verifier, @worker-1, @worker-2.`,
			);
		expect(why(join(dir, "worktrees", "worker-1"))).toContain("is @worker-1's work");
	});

	it("are closed by way of a link too", () => {
		const dir = run();
		save(join(dir, "folders", "worker-1", "a.py"), "a\n");
		mkdirSync(join(dir, "folders", "worker-2"), { recursive: true });
		const link = join(dir, "folders", "worker-2", "theirs");
		symlinkSync(join(dir, "folders", "worker-1"), link);
		expect(closedWork(nsFile(dir, "worker-2"))(join(link, "a.py"))).toContain("is @worker-1's work");
	});

	it("open with a copy, a space, or the end of whoever has them, and nothing else does with them", () => {
		const dir = run();
		const file = nsFile(dir, "worker-2");
		const why = closedWork(file);
		const [older, newer] = ["a".repeat(64), "b".repeat(64)];
		save(
			file,
			nsText({
				...emptyNs("worker-2"),
				copies: [
					{ by: "worker-1", what: `files ${older}`, post: 3 },
					{ by: "worker-1", what: `files ${newer}`, post: 5 },
					{ by: "worker-1", what: `files ${newer}`, post: 6 },
				],
				spaces: [{ name: "parser", with: ["worker-1"], post: 7 }],
				gone: ["worker-4"],
			}),
		);
		const at = (hash: string) => join(dir, copyPath("worker-1", hash));
		for (const open of [
			at(older),
			join(at(newer), "a.py"),
			join(dir, "shared", "parser", "x"),
			join(dir, "folders", "worker-4", "d.py"),
		])
			expect(why(open), open).toBeUndefined();
		expect(spacesIn(file)).toEqual([join(dir, "shared", "parser")]);
		// Where its author works on stays closed: what it sent is the copy.
		expect(why(join(dir, "folders", "worker-1", "a.py"))).toBe(
			`${join(dir, "folders", "worker-1", "a.py")} is where @worker-1 works. You see the copy that it sent you in #6: its files are in ${at(newer)}. For its work as it is now, ask @worker-1 for another.`,
		);
		// Nor is the folder of all that it sent, to anyone, where it works.
		expect(why(join(dir, "copies", "worker-1"))).toBe(
			`${join(dir, "copies", "worker-1")} has what @worker-1 sent to anyone. You see the copy that it sent you in #6: its files are in ${at(newer)}. For its work as it is now, ask @worker-1 for another.`,
		);
		expect(why(join(dir, "copies"))).toContain(
			`opened to it. Look in what is open to you: ${at(older)}, ${at(newer)}, ${join(dir, "shared", "parser")}.`,
		);
		for (const closed of [at("c".repeat(64)), join(dir, "shared", "docs"), join(dir, "folders", "worker-3")])
			expect(why(closed), closed).toBeDefined();
	});
});

describe("the commits that are closed to an agent", { timeout: 60_000 }, () => {
	/** Two workers: the first has landed `a`, the second has `b` and, on it, `c` on its own branch. */
	async function branches() {
		const t = await repository();
		cleanups.push(() => rmSync(dirname(t.root), { recursive: true, force: true }));
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		t.land("worker-1");
		const b = t.commit("worker-2", "b.py", "b\n", "Add b");
		const c = t.commit("worker-2", "c.py", "c\n", "Add c");
		const refs = "swarm/run/";
		const why = (command: string, ns: Partial<Namespace> = {}, cwd = t.at("worker-1")) =>
			closedCommits(command.split(" ").slice(1), {
				cwd,
				refs,
				own: `${refs}worker-1`,
				team: t.branch,
				branches: [`${refs}worker-1`, `${refs}worker-2`],
				ns: { ...emptyNs("worker-1"), ...ns },
			});
		return { ...t, a, b, c, why };
	}

	it("are those on a teammate's branch alone, however a command names them", async () => {
		const { why, a, b, base, branch } = await branches();
		const its = "swarm/run/worker-2";
		for (const command of [
			`git show ${b}`,
			`git show ${b.slice(0, 7)}`,
			`git show ${its}`,
			`git show ${its}:b.py`,
			`git show refs/heads/${its}~1`,
			`git diff ${branch}..${its}`,
			`git diff ${branch}...${its} -- b.py`,
			`git log -p ${its}`,
			`git log --oneline ${its}`,
			`git checkout --detach ${b}`,
			`git checkout ${b} -- b.py`,
			`git restore --source=${its} b.py`,
			`git cherry-pick ${b}`,
			`git merge ${its}`,
			`git archive ${its}`,
			`git cat-file -p ${b}`,
		])
			expect(why(command), command).toMatch(
				/@worker-2's work alone, which no one else sees until @worker-2 opens it to them\. Ask @worker-2 on the board/,
			);
		expect(why(`git show ${b}`)).toMatch(new RegExp(`^commit ${b.slice(0, 7)} is @worker-2's work alone`));
		expect(why(`git show ${its}`)).toMatch(/^swarm\/run\/worker-2 has commits that are @worker-2's work alone/);
		for (const command of [
			"git log --all -p",
			"git show --all",
			"git log --branches --patch",
			"git format-patch --all",
		])
			expect(why(command), command).toContain("shows the work of every agent of the run");
		// Its own, the team's and what was there before; and what gives names alone, or names no commit.
		for (const command of [
			`git show ${a}`,
			`git show ${base}`,
			`git diff ${branch}..swarm/run/worker-1`,
			"git log -p",
			"git log --all --oneline",
			"git branch -a",
			`git rev-parse ${its}`,
			`git merge-base ${its} ${branch}`,
			`git push . HEAD:${branch}`,
			"git grep deadbeef",
			"git show",
		])
			expect(why(command), command).toBeUndefined();
		// The guard ends a name in * when only bash can tell the rest of it: any branch that begins so may be meant.
		for (const command of ["git show swarm/run/*", "git show swarm/run/worker-*", `git log -p ${branch}..swarm/run/w*`])
			expect(why(command), command).toMatch(/^swarm\/run\/worker-2 has commits that are @worker-2's work alone/);
		for (const command of ["git show swarm/run/worker-1*", "git show swarm/*", "git show topic*", "git log -- src/*"])
			expect(why(command), command).toBeUndefined();
	});

	it("open with a copy, which has all that is below it and nothing that comes after", async () => {
		const { why, b, c, root, git } = await branches();
		const sent = { copies: [{ by: "worker-2", what: `commit ${b}`, post: 4 }] };
		expect(why(`git show ${b}`, sent)).toBeUndefined();
		expect(why(`git show ${c}`, sent)).toContain("is @worker-2's work alone");
		// Its branch went on since: a command shows what it names, and not what the branch has now.
		const its = "swarm/run/worker-2";
		for (const open of [
			`git show ${its}~1`,
			`git show ${its}^:b.py`,
			`git log -p ${its}~1`,
			`git diff ${its}~1~1 ${its}~1`,
		])
			expect(why(open, sent), open).toBeUndefined();
		for (const closed of [its, `${its}~0`, `${its}^{commit}:c.py`, `${its}^!`, `${its}~1..${its}`, `^${its} HEAD`])
			expect(why(`git show ${closed}`, sent), closed).toContain("@worker-2's work alone");
		expect(why(`git show ${b}`, { copies: [{ by: "worker-2", what: `commit ${c}`, post: 4 }] })).toBeUndefined();
		// Nobody can ask one that is gone.
		expect(why(`git show ${c}`, { gone: ["worker-2"] })).toBeUndefined();
		// Whoever has it checked out was shown it, as a verifier is.
		git("root", "checkout", "-q", "--detach", c);
		expect(why(`git show ${b}`, {}, root)).toBeUndefined();
	});
});

describe("the copy that a member sends", () => {
	it("is its latest commit, and says what is not in it", async () => {
		const t = await repository(["worker-1"]);
		cleanups.push(() => rmSync(dirname(t.root), { recursive: true, force: true }));
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		expect(await copyNow("commit", t.at("worker-1"))).toEqual({ copy: `commit ${a}` });
		save(join(t.at("worker-1"), "a.py"), "a, better\n");
		save(join(t.at("worker-1"), "b.py"), "b\n");
		expect(await copyNow("commit", t.at("worker-1"))).toEqual({
			copy: `commit ${a}`,
			note: `The copy is of your commit ${a.slice(0, 7)}. What you have not committed is not in it: a.py, b.py.`,
		});
	});

	it("is, without git, the files of its folder, and there is none without any", async () => {
		const dir = tempDir();
		await expect(copyNow("files", dir)).rejects.toThrow(
			"Post not sent: your folder has no file to send a copy of. Save your work there first, or leave copy out.",
		);
		save(join(dir, "a.py"), "a\n");
		save(join(dir, "__pycache__", "a.pyc"), "made by a run");
		expect(await copyNow("files", dir)).toEqual({ copy: `files ${filesState(dir)}` });
		for (const none of ["", undefined])
			await expect(copyNow(none, dir)).rejects.toThrow("Post not sent: you have no work of your own here");
	});

	it("says, without git, which of its paths do not hold once the files leave its folder", async () => {
		const dir = tempDir();
		save(join(dir, "a.py"), "open('data.csv')\n");
		save(join(dir, "report.py"), "import os\nopen('../../../../../data.csv')\n");
		save(join(dir, "test_report.py"), "open('/home/u/sales/data.csv')\n");
		expect(await copyNow("files", dir, "/home/u/sales")).toEqual({
			copy: `files ${filesState(dir)}`,
			note: "The run's end takes your files out of this folder, into the user's project, and there these paths do not hold: report.py:2, test_report.py:1. Where a program or a test reads by one, name that file from the top of the project (data.csv), not by a way up or its full path, and send a new copy. To run a program as the user will, from the top of the project, put it and the project's files that it reads in one folder: mkdir -p $TMPDIR/try && cp -r . /home/u/sales/<file> $TMPDIR/try && cd $TMPDIR/try && <the command>.",
		});
	});
});

describe("what the agents of a run open to each other", { timeout: 60_000 }, () => {
	const IDS = ["worker-1", "worker-2", "worker-3", "verifier"];

	/** A run whose members' work is where `workOf` says. */
	async function sharingOf(workOf: SharingHost["workOf"]) {
		const h = newHost();
		cleanups.push(() => h.remove());
		const run = await startRun(h, ["coordinator", ...IDS]);
		cleanups.push(() => run.end());
		const runDir = tempDir();
		const gone = new Set<string>();
		const sharing = new Sharing({ runDir, board: run.board, workOf, gone: () => [...gone] });
		run.board.subscribe((e) => sharing.onPost(e));
		for (const id of ["coordinator", ...IDS]) sharing.meet(id);
		/** Post as `id`'s own session does (controller.ts): checked first, and answered with a note, if any. */
		const post = async (id: string, draft: Partial<Draft>) => {
			const whole = { text: "Here", ...draft };
			await sharing.check(id, whole);
			const { entry } = await run.member(id).post(whole);
			return { entry, note: sharing.note(entry) };
		};
		const sees = (id: string) => readNs(nsFile(runDir, id));
		return { run, sharing, runDir, gone, post, sees };
	}

	it("is a commit of their own branch, to those that a post is to", async () => {
		const t = await repository(["worker-1", "worker-2"]);
		cleanups.push(() => rmSync(dirname(t.root), { recursive: true, force: true }));
		const r = await sharingOf((id) => (/^worker-[12]$/.test(id) ? { worktree: t.at(id) } : undefined));
		const a = t.commit("worker-1", "a.py", "a\n", "Add a");
		const b = t.commit("worker-2", "b.py", "b\n", "Add b");
		expect(r.sees("worker-2")).toEqual(emptyNs("worker-2"));
		expect(r.sharing.opened("worker-1", "worker-2")).toBe(false);

		const { entry, note } = await r.post("worker-1", { to: ["worker-2"], copy: `commit ${a}` });
		expect(note).toBeUndefined();
		expect(entry.copy).toBe(`commit ${a}`);
		expect(r.sees("worker-2").copies).toEqual([{ by: "worker-1", what: `commit ${a}`, post: entry.seq }]);
		expect(r.sharing.text("worker-2")).toBe(readFileSync(nsFile(r.runDir, "worker-2"), "utf8"));
		// It opens the work of its author alone, and to no one else.
		expect(r.sharing.opened("worker-1", "worker-2")).toBe(true);
		expect(r.sharing.opened("worker-2", "worker-1")).toBe(false);
		for (const id of ["worker-3", "verifier", "coordinator"]) expect(r.sees(id).copies, id).toEqual([]);

		// Nobody sends work that is not its own, or that is nowhere.
		for (const copy of [`commit ${b}`, `commit ${SHA}`])
			await expect(r.post("worker-1", { to: ["worker-3"], copy })).rejects.toThrow(
				`${copy.slice(0, 14)} is not in your own branch, so it is not yours to send.`,
			);
		await expect(r.post("worker-1", { to: ["worker-3"], copy: `files ${HASH}` })).rejects.toThrow(
			"a copy here is of a commit: commit your work first.",
		);
		await expect(r.post("verifier", { to: ["worker-3"], copy: `commit ${a}` })).rejects.toThrow(
			"you have no work of your own here that you could send a copy of.",
		);
		expect((await r.post("worker-1", { copy: `commit ${a}` })).note).toBe(
			"No agent of this run got your copy, since the post is to none. Name in to who is to have it.",
		);
		// One of another run or computer cannot read it, and its author hears that; the user sees everything.
		const beyond = (...to: string[]) => r.sharing.note({ ...entry, to: ["worker-2", ...to] });
		expect(beyond("mac")).toBe(
			"@mac cannot get it, since copies and spaces stay in this run: put what it needs in the text of a post.",
		);
		expect(beyond("mac", "tester")).toMatch(/^@mac and @tester cannot get it, .* put what they need in the text/);
		expect(beyond("user")).toBeUndefined();
	});

	it("is, without git, the files as they were, and what did not change takes no room twice", async () => {
		const folders = tempDir();
		const r = await sharingOf((id) => (id.startsWith("worker-") ? { folder: join(folders, id) } : undefined));
		const mine = (path: string) => join(folders, "worker-1", path);
		save(mine("a.py"), "a\n");
		save(mine("lib/big.txt"), "the same\n");
		const send = async (to: string) => {
			const { copy } = await copyNow("files", join(folders, "worker-1"));
			await r.post("worker-1", { to: [to], copy });
			return join(r.runDir, copyPath("worker-1", copy.slice(6)));
		};
		const first = await send("worker-2");
		save(mine("a.py"), "a, better\n");
		const second = await send("worker-2");
		expect(readFileSync(join(first, "a.py"), "utf8")).toBe("a\n");
		expect(readFileSync(join(second, "a.py"), "utf8")).toBe("a, better\n");
		const inode = (path: string) => statSync(path).ino;
		expect(inode(join(second, "lib/big.txt"))).toBe(inode(join(first, "lib/big.txt")));
		// Its own files are not the copies', so that no edit in place changes those.
		expect(inode(mine("lib/big.txt"))).not.toBe(inode(join(first, "lib/big.txt")));
		expect(r.sharing.filesSent("worker-1", "worker-2")).toEqual([
			{ state: expect.stringMatching(/^[0-9a-f]{64}$/), dir: first },
			{ state: filesState(join(folders, "worker-1")), dir: second },
		]);
		expect(r.sharing.filesSent("worker-1", "worker-3")).toEqual([]);
		// The same files again are the same copy.
		expect(await send("worker-3")).toBe(second);
		expect(readdirSync(join(r.runDir, "copies", "worker-1"))).toHaveLength(2);

		// What the post says is what is kept: files that changed in between are not.
		const { copy } = await copyNow("files", join(folders, "worker-1"));
		save(mine("a.py"), "another\n");
		await expect(r.post("worker-1", { to: ["worker-2"], copy: `files ${HASH}` })).rejects.toThrow(
			"your files changed while you were posting.",
		);
		expect(readdirSync(join(r.runDir, "copies", "worker-1"))).toHaveLength(2);
		// The copy that it names is there already, so that one it can send.
		await r.post("worker-1", { to: ["worker-2"], copy });
		await expect(r.post("worker-1", { to: ["worker-2"], copy: `commit ${SHA}` })).rejects.toThrow(
			"this run has no git, so a copy is of the files of your folder.",
		);

		// Its files as they are now, in the files of a task, are its own and the user's.
		expect(r.sharing.closedTo("worker-1", "worker-2")).toContain("ask @worker-1 on the board for a copy");
		expect(r.sharing.closedTo("worker-1", "none")).toBeDefined();
		for (const reader of ["worker-1", "user"]) expect(r.sharing.closedTo("worker-1", reader)).toBeUndefined();

		r.sharing.end();
		expect(existsSync(join(r.runDir, "copies"))).toBe(false);
	});

	it("is a space that each of them agreed to, and no one else has", async () => {
		const r = await sharingOf(() => undefined);
		const dir = join(r.runDir, "shared", "parser");
		await expect(r.post("worker-1", { share: "parser" })).rejects.toThrow(
			"there is no space parser yet, and this post offers it to no agent of the run.",
		);
		const offer = await r.post("worker-1", { to: ["worker-2", "verifier"], share: "parser" });
		expect(offer.note).toBe(
			`The space parser is the folder ${dir}. @worker-2 and @verifier can use it once they agree, with a post that has share parser.`,
		);
		expect(existsSync(dir)).toBe(true);
		expect(r.sees("worker-1").spaces).toEqual([{ name: "parser", with: [], post: offer.entry.seq }]);
		// An offer opens nothing yet.
		expect(r.sees("worker-2").spaces).toEqual([]);
		expect(r.sharing.opened("worker-1", "worker-2")).toBe(false);

		await expect(r.post("worker-3", { to: ["worker-1"], share: "parser" })).rejects.toThrow(
			"the space parser is one that @worker-1, @worker-2 and @verifier agreed on.",
		);
		await expect(r.post("worker-2", { to: ["worker-1", "worker-3"], share: "parser" })).rejects.toThrow(
			"the space parser was offered to @worker-1, @worker-2 and @verifier, not to @worker-3.",
		);
		const yes = await r.post("worker-2", { to: ["worker-1"], share: "parser" });
		expect(yes.note).toBe(
			`The space parser is the folder ${dir}, which you share with @worker-1. @verifier can use it once it agrees, with a post that has share parser.`,
		);
		expect(r.sees("worker-2").spaces).toEqual([{ name: "parser", with: ["worker-1"], post: yes.entry.seq }]);
		expect(r.sees("worker-1").spaces).toEqual([{ name: "parser", with: ["worker-2"], post: offer.entry.seq }]);
		expect([r.sharing.opened("worker-1", "worker-2"), r.sharing.opened("worker-2", "worker-1")]).toEqual([true, true]);
		expect(r.sharing.opened("worker-1", "verifier")).toBe(false);
		// Another post about it changes nothing.
		await r.post("worker-1", { to: ["worker-2"], share: "parser" });
		expect(r.sees("worker-1").spaces[0]!.post).toBe(offer.entry.seq);
		// What is in it stays with the run.
		save(join(dir, "a.py"), "a\n");
		r.sharing.end();
		expect(existsSync(join(dir, "a.py"))).toBe(true);
	});

	it("is everything, of one that is gone, for as long as it is", async () => {
		const r = await sharingOf(() => undefined);
		r.gone.add("worker-1");
		r.sharing.look();
		expect(r.sees("worker-2").gone).toEqual(["worker-1"]);
		expect(r.sees("worker-1").gone).toEqual([]);
		expect(r.sharing.opened("worker-1", "worker-2")).toBe(true);
		expect(r.sharing.closedTo("worker-1", "worker-2")).toBeUndefined();
		r.gone.delete("worker-1");
		r.sharing.look();
		expect(r.sees("worker-2").gone).toEqual([]);
		expect(r.sharing.opened("worker-1", "worker-2")).toBe(false);
	});

	it("is there before anyone hears of the post that opens it", async () => {
		const folders = tempDir();
		save(join(folders, "worker-1", "a.py"), "a\n");
		const r = await sharingOf((id) => ({ folder: join(folders, id) }));
		const seen: unknown[] = [];
		r.run.board.subscribe((e) => {
			const [copy] = r.sees("worker-2").copies;
			seen.push(
				copy && copy.post === e.seq && existsSync(join(r.runDir, copyPath("worker-1", copy.what.slice(6)), "a.py")),
			);
		});
		const { copy } = await copyNow("files", join(folders, "worker-1"));
		await r.post("worker-1", { to: ["worker-2"], copy });
		expect(seen).toEqual([true]);
	});
});
