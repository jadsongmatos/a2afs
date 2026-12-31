// Where a member's commands ran. Its own process says so with its posts, for the run to know what a
// check was made on (controller/reviews.ts). The model neither sees this nor says it.
//
// A verifier has a place that is only for checking: a checkout that is moved to the team's latest commit
// for it, or, without git, a folder of its own for copies of the workers' files. It says with each post
// where its last command ran. In git that is no commit when the checkout had a version of its own of a file
// that the run made: a small model mended the program there, saw that it worked, and signed off on the
// commit, which did not have that.
//
// Any other member checks work beside its own, so it says this only with the answer to a review:
//   in git       the commit that its worktree was at when its last command ended, if the files there were
//                that commit's. To go there and back is no check: a command that only runs git does not count
//   without git  what the folder `review` in its scratch folder held before and after its last command
import { execFileSync } from "node:child_process";
import { verdictOf } from "./board/review.ts";
import { folderFiles } from "./controller/folders.ts";
import { ownVersions } from "./controller/git.ts";
import { parseBash } from "./guard.ts";
import type { Draft } from "./message.ts";

/** How a member is told, by its process's environment, to say where its commands ran. */
export interface Reports {
	/**
	 * In git: for a verifier's checkout, the commit that the run's work starts from, or "1" when the members
	 * share it; "clean" for a worktree that its member works in.
	 */
	head?: string | undefined;
	/** Without git: "1" for a verifier's own folder, else the path of the folder that a member checks work in. */
	folder?: string | undefined;
}

/** The commit that the checkout in `cwd` is at; with `clean`, only if no file that git tracks has changed. */
function commitAt(cwd: string, clean: boolean): string | undefined {
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	try {
		if (!clean) return git("rev-parse", "--verify", "-q", "HEAD^{commit}");
		// It takes no lock: a git command that the member left running may need it.
		const status = git("--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=no");
		if (status.split("\n").some((line) => !line.startsWith("#"))) return undefined;
		return /^# branch\.oid ([0-9a-f]+)$/m.exec(status)?.[1];
	} catch {
		return undefined;
	}
}

/** Whether a bash command runs nothing but git. */
export function onlyGit(command: string): boolean {
	try {
		return parseBash(command).every(({ words }) => {
			const first = words.find((w) => !/^\w+=/.test(w.text))?.text;
			return first === undefined || first === "git" || first === "cd";
		});
	} catch {
		return false;
	}
}

/** What a member's process keeps of its commands, for its posts. */
export function commandsRan({ head, folder }: Reports, cwd = process.cwd()) {
	const own = (head !== undefined && head !== "clean") || folder === "1";
	const base = own && head !== "1" ? head : undefined;
	const place = folder === "1" ? cwd : folder;
	const snapshots = new Map<string, Record<string, string>>();
	const versions = new Map<string, ReturnType<typeof ownVersions>>();
	let tested: string | undefined;
	let ran: Draft["ran"];
	return {
		/** A bash command is about to start. */
		starts(call: string): void {
			if (place) snapshots.set(call, Object.fromEntries(folderFiles(place)));
			if (base) versions.set(call, ownVersions(cwd, base));
		},
		/** It ended. */
		ended(call: string, command: string): void {
			if (place) {
				// A copy that the command itself made (`run checks && cp ../worker-1/app.py .`) was not there for its checks.
				const before = snapshots.get(call);
				snapshots.delete(call);
				ran = before ? { before, after: Object.fromEntries(folderFiles(place)) } : undefined;
			} else if (head && (own || !onlyGit(command))) {
				// What the command itself wrote, such as a report that the tests make anew, is its output.
				const before = versions.get(call);
				versions.delete(call);
				const now = base && before?.size ? ownVersions(cwd, base) : new Map();
				const mended = [...now].some(([path, at]) => before!.has(path) && before!.get(path) === at);
				tested = mended ? undefined : commitAt(cwd, !own);
			}
		},
		/** What a post made now says of them, with the review in it, if any. */
		said(review: string | undefined): Pick<Draft, "tested" | "ran" | "review"> {
			const answers = verdictOf(review) !== undefined;
			return {
				...(review ? { review: answers && tested ? `${review} ${tested}` : review } : {}),
				...(tested && (own || answers) ? { tested } : {}),
				...(ran && (own || answers) ? { ran } : {}),
			};
		},
	};
}
