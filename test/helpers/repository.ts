// A repository with a team branch and a worktree for each member, as a run makes them (src/controller/git.ts).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workplace } from "../../src/controller/deliveries.ts";
import { addWorktree } from "../../src/controller/git.ts";

export async function repository(members = ["worker-1", "worker-2"]) {
	const root = join(mkdtempSync(join(tmpdir(), "swarm-deliver-")), "repo");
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
	};
}
