// What is still missing before a run may end. It is decided here and nowhere else, whoever asks: the
// agent that wants to finish the run (swarm_finish), a run that stands still, or a run that ends by
// itself. It goes by facts alone (RunNow), which the run puts together (controller.ts, reviews.ts): how
// its members stand, its tasks, the team's work as it is now, and the checks that were made of that. It
// waits for nothing and asks no one, so it can be worked out at any time, in no one's turn.
//
// When a plan has verifiers, the latest state of the work must be signed off before the run ends:
//
//   - by each verifier that is running, on all of the work: that is what the plan has them for
//   - when none is running any more, by agents that were asked for a review (../board/review.ts) and made
//     none of the work. Several reviews may be one sign-off, if together they cover all of it. What a
//     verifier signed off before it went still counts
//
// A plan without a verifier ends without a sign-off. In every run, though, a fault that a review found
// holds until a later review finds the same work good.
import type { BoardEntry, MemberId } from "../types.ts";

/** Something that is missing, in words for whoever has to do it. */
export interface Unmet {
	text: string;
	/** The agents that can do something about it; none when there is nothing to do but wait. */
	who: MemberId[];
	/** It ends by itself: an agent is at work, or soon will be. */
	busy?: true;
}

/** A piece of the team's work that a review may be of, and who made it, if that is known. */
export interface Piece {
	id: string;
	by?: MemberId;
}

/** The team's work as it is now. */
export type TeamWork =
	| {
			/** Commits on the team branch, each a piece, by its SHA, from the oldest. */
			kind: "commits";
			branch: string;
			/** The latest one; undefined when the branch has none of the run's own yet. */
			head?: string;
			pieces: Piece[];
			/** Who made any of it, or a commit that touches the same files. */
			makers: MemberId[];
	  }
	| {
			/** Without git: files in the workers' own folders. Those of one worker are a piece, by its name. */
			kind: "folders";
			/** One hash of all of them. */
			head: string;
			pieces: Piece[];
			makers: MemberId[];
			/** The workers that were asked for work and have no file. */
			empty: MemberId[];
	  }
	/** The user's checkout, which the members share: who made what there is not known. */
	| { kind: "checkout" };

/** A check of the team's work, by its post: a verifier's sign-off, or the answer to a review. */
export interface Check {
	seq: number;
	by: MemberId;
	/** What it found; undefined for a verifier's sign-off in its own words, which are for its reader to judge. */
	found?: "good" | "fault";
	/** What was to be checked (../board/review.ts): all, for a sign-off that no one asked for. */
	review: string;
	/** The pieces of the work, as it is now, that this is. */
	of: "all" | string[];
	/** Its author was asked for it. */
	asked: boolean;
	/** The state of the work that it was made on: a commit, or without git the hash of the workers' files. */
	at?: string;
	/** Something that its author ran did run on that. */
	ran: boolean;
	/** In git: it names that commit. */
	named: boolean;
	/** Without git: why the files that its author had were not the workers'. */
	gap?: Unmet;
	/** Who made what was to be checked. */
	authors: MemberId[];
}

/** A run as it stands. */
export interface RunNow {
	/** Who gives out the run's work and gets its sign-off. */
	lead: MemberId;
	/** The lead judges when the tasks are done. When no one does, the run needs each of them to be done. */
	led: boolean;
	/** Members in a turn, or with one on its way. */
	working: MemberId[];
	/** Members whose last turn was cut short and goes on later: why, and when. */
	resuming: { id: MemberId; why: string }[];
	/** Agents that are only joining the run. */
	joining: MemberId[];
	/** Requests of the lead's that a member refused, in the post `seq`, and that the lead has not answered. */
	refused: { seq: number; by: MemberId; asked: number }[];
	/** The tasks that are not over, and why. Those handed on are the task of whoever has them now. */
	tasks: { n: number; who: MemberId[]; why: string }[];
	workers: MemberId[];
	work: TeamWork;
	/** The plan's verifiers, and whether each is running. */
	verifiers: { id: MemberId; runs: boolean }[];
	/** From the oldest. */
	checks: Check[];
	/** The running members that made none of the work: any of them can review it. */
	free: MemberId[];
	/** The members can suggest a new agent. */
	suggest: boolean;
}

/**
 * The requests of the lead's that a member refused and that wait for an answer. A corrected request is
 * one (a post with a Ref to the refusal, or a later brief for that member), and so is a post with that
 * Ref that says why the work is dropped.
 */
export function unanswered(entries: readonly BoardEntry[], lead: MemberId): RunNow["refused"] {
	return entries.flatMap((r) => {
		const asked = r.kind === "reject" ? entries.find((e) => e.seq === r.ref) : undefined;
		if (asked?.from !== lead) return [];
		const answers = (e: BoardEntry) => e.ref === r.seq || (e.kind === "brief" && e.to.includes(r.from));
		return entries.some((e) => e.seq > r.seq && e.from === lead && answers(e))
			? []
			: [{ seq: r.seq, by: r.from, asked: asked.seq }];
	});
}

/** Why a no-git sign-off whose last command did not run on the workers' files does not count. */
export const UNTESTED =
	"the workers' files were not all in its folder, unchanged, both before its last command started and after it ended, so that command did not run on them (copy them in one command, then run the checks in the next).";

/** "@a", "@a and @b", "@a, @b and @c". */
export const names = (ids: readonly MemberId[]): string => {
	const at = ids.map((id) => `@${id}`);
	return at.length > 1 ? `${at.slice(0, -1).join(", ")} and ${at.at(-1)}` : (at[0] ?? "");
};
export const short = (sha: string | undefined): string => sha?.slice(0, 7) ?? "no commit";

/** What is still missing before the run may end; none when it may end now. */
export function stillMissing(run: RunNow): Unmet[] {
	const { working, resuming, joining, lead } = run;
	return [
		...(working.length
			? [
					{
						text: `${working.map((id) => `@${id}`).join(", ")} ${working.length === 1 ? "is" : "are"} still working (a turn is in progress).`,
						who: [],
						busy: true as const,
					},
				]
			: []),
		...resuming.map(({ id, why }) => ({ text: `@${id} is still working (${why}).`, who: [], busy: true as const })),
		// A member that refused a request waits for the answer to it.
		...run.refused.map((r) => ({
			text: `@${r.by} refused #${r.asked} in #${r.seq}, and @${lead} has not answered it: post a corrected brief to @${r.by} with ref ${r.seq}, or say there why that work is dropped.`,
			who: [lead],
		})),
		...(run.led ? [] : run.tasks.map((t) => ({ text: `The task #${t.n} is not done: ${t.why}.`, who: t.who }))),
		...unmade(run),
		...unsigned(run),
		...faults(run),
		...joining.map((id) => ({
			text: `@${id} is still working (it is joining the run).`,
			who: [],
			busy: true as const,
		})),
	];
}

/** The work that is not there. */
function unmade({ work, workers }: RunNow): Unmet[] {
	if (work.kind === "commits" && !work.head)
		return [{ text: `No member has landed a commit on \`${work.branch}\` yet.`, who: workers }];
	return work.kind === "folders" ? work.empty.map((id) => ({ text: `@${id}'s folder is empty.`, who: [id] })) : [];
}

/** Whether there is work to sign off. In a checkout that the members share, no one can tell. */
const hasWork = (work: TeamWork) => work.kind === "checkout" || (work.head !== undefined && work.pieces.length > 0);

/** Whether a check is of the work as it is now, and its author ran something on that. */
const holds = (c: Check, work: TeamWork) =>
	work.kind === "checkout" || (c.at === work.head && c.ran && c.named && !c.gap);

/** Whether these checks together are of all of the work. */
const coverAll = (checks: readonly Check[], work: TeamWork): boolean =>
	checks.some((c) => c.of === "all") ||
	(work.kind !== "checkout" && work.pieces.every((p) => checks.some((c) => c.of.includes(p.id))));

/** What the plan has verifiers for: the latest state of the work, signed off. */
function unsigned(run: RunNow): Unmet[] {
	const { verifiers, work } = run;
	if (!verifiers.length || !hasWork(work)) return [];
	const running = verifiers.filter((v) => v.runs);
	// One that is there to check all of the work does it, whoever else has.
	if (running.length) return running.flatMap((v) => unsignedBy(run, v.id) ?? []);
	const reviews = run.checks.filter((c) => c.found !== "fault" && holds(c, work) && maySign(run, c));
	return coverAll(reviews, work) ? [] : [noVerifier(run)];
}

/** Whether an agent's check can be the sign-off when no verifier is running: it checks work that it has no part in. */
function maySign({ verifiers, work }: RunNow, c: Check): boolean {
	if (verifiers.some((v) => v.id === c.by)) return true;
	return c.asked && work.kind !== "checkout" && !work.makers.includes(c.by);
}

/** Why a running verifier has not signed off on the work as it is now; undefined when it has. */
function unsignedBy({ checks, work, lead }: RunNow, verifier: MemberId): Unmet | undefined {
	const own = checks.filter((c) => c.by === verifier);
	const good = own.filter((c) => c.found !== "fault" && holds(c, work));
	if (coverAll(good, work)) return undefined;
	const last = own.at(-1);
	const who = [verifier];
	const it = last?.found === "fault" ? "it found a fault" : last && last.of !== "all" ? "its last review" : "";
	const partly = `${it} (#${last?.seq})${last?.found === "fault" ? "" : " was not of all the work"}`;
	if (work.kind === "checkout")
		return { text: `@${verifier} has not signed off yet (a post to @${lead} with kind result).`, who };
	if (work.kind === "folders") {
		if (!last) return { text: `@${verifier} has not signed off (a post to @${lead} with kind result).`, who };
		const sign = `@${verifier}'s sign-off (#${last.seq})`;
		if (last.at !== work.head) return { text: `Files in the workers' folders changed after ${sign}.`, who };
		if (last.gap) return { text: `${sign} does not count: ${last.gap.text}`, who: last.gap.who };
		if (last.ran) return { text: `@${verifier} has not signed off on the workers' files: ${partly}.`, who };
		return {
			text: `${sign} does not count: ${UNTESTED} @mention it to run the checks again and sign off.`,
			who,
		};
	}
	const sha = short(work.head);
	const missing = `@${verifier} has not signed off on the last commit of \`${work.branch}\` (${sha})`;
	const why = (text: string): Unmet => ({ text: `${missing}: ${text}`, who });
	if (!last)
		return why(
			`a sign-off is a post to @${lead} with kind result that names ${sha}, made while its checkout is at ${sha} (each wake moves it there).`,
		);
	if (last.at !== work.head)
		return why(
			`its last sign-off (#${last.seq}) was posted with its checkout at ${short(last.at)}, so it covers that commit, not ${sha}. @mention it to check ${sha}: each wake moves its checkout there.`,
		);
	if (!last.ran)
		return why(
			`its last sign-off (#${last.seq}) was posted at ${sha}, but none of its commands ran there after its checkout moved to it, so ${sha} was not tested. @mention it to run the tests at ${sha}.`,
		);
	if (!last.named) return why(`its last sign-off (#${last.seq}) was made at ${sha} but must name that commit.`);
	return why(`${partly}.`);
}

/** What to do when the plan's verifiers are gone and the work as it is now has no sign-off. */
function noVerifier(run: RunNow): Unmet {
	const { work, free } = run;
	const ids = run.verifiers.map((v) => v.id);
	const on =
		work.kind === "commits"
			? ` on the last commit of \`${work.branch}\` (${short(work.head)})`
			: work.kind === "folders"
				? " on the workers' files as they are now"
				: "";
	const nobody =
		work.kind === "checkout"
			? "No one else can: the members share one checkout, so who made what is not known"
			: "No one here can review it, since each has made some of it";
	const ask = free.length
		? `Ask ${free.length > 1 ? `one of ${names(free)}` : names(free)}, who made none of the work, for a review: a post with kind brief and review all.`
		: `${nobody}${run.suggest ? ": suggest a new verifier with suggest_agent" : ""}.`;
	const why = notEnough(run);
	return {
		text: `${names(ids)} ${ids.length > 1 ? "have" : "has"} not signed off${on}, and ${ids.length > 1 ? "are" : "is"} not running any more. ${ask}${why && ` ${why}`}`,
		who: [run.lead],
	};
}

/** Why the last review that found the work good is not the sign-off, if there is one. */
function notEnough(run: RunNow): string {
	const { work, checks } = run;
	const last = checks.findLast((c) => c.found === "good");
	if (!last || work.kind === "checkout") return "";
	const it = `@${last.by}'s review (#${last.seq})`;
	if (!maySign(run, last)) return `${it} is not enough: @${last.by} made some of the work itself.`;
	if (last.at !== work.head)
		return work.kind === "commits"
			? `${it} was made at ${short(last.at)}, so it says nothing of ${short(work.head)}.`
			: `The workers' files have changed since ${it}.`;
	return `${it} was not of all the work.`;
}

/** The faults that reviews found and that no later one has found gone. */
function faults({ checks, work, lead }: RunNow): Unmet[] {
	const sameWork = (later: readonly Check[], f: Check) =>
		later.some((c) => c.of === "all" || c.review === f.review) ||
		(f.of !== "all" && f.of.length > 0
			? f.of.every((p) => later.some((c) => c.of.includes(p)))
			: f.of === "all" && work.kind !== "checkout" && work.pieces.length > 0 && coverAll(later, work));
	return checks.flatMap((f) => {
		if (f.found !== "fault") return [];
		const later = checks.filter((c) => c.seq > f.seq && c.found !== undefined);
		// Whoever found it has looked again: what it found then counts in place of this.
		if (later.some((c) => c.by === f.by && sameWork([c], f))) return [];
		// To another it is gone when there is something new to check, and that is good.
		if (
			sameWork(
				later.filter((c) => c.found === "good" && c.at !== f.at),
				f,
			)
		)
			return [];
		const again = /^\d{1,6}$/.test(f.review) ? f.review : "all";
		const what = f.review === "all" ? "the work" : again === "all" ? `commit ${short(f.review)}` : `#${f.review}`;
		const fix = f.authors.length ? `${names(f.authors)} can fix it` : "It is to be fixed";
		return [
			{
				text: `@${f.by} found a fault in ${what}: see #${f.seq}. ${fix}, and then it needs a new review that finds it good: a post with kind brief and review ${again}, to @${f.by} or another that did not make it.`,
				who: f.authors.length ? f.authors : [lead],
			},
		];
	});
}
