// What members delivered (controller/deliveries.ts), from real git repositories and folders: whose
// each commit on the team branch is, its files from git's objects, and what is left out and why.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ByteSource, Delivered } from "../src/board/artifacts.ts";
import type { Share } from "../src/board/tasks.ts";
import { deliveries, gitOutput, type Workplace } from "../src/controller/deliveries.ts";
import { addWorktree } from "../src/controller/git.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "swarm-deliver-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** All of a member's time: its only task. */
const whole = (id: string): Share => ({ id, from: 0, until: Number.POSITIVE_INFINITY });

async function readAll(s: ByteSource, piece = 8192): Promise<Buffer> {
	const parts: Uint8Array[] = [];
	try {
		for (let at = 0; ; ) {
			const b = await s.read(at, piece);
			if (!b.length) return Buffer.concat(parts);
			parts.push(b);
			at += b.length;
		}
	} finally {
		s.close();
	}
}
const fileOf = (a: Delivered, path: string) => a.files.find((f) => f.path === path)!;
const textOf = async (a: Delivered, path: string) => (await readAll(fileOf(a, path).open())).toString("utf8");
const names = (l: { by: string; name: string }[]) => l.map((a) => `${a.by}: ${a.name}`);

/** A repository with a team branch and a worktree for each member, as a run makes them. */
async function team(members = ["worker-1", "worker-2"]) {
	const root = join(tmp(), "repo");
	mkdirSync(root);
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "The user");
	git(root, "config", "user.email", "user@example.com");
	git(root, "config", "core.editor", "true");
	writeFileSync(join(root, "README"), "a project\n");
	writeFileSync(join(root, "old.txt"), "old\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "Start");
	const base = git(root, "rev-parse", "HEAD");
	const branch = "swarm/run/main";
	git(root, "branch", branch, base);
	const places: Workplace[] = [];
	for (const id of members) {
		const { path } = await addWorktree(root, join(root, ".pi", "swarms", "run"), id, `swarm/run/${id}`, base);
		places.push({ id, worktree: path });
	}
	const at = (id: string) => places.find((p) => p.id === id)!.worktree!;
	return {
		root,
		base,
		branch,
		at,
		places,
		git: (id: string, ...args: string[]) => git(id === "root" ? root : at(id), ...args),
		/** A commit of `id`'s with this file; its SHA. */
		commit(id: string, path: string, text: string, message: string, ...more: string[]) {
			writeFileSync(join(at(id), path), text);
			git(at(id), "add", path);
			git(at(id), "commit", "-qm", message, ...more);
			return git(at(id), "rev-parse", "HEAD");
		},
		land: (id: string) => git(at(id), "push", "-q", ".", `HEAD:${branch}`),
		delivered: deliveries({ team: () => ({ root, branch, base }), places: () => places }),
	};
}

// Each test here runs dozens of git processes, which take a while on a busy machine.
describe("commits on the team branch", { timeout: 60_000 }, () => {
	it("are the member's in whose worktree they were made, though all have one git identity", async () => {
		const t = await team();
		const both = [whole("worker-1"), whole("worker-2")];
		expect(await t.delivered(both)).toEqual({ artifacts: [], left: [] });
		t.commit("worker-1", "a.py", "a\n", "Add a");
		t.land("worker-1");
		// worker-2 rebases over it, amends, and merges: git logs worker-1's commits there as moves.
		t.commit("worker-2", "b.py", "b\n", "Add b, badly");
		t.git("worker-2", "commit", "-q", "--amend", "-m", "Add b");
		t.git("worker-2", "pull", "-q", "--rebase", ".", t.branch);
		t.land("worker-2");
		t.commit("worker-1", "a.py", "a, better\n", "Improve a");
		t.git("worker-1", "pull", "-q", "--no-rebase", "--no-edit", ".", t.branch);
		t.land("worker-1");
		// A fast-forward, a cherry-pick, a revert, and a rebase stopped by a conflict.
		t.git("worker-2", "merge", "-q", "--ff-only", t.branch);
		t.commit("worker-2", "c.py", "c\n", "Add c");
		t.git("worker-2", "revert", "--no-edit", "HEAD");
		t.commit("worker-2", "a.py", "a of worker-2\n", "Rewrite a");
		t.commit("worker-1", "a.py", "a of worker-1\n", "Finish a");
		t.land("worker-1");
		expect(() => t.git("worker-2", "rebase", t.branch)).toThrow();
		writeFileSync(join(t.at("worker-2"), "a.py"), "both\n");
		t.git("worker-2", "add", "a.py");
		t.git("worker-2", "rebase", "--continue");
		t.land("worker-2");
		// One picked from worker-1's checkout, one from its patch, and that one's revert, landed as they are.
		const picked = t.commit("worker-1", "d.py", "d\n", "Add d");
		t.commit("worker-1", "e.py", "e\n", "Add e");
		const patch = join(t.root, "..", "e.patch");
		writeFileSync(patch, `${t.git("worker-1", "format-patch", "-1", "--stdout")}\n`);
		t.git("worker-1", "reset", "-q", "--hard", "HEAD~2");
		t.git("worker-2", "cherry-pick", picked);
		t.git("worker-2", "am", "-q", patch);
		t.git("worker-2", "revert", "--no-edit", "HEAD");
		t.land("worker-2");

		const { artifacts, left } = await t.delivered(both);
		const made = names(artifacts);
		expect(made.filter((n) => !n.includes("Merge"))).toEqual(
			expect.arrayContaining([
				"worker-1: Add a",
				"worker-2: Add b",
				"worker-1: Improve a",
				"worker-1: Finish a",
				"worker-2: Add c",
				'worker-2: Revert "Add c"',
				"worker-2: Rewrite a",
				"worker-2: Add d",
				"worker-2: Add e",
				'worker-2: Revert "Add e"',
			]),
		);
		expect(made.filter((n) => n.includes("Merge"))).toEqual([expect.stringMatching(/^worker-1: Merge branch/)]);
		expect(artifacts.length).toBe(11);
		expect(left).toEqual([]);
		// Every commit the branch has is someone's, once, and each is a member's in its own task.
		const shas = t.git("root", "rev-list", `${t.base}..${t.branch}`).split("\n");
		expect(artifacts.map((a) => a.id).sort()).toEqual(shas.sort());
		const { artifacts: mine } = await t.delivered([whole("worker-2")]);
		expect(new Set(mine.map((a) => a.by))).toEqual(new Set(["worker-2"]));
		expect(await textOf(mine.find((a) => a.name === "Rewrite a")!, "a.py")).toBe("both\n");
		// The merge changed nothing itself: what it brought in is worker-2's.
		expect(artifacts.find((a) => a.name.startsWith("Merge"))?.files).toEqual([]);
	});

	it("go to the task they were made in, by when they were written, rebased or not", async () => {
		const t = await team();
		const when = (s: string) => ["--date", s];
		t.commit("worker-1", "one", "1\n", "For the first", ...when("2026-12-22T10:00:00Z"));
		t.commit("worker-1", "two", "2\n", "For the second", ...when("2026-12-22T11:00:00Z"));
		t.commit("worker-2", "other", "o\n", "Of another");
		t.land("worker-2");
		t.git("worker-1", "pull", "-q", "--rebase", ".", t.branch);
		t.land("worker-1");
		const second = Date.parse("2026-12-22T10:30:00Z");
		const one = await t.delivered([{ id: "worker-1", from: 0, until: second }]);
		const two = await t.delivered([{ id: "worker-1", from: second, until: Number.POSITIVE_INFINITY }]);
		expect(names(one.artifacts)).toEqual(["worker-1: For the first"]);
		expect(names(two.artifacts)).toEqual(["worker-1: For the second"]);
		expect(two.artifacts[0]!.at).toBe(Date.parse("2026-12-22T11:00:00Z"));
	});

	it("are read from git's objects, whatever became of the checkout, and their body is a patch git takes", async () => {
		const t = await team();
		const wt = t.at("worker-1");
		mkdirSync(join(wt, "src", "lib"), { recursive: true });
		const binary = Buffer.from([0, 1, 2, 255, 254, 10, 0]);
		writeFileSync(join(wt, "src", "lib", "data.bin"), binary);
		writeFileSync(join(wt, "src", 'odd "name".txt'), "olá\n");
		writeFileSync(join(wt, "src", "run.sh"), "#!/bin/sh\necho hi\n");
		chmodSync(join(wt, "src", "run.sh"), 0o755);
		writeFileSync(join(wt, "README"), "a project, and more\n");
		t.git("worker-1", "add", ".");
		t.git("worker-1", "commit", "-qm", "Añade src", "-m", "With a body.");
		t.land("worker-1");
		// The checkout moves on: what was delivered does not.
		rmSync(join(wt, "src"), { recursive: true });
		writeFileSync(join(wt, "README"), "gone\n");
		const { artifacts, left } = await t.delivered([whole("worker-1")]);
		expect(left).toEqual([]);
		const [a] = artifacts;
		expect(a).toMatchObject({
			id: t.git("worker-1", "rev-parse", "HEAD"),
			name: "Añade src",
			by: "worker-1",
			left: [],
		});
		expect(a!.files.map(({ path, size, exec }) => ({ path, size, exec }))).toEqual([
			{ path: "README", size: 20, exec: false },
			{ path: "src/lib/data.bin", size: 7, exec: false },
			{ path: 'src/odd "name".txt', size: 5, exec: false },
			{ path: "src/run.sh", size: 18, exec: true },
		]);
		expect(await readAll(fileOf(a!, "src/lib/data.bin").open(), 3)).toEqual(binary);
		expect(await textOf(a!, 'src/odd "name".txt')).toBe("olá\n");
		expect(await textOf(a!, "README")).toBe("a project, and more\n");
		const patch = join(t.root, "..", "a.patch");
		writeFileSync(patch, await readAll(a!.body!()));
		t.git("root", "checkout", "-q", "--detach", t.base);
		t.git("root", "am", "-q", patch);
		expect(t.git("root", "rev-parse", "HEAD^{tree}")).toBe(t.git("root", "rev-parse", `${t.branch}^{tree}`));
		expect(t.git("root", "log", "-1", "--format=%B")).toBe("Añade src\n\nWith a body.");
	});

	it("show a merge's own changes, against all its parents", async () => {
		const t = await team();
		t.commit("worker-1", "a.py", "one\n", "One");
		t.commit("worker-2", "a.py", "two\n", "Two");
		writeFileSync(join(t.at("worker-2"), "b.py"), "b\n");
		t.git("worker-2", "add", "b.py");
		t.git("worker-2", "commit", "-qm", "And b");
		t.land("worker-1");
		expect(() => t.git("worker-2", "merge", t.branch)).toThrow();
		writeFileSync(join(t.at("worker-2"), "a.py"), "one and two\n");
		t.git("worker-2", "commit", "-qam", "Merge both");
		t.land("worker-2");
		const { artifacts } = await t.delivered([whole("worker-2")]);
		expect(names(artifacts)).toEqual(["worker-2: Two", "worker-2: And b", "worker-2: Merge both"]);
		const merge = artifacts.at(-1)!;
		expect(merge.files.map((f) => f.path)).toEqual(["a.py"]);
		expect(await textOf(merge, "a.py")).toBe("one and two\n");
		const body = (await readAll(merge.body!())).toString();
		expect(body).toContain("Subject: Merge both\n");
		expect(body).toContain("++one and two\n");
		expect(body).not.toContain("b.py");
	});

	it("come with what is left out of them, and why", async () => {
		const t = await team();
		const wt = t.at("worker-1");
		rmSync(join(wt, "old.txt"));
		symlinkSync("README", join(wt, "link"));
		writeFileSync(Buffer.concat([Buffer.from(`${wt}/caf`), Buffer.from([0xe9])]), "latin-1 name\n");
		writeFileSync(join(wt, "kept.txt"), "kept\n");
		t.git("worker-1", "add", "-A");
		t.git("worker-1", "update-index", "--add", "--cacheinfo", `160000,${t.base},vendor/lib`);
		t.git("worker-1", "commit", "-qm", "A bit of everything");
		t.land("worker-1");
		const { artifacts } = await t.delivered([whole("worker-1")]);
		expect(artifacts[0]!.files.map((f) => f.path)).toEqual(["kept.txt"]);
		expect(artifacts[0]!.left).toEqual([
			{ what: "caf\ufffd", why: "its name is not UTF-8, as the names of files are here" },
			{ what: "link", why: "a symbolic link; body says where to" },
			{ what: "old.txt", why: "the commit removes it" },
			{ what: "vendor/lib", why: "a submodule; body says at which commit" },
		]);
		const body = (await readAll(artifacts[0]!.body!())).toString();
		expect(body).toContain("new file mode 120000");
		expect(body).toContain(`+Subproject commit ${t.base}`);
	});

	it("are named when they have not landed, and when no one knows whose they are", async () => {
		const t = await team();
		t.places.push({ id: "worker-3" });
		const mine = t.commit("worker-1", "a.py", "a\n", "Try a");
		const own = { what: `${mine.slice(0, 7)} Try a`, why: "in @worker-1's checkout, not on the team branch" };
		expect(await t.delivered([whole("worker-1")])).toEqual({ artifacts: [], left: [own] });
		// Not a commit of its other tasks.
		expect(await t.delivered([{ id: "worker-1", from: 0, until: 1000 }])).toEqual({ artifacts: [], left: [] });
		t.git("root", "checkout", "-q", t.branch);
		writeFileSync(join(t.root, "README"), "the user's\n");
		t.git("root", "commit", "-qam", "By the user");
		const stray = {
			what: `${t.git("root", "rev-parse", "--short=7", "HEAD")} By the user`,
			why: "on the team branch, but in no member's git log, so whose it is is not known",
		};
		expect(await t.delivered([whole("worker-1")])).toEqual({ artifacts: [], left: [own, stray] });
		expect(await t.delivered([whole("worker-3")])).toEqual({
			artifacts: [],
			left: [
				{
					what: "@worker-3's commits",
					why: "it works in the shared checkout, whose git log does not say whose they are",
				},
				stray,
			],
		});
		t.git("root", "checkout", "-q", "main");
		t.git("root", "branch", "-qD", t.branch);
		expect(await t.delivered([whole("worker-1")])).toEqual({
			artifacts: [],
			left: [{ what: "every commit", why: "the team branch is gone" }],
		});
	});

	it("are named one by one up to 20 when they have not landed, and then counted", async () => {
		const t = await team();
		const tries = Array.from({ length: 23 }, (_, i) => `Try ${i + 1}`);
		const who = "The user <user@example.com> now";
		execFileSync("git", ["fast-import", "--quiet", "--date-format=now"], {
			cwd: t.root,
			input: tries
				.map((s, i) => {
					const from = i ? "" : `from ${t.base}\n`;
					return `commit refs/heads/swarm/run/worker-1\ncommitter ${who}\ndata ${s.length}\n${s}\n${from}\n`;
				})
				.join(""),
		});
		const { left } = await t.delivered([whole("worker-1")]);
		expect(left.map((l) => l.what.replace(/^[0-9a-f]{7} /, ""))).toEqual([...tries.slice(0, 20), "3 more like these"]);
		expect(new Set(left.map((l) => l.why))).toEqual(new Set(["in @worker-1's checkout, not on the team branch"]));
	});
});

describe("gitOutput", { timeout: 60_000 }, () => {
	it("gives any piece of a large file, in any order, with little of it in memory", async () => {
		const t = await team();
		const size = 12 * 1024 * 1024;
		const big = Buffer.alloc(size);
		for (let i = 0; i < size; i += 4) big.writeUInt32LE((i * 2654435761) >>> 0, i);
		writeFileSync(join(t.root, "big"), big);
		const blob = t.git("root", "hash-object", "-w", "big");
		const s = gitOutput(t.root, ["cat-file", "blob", blob]);
		const before = process.memoryUsage().arrayBuffers;
		expect(Buffer.compare(await s.read(0, 8192), big.subarray(0, 8192))).toBe(0);
		await sleep(200);
		expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(4 * 1024 * 1024);
		// The whole of it, in order; then a piece further back, one further on, and the end. No read is
		// short before the end: a program that reads through a mount may take a short one for the end.
		const hash = createHash("sha256").update(big.subarray(0, 8192));
		let short = 0;
		for (let at = 8192; at < size; ) {
			const b = await s.read(at, 256 * 1024);
			if (b.length < Math.min(256 * 1024, size - at)) short++;
			hash.update(b);
			at += b.length;
		}
		expect(hash.digest("hex")).toBe(createHash("sha256").update(big).digest("hex"));
		expect(short).toBe(0);
		expect((await s.read(size, 100)).length).toBe(0);
		expect(Buffer.compare(await s.read(1_000_001, 77), big.subarray(1_000_001, 1_000_078))).toBe(0);
		const two = [s.read(9_000_000, 10), s.read(6_000_000, 10)];
		expect(Buffer.concat(await Promise.all(two))).toEqual(
			Buffer.concat([big.subarray(9_000_000, 9_000_010), big.subarray(6_000_000, 6_000_010)]),
		);
		expect((await s.read(size - 5, 100)).length).toBe(5);
		expect((await s.read(size + 5, 100)).length).toBe(0);
		// Closed while a read is on its way: the read ends.
		const cut = s.read(size - 100, 50).catch(() => EMPTY);
		s.close();
		expect((await cut).length).toBeLessThanOrEqual(50);
		expect((await s.read(0, 10)).length).toBe(0);
		// Closed in the middle of the file: git, which waits for someone to read on, ends too.
		const some = gitOutput(t.root, ["cat-file", "blob", blob]);
		const running = () => execFileSync("ps", ["-A", "-o", "args="], { encoding: "utf8" }).includes(blob);
		await some.read(0, 10);
		expect(running()).toBe(true);
		some.close();
		for (const end = Date.now() + 5000; running() && Date.now() < end; ) await sleep(20);
		expect(running()).toBe(false);
	});

	it("gives git's own words when it fails", async () => {
		const t = await team();
		const s = gitOutput(t.root, ["cat-file", "blob", "0".repeat(40)]);
		await expect(s.read(0, 10)).rejects.toThrow(/^(fatal|error): /);
		s.close();
	});
});
const EMPTY = new Uint8Array(0);

describe("a member's folder, without git", () => {
	const at = (folder: string) => deliveries({ team: () => undefined, places: () => [{ id: "worker-1", folder }] });

	it("is one artifact, with its files as they are now and what is left out", async () => {
		const folder = join(tmp(), "worker-1");
		const mine = at(folder);
		// No folder yet, and then nothing in it: nothing was delivered.
		expect(await mine([whole("worker-1")])).toEqual({ artifacts: [], left: [] });
		mkdirSync(join(folder, "src"), { recursive: true });
		expect(await mine([whole("worker-1")])).toEqual({ artifacts: [], left: [] });
		writeFileSync(join(folder, "src", "csv.py"), "import csv\n");
		writeFileSync(join(folder, "run.sh"), "#!/bin/sh\n");
		chmodSync(join(folder, "run.sh"), 0o755);
		mkdirSync(join(folder, "node_modules", "x"), { recursive: true });
		writeFileSync(join(folder, "src", "csv.pyc"), "compiled");
		symlinkSync("/etc/hostname", join(folder, "link"));
		execFileSync("mkfifo", [join(folder, "pipe")]);
		writeFileSync(Buffer.concat([Buffer.from(`${folder}/caf`), Buffer.from([0xe9])]), "");
		const { artifacts, left } = await mine([whole("worker-1")]);
		expect(left).toEqual([]);
		expect(artifacts.length).toBe(1);
		const [a] = artifacts;
		expect(a).toMatchObject({ id: "folder-worker-1", name: "@worker-1's folder as it is now", by: "worker-1" });
		expect(a!.body).toBeUndefined();
		expect(a!.files.map(({ path, size, exec }) => ({ path, size, exec }))).toEqual([
			{ path: "run.sh", size: 10, exec: true },
			{ path: "src/csv.py", size: 11, exec: false },
		]);
		expect(a!.left).toEqual([
			{ what: "caf\ufffd", why: "its name is not UTF-8, as the names of files are here" },
			{ what: "link", why: "a symbolic link" },
			{ what: "node_modules", why: "a cache or an installed dependency" },
			{ what: "pipe", why: "not a regular file" },
			{ what: "src/csv.pyc", why: "a cache or an installed dependency" },
		]);
		expect(await textOf(a!, "src/csv.py")).toBe("import csv\n");
		// As it is now: a longer file reads longer.
		const open = fileOf(a!, "src/csv.py").open();
		expect(Buffer.from(await open.read(7, 100)).toString()).toBe("csv\n");
		appendFileSync(join(folder, "src", "csv.py"), "more\n");
		expect(Buffer.from(await open.read(11, 100)).toString()).toBe("more\n");
		open.close();
	});

	it("does not follow a link put in place of a file or of a folder, and does not say where it is", async () => {
		const parent = tmp();
		const folder = join(parent, "worker-1");
		mkdirSync(join(folder, "src"), { recursive: true });
		mkdirSync(join(parent, "private"));
		writeFileSync(join(parent, "private", "a"), "secret\n");
		writeFileSync(join(folder, "src", "a"), "mine\n");
		writeFileSync(join(folder, "b"), "mine\n");
		writeFileSync(join(folder, "c"), "mine\n");
		const [a] = (await at(folder)([whole("worker-1")])).artifacts;
		rmSync(join(folder, "b"));
		symlinkSync(join(parent, "private", "a"), join(folder, "b"));
		renameSync(join(folder, "src"), join(parent, "src"));
		symlinkSync(join(parent, "private"), join(folder, "src"));
		rmSync(join(folder, "c"));
		await expect(textOf(a!, "b")).rejects.toThrow(/^permission denied \(ELOOP\)$/);
		await expect(textOf(a!, "src/a")).rejects.toThrow(/^permission denied$/);
		await expect(textOf(a!, "c")).rejects.toThrow(/^file does not exist$/);
	});
});
