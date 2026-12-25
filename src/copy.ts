// The copy of its work that an agent sends with a post (copy, in post_message). Its own process says
// what the copy is of, and signs that with the post: the commit that its worktree is at or, without git,
// the files of its folder as they are now. The run checks it, and opens it to those the post is to
// (controller/sharing.ts).
import { folderFiles, stateOf } from "./controller/folders.ts";
import { fewPaths, git, uncommitted } from "./controller/git.ts";

/** A copy, as its post says it (board/work.ts), and what its author is to know about it. */
export interface CopyNow {
	copy: string;
	note?: string;
}

const no = (why: string) => new Error(`Post not sent: ${why}`);

/** The copy that a member sends now. `sends` is what its run lets it send: "commit", "files" or nothing. */
export async function copyNow(sends: string | undefined, cwd = process.cwd()): Promise<CopyNow> {
	if (sends === "files") {
		const files = folderFiles(cwd);
		if (!files.size)
			throw no("your folder has no file to send a copy of. Save your work there first, or leave copy out.");
		return { copy: `files ${stateOf(files)}` };
	}
	if (sends !== "commit") throw no("you have no work of your own here that you could send a copy of. Leave copy out.");
	const sha = await git(cwd, "rev-parse", "--verify", "HEAD^{commit}");
	const left = (await uncommitted(cwd)).map((f) => f.path);
	return {
		copy: `commit ${sha}`,
		...(left.length
			? {
					note: `The copy is of your commit ${sha.slice(0, 7)}. What you have not committed is not in it: ${fewPaths(left)}.`,
				}
			: {}),
	};
}
