// The end-of-run check of the user's checkout: what it sees change.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	addScratchWorktree,
	checkoutChanges,
	checkoutState,
	cleanupWorktrees,
	fewPaths,
	uncommitted,
} from "../src/controller/git.ts";

const env = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@e",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@e",
};
const git = (cwd: string, ...a: string[]) =>
	execFileSync("git", ["-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8", env }).trim();

/** A repository with a submodule at vendor/lib, whose file lib.txt the user has already edited. */
function dirtySubmodule(): { root: string; sub: string } {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-checkout-")));
	const lib = join(base, "lib");
	const root = join(base, "app");
	mkdirSync(lib);
	git(lib, "init", "-q", "-b", "main");
	writeFileSync(join(lib, "lib.txt"), "lib\n");
	git(lib, "add", ".");
	git(lib, "commit", "-qm", "lib");
	mkdirSync(root);
	git(root, "init", "-q", "-b", "main");
	writeFileSync(join(root, "app.txt"), "app\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "app");
	git(root, "submodule", "add", "-q", lib, "vendor/lib");
	git(root, "commit", "-qm", "add lib");
	const sub = join(root, "vendor", "lib");
	writeFileSync(join(sub, "lib.txt"), "the user's edit\n");
	return { root, sub };
}

describe("uncommitted", () => {
	it("names what the commit does not have, without what git ignores, caches and dependencies", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "swarm-uncommitted-")));
		git(root, "init", "-q", "-b", "main");
		mkdirSync(join(root, "src"));
		for (const f of ["src/a.py", "gone.txt", "same.txt"]) writeFileSync(join(root, f), "1\n");
		writeFileSync(join(root, ".gitignore"), "*.log\n");
		git(root, "add", ".");
		git(root, "commit", "-qm", "init");
		// Whatever the user has set for git status.
		git(root, "config", "status.showUntrackedFiles", "no");
		expect(await uncommitted(root)).toEqual([]);

		appendFileSync(join(root, "src/a.py"), "2\n");
		git(root, "rm", "-q", "gone.txt");
		for (const d of ["src/__pycache__", "node_modules/x", "new dir"]) mkdirSync(join(root, d), { recursive: true });
		for (const f of ["src/__pycache__/a.pyc", "node_modules/x/i.js", "b.pyc", "run.log", "new dir/é.txt", "answer.txt"])
			writeFileSync(join(root, f), "3\n");
		expect(await uncommitted(root)).toEqual([
			{ path: "gone.txt", untracked: false },
			{ path: "src/a.py", untracked: false },
			{ path: "answer.txt", untracked: true },
			{ path: "new dir/", untracked: true },
		]);
		expect(fewPaths(["1", "2", "3", "4", "5"])).toBe("1, 2, 3, 4, 5");
		expect(fewPaths(["1", "2", "3", "4", "5", "6", "7"])).toBe("1, 2, 3, 4, 5 and 2 more");
	});
});

describe("cleanupWorktrees", () => {
	it("removes a worktree with nothing but caches in it, and keeps one with anything else", async () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-cleanup-")));
		const root = join(base, "repo");
		mkdirSync(join(root, "node_modules"), { recursive: true });
		git(root, "init", "-q", "-b", "main");
		for (const f of ["a.py", "node_modules/kept.js"]) writeFileSync(join(root, f), "1\n");
		git(root, "add", ".");
		git(root, "commit", "-qm", "init");
		const tree = async (member: string, leave: (path: string) => void) => {
			const wt = await addScratchWorktree(root, base, member, "main");
			leave(wt.path);
			return wt;
		};
		const cache = (path: string) => {
			mkdirSync(join(path, "__pycache__"));
			for (const f of ["__pycache__/a.pyc", "b.pyc"]) writeFileSync(join(path, f), "3\n");
		};
		const trees = [
			await tree("clean", () => {}),
			await tree("ran", cache),
			await tree("wrote", (path) => {
				cache(path);
				writeFileSync(join(path, "report.md"), "found\n");
			}),
			await tree("edited", (path) => appendFileSync(join(path, "a.py"), "2\n")),
			// A file that the project itself keeps in such a folder, edited, is work.
			await tree("patched", (path) => appendFileSync(join(path, "node_modules/kept.js"), "2\n")),
			// So is a link of that name, which leads elsewhere.
			await tree("linked", (path) => symlinkSync(root, join(path, ".venv"))),
		];
		const { removed, kept } = await cleanupWorktrees(root, trees);
		expect(removed.map((t) => t.member)).toEqual(["clean", "ran"]);
		expect(kept.map((k) => [k.worktree.member, k.reason])).toEqual(
			["wrote", "edited", "patched", "linked"].map((member) => [member, "uncommitted changes"]),
		);
		expect(existsSync(join(base, "worktrees", "ran"))).toBe(false);
		expect(existsSync(join(base, "worktrees", "wrote", "__pycache__", "a.pyc"))).toBe(true);
		expect(existsSync(join(root, "a.py"))).toBe(true);
	});
});

describe("checkoutState and checkoutChanges", () => {
	it("sees a further edit inside a submodule that was already dirty", async () => {
		const { root, sub } = dirtySubmodule();
		const before = await checkoutState(root);
		expect(before.status).toBe(" M vendor/lib");
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([]);
		appendFileSync(join(sub, "lib.txt"), "overwritten by the run\n");
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([
			"changed again (it was already uncommitted): vendor/lib",
		]);
	});

	it("leaves out the caches of a program that was run there, and no file of the project's", async () => {
		const { root } = dirtySubmodule();
		mkdirSync(join(root, "node_modules"));
		writeFileSync(join(root, "node_modules", "kept.js"), "1\n");
		git(root, "add", "-f", "node_modules/kept.js");
		git(root, "commit", "-qm", "kept");
		const before = await checkoutState(root);
		for (const dir of ["__pycache__", "src/__pycache__"]) {
			mkdirSync(join(root, dir), { recursive: true });
			writeFileSync(join(root, dir, "a.cpython-313.pyc"), "x");
		}
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([]);
		appendFileSync(join(root, "node_modules", "kept.js"), "2\n");
		writeFileSync(join(root, "src", "a.py"), "1\n");
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([
			"new or changed: node_modules/kept.js, src/a.py",
		]);
	});

	it("sees a new file, staging and a commit inside a dirty submodule", async () => {
		const { root, sub } = dirtySubmodule();
		const before = await checkoutState(root);
		writeFileSync(join(sub, "new.txt"), "x\n");
		const untracked = await checkoutState(root);
		expect(checkoutChanges(before, untracked).join(" ")).toContain("vendor/lib");
		git(sub, "add", "new.txt");
		const staged = await checkoutState(root);
		expect(checkoutChanges(untracked, staged).join(" ")).toContain("vendor/lib");
		git(sub, "commit", "-qm", "run's commit");
		expect(checkoutChanges(staged, await checkoutState(root)).join(" ")).toContain("vendor/lib");
	});
});

describe("checkoutState in a nested repository with a rename", () => {
	it("reads a staged rename's source as a path, not as a status entry", async () => {
		const { root, sub } = dirtySubmodule();
		writeFileSync(join(sub, "foo.env"), "x\n");
		writeFileSync(join(sub, ".gitignore"), ".env\n");
		git(sub, "add", "foo.env", ".gitignore");
		git(sub, "commit", "-qm", "foo.env");
		git(sub, "mv", "foo.env", "renamed.env");
		writeFileSync(join(sub, ".env"), "ignored\n");
		const before = await checkoutState(root);
		// An ignored file is not part of the status: changing it changes nothing git reports.
		writeFileSync(join(sub, ".env"), "ignored, changed\n");
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([]);
		// The renamed file itself still counts.
		appendFileSync(join(sub, "renamed.env"), "y\n");
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([
			"changed again (it was already uncommitted): vendor/lib",
		]);
	});
});
