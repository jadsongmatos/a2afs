// A review: an agent asks another to check a piece of work. It is a task like any other (tasks.ts): a
// brief asks for it and a result answers it. One header of the two posts, `Review:`, says the rest, and
// so does a tag of their signed events (work.ts):
//
//	of a brief, what to check     all        the team's work, as it stands when it is checked
//	                              2          what a task made: the number of any post of the task
//	                              4f1c2e9    a commit, with all that it was made on
//	of a result, what was found   good       it is as it should be
//	                              fault      it is not, and the text says what is wrong
//
// After good or fault stands the commit where the last command of the result's author ended, which
// that author's own process puts there. Without git there is none: the task's file `checked` lists the
// files as they were.
//
// A result that says what was found, with a Ref to work of others, is a check of that work even when no
// brief asked for it, if its author was shown that work: by default nobody sees a teammate's (../ns.ts).
// Who may ask, who may answer, and which checks count, is the run's to say (../controller/reviews.ts).
import type { PostKind } from "../types.ts";

/** What a review found, and at which commit. */
export interface Verdict {
	good: boolean;
	at?: string;
}

/** What a review is to check. */
export type Subject = { all: true } | { task: number } | { commit: string };

/** A commit, whole or shortened, as `git log --oneline` shows it. */
const COMMIT = /^[0-9a-f]{7,64}$/;
/** A post's number. A longer row of digits is a commit. */
const POST = /^[1-9]\d{0,5}$/;

const WHAT = "the number of a task, a commit (7 digits or more of it), or all for the team's work as it stands";
const FOUND = "good, or fault when something is wrong";

/** For whoever gave a post a review that it was not to have: a model may fill in every field there is. */
export const NO_REVIEW = "If this post asks for no review, leave review out.";

/** A Review header in its one form. Throws what to write when it is not one. */
export function parseReview(text: string): string {
	const v = text.trim().toLowerCase();
	const [, found, at] = /^(good|fault)(?:\s+(\S+))?$/.exec(v) ?? [];
	if (found && (!at || COMMIT.test(at))) return at ? `${found} ${at}` : found;
	const [, what = ""] = /^(?:(?:task|post|commit)\s+)?#?(\S+)$/.exec(v) ?? [];
	if (what === "all" || POST.test(what) || COMMIT.test(what)) return what;
	throw new Error(
		`Review must be what to check (${WHAT}) or what a review found (${FOUND}), not ${JSON.stringify(text)}. Any other post has none.`,
	);
}

/** What the review of a result found; undefined for a review that asks for one. */
export function verdictOf(review: string | undefined): Verdict | undefined {
	const [found, at] = (review ?? "").split(" ");
	return found === "good" || found === "fault" ? { good: found === "good", ...(at ? { at } : {}) } : undefined;
}

/** What the review of a brief is to check; undefined for one that says what was found. */
export function subjectOf(review: string | undefined): Subject | undefined {
	if (!review || verdictOf(review)) return undefined;
	if (review === "all") return { all: true };
	return POST.test(review) ? { task: Number(review) } : { commit: review };
}

/** The review of a post of this kind, in its one form. Only a brief can ask for one, and only a result answer it. */
export function reviewIn(kind: PostKind | undefined, text: string): string {
	const review = parseReview(text);
	const answers = verdictOf(review) !== undefined;
	if (kind === "brief" && answers)
		throw new Error(
			`Post not sent: a brief asks for a review. Set review to what is to be checked: ${WHAT}. To answer a review, set kind to result.`,
		);
	if (kind === "result" && !answers)
		throw new Error(
			`Post not sent: a result says what a review found. Set review to ${FOUND}. Set ref to the post number of the task that you checked. To ask for a review, set kind to brief.`,
		);
	if (kind !== "brief" && kind !== "result")
		throw new Error(
			"Post not sent: only a brief, which asks for a review, and a result, which answers one, have review. Set kind to one of them, or leave review out.",
		);
	return review;
}

/** A commit as the board's readers see it. */
const short = (sha: string) => sha.slice(0, 12);

/** What a brief's review is to check, in words. */
export function subjectWords(review: string): string {
	const s = subjectOf(review);
	return !s || "all" in s ? "all the work" : "task" in s ? `#${s.task}` : `commit ${short(s.commit)}`;
}

/** What a post's review says, for whoever reads the post. */
export function reviewWords(review: string): string {
	const found = verdictOf(review);
	if (!found) return `a review of ${subjectWords(review)}`;
	return `${found.good ? "found good" : "found a fault"}${found.at ? ` at ${short(found.at)}` : ""}`;
}
