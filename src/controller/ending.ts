// What is still missing before a run may end. It is decided here and nowhere else, whoever asks: the
// agent that wants to finish the run (swarm_finish), a run that stands still, or a run without a
// coordinator, which ends by itself. It goes by facts alone (RunNow), which the run puts together
// (controller.ts, reviews.ts): how its members stand, its tasks, the team's work as it is now, and the
// checks that were made of that. It waits for nothing and asks no one, so it can be worked out at any
// time, in no one's turn.
//
// When a plan has verifiers, the latest state of the work must be signed off before the run ends:
//
//   - by each verifier that is running, on all of the work: that is what the plan has them for
//   - when none is running any more, by agents that made none of the work and were shown it, with a copy
//     or in a space (../ns.ts). Several reviews may be one sign-off, if together they cover all of it.
//     What a verifier signed off before it went still counts
//
// A plan without a verifier ends without a sign-off. In every run, though, a fault that a review found
// holds until a later review finds the same work good.
//
// A coordinator judges whether the tasks are done, and what a sign-off in words says. In a run without
// one nobody does. So each task that was given out needs a result there, and a sign-off has to say that
// the work is good.
import { answersTo, type Unfinished } from "../board/tasks.ts";
import { type BoardEntry, type MemberId, USER } from "../types.ts";

/** Something that is missing, in words for whoever has to do it. */
export interface Unmet {
	text: string;
	/** The members that can do something about it; none when it has to come from outside the run, or with time. */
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
			/** The workers that have not sent their files, as they are now, to a verifier that is running. */
			unsent: { by: MemberId; to: MemberId }[];
			/** Workers have different files at one path: which, and those workers. No check can be of both. */
			split?: { text: string; who: MemberId[] };
	  }
	/** The user's checkout, which the members share: who made what there is not known. */
	| { kind: "checkout" };

/** A check of the team's work, by its post: a verifier's sign-off, or what another member found in work that it did not make. */
export interface Check {
	seq: number;
	by: MemberId;
	/** What it found; undefined for a verifier's sign-off in its own words, which are for its reader to judge. */
	found?: "good" | "fault";
	/** What was checked (../board/review.ts): all, for a sign-off that no one asked for. */
	review: string;
	/** The pieces of the work, as it is now, that this is, as far as they were open to its author. */
	of: "all" | string[];
	/** Some of what was to be checked was not. */
	partial?: true;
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

/** A question to the user, or to an agent outside the run, that has no answer yet. */
export interface Question {
	/** The post that asks it, and who asks. */
	seq: number;
	from: MemberId;
	/** Who may still answer it: the user, and those outside that have it. */
	of: string[];
}

/** A run as it stands. */
export interface RunNow {
	/** Who gives out the run's work and gets its sign-off: the coordinator or, in a run without one, the user. */
	lead: MemberId;
	members: { id: MemberId; role: "worker" | "verifier"; runs: boolean }[];
	/** Members in a turn, or with one on its way. */
	working: MemberId[];
	/** Members whose last turn was cut short and goes on later: why, and when. */
	resuming: { id: MemberId; why: string }[];
	/** Agents that are only joining the run. */
	joining: MemberId[];
	/** Requests of the lead's that a member refused, in the post `seq`, and that have no answer. */
	refused: { seq: number; by: MemberId; asked: number }[];
	/** Questions that agents of the run ended their turns on, and that have no answer yet. */
	questions: Question[];
	/** The tasks that have no result. */
	tasks: Unfinished[];
	work: TeamWork;
	/** From the oldest. */
	checks: Check[];
	/** The running members that made none of the work: any of them can review it, once those in `closed` have opened theirs to it. */
	free: { id: MemberId; closed: MemberId[] }[];
	/** The members can suggest a new agent. */
	suggest: boolean;
}

/** The requests of the lead's that a member refused and that wait for an answer (answersTo, board/tasks.ts). */
export function unanswered(entries: readonly BoardEntry[], lead: MemberId): RunNow["refused"] {
	return entries.flatMap((r) => {
		const asked = r.kind === "reject" ? entries.find((e) => e.seq === r.ref) : undefined;
		return asked?.from === lead && !answersTo(r, lead, entries).length
			? [{ seq: r.seq, by: r.from, asked: asked.seq }]
			: [];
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

/** Who waits for whose answer: "@worker-1 waits for the user's answer to #5". `self` is who reads it, if that is an agent here. */
export function whoWaits({ seq, from, of }: Question, self?: MemberId): string {
	const whose = of.map((id) => (id === USER ? "the user's" : `@${id}'s`)).join(" or ");
	const far = of.some((id) => id !== USER) ? ", from outside this run" : "";
	return `${from === self ? "you wait" : `@${from} waits`} for ${whose} answer to #${seq}${far}`;
}

/** An agent outside the run, which may have no name here: another one outside gave it the work (board/tasks.ts). */
export const outsider = (id: string): string => `${id ? `@${id}, ` : ""}an agent outside this run`;

const ofRole = ({ members }: RunNow, role: "worker" | "verifier") => members.filter((m) => m.role === role);
const runs = ({ members }: RunNow, id: MemberId) => members.some((m) => m.id === id && m.runs);
/** Nobody in the run judges its work. */
const alone = ({ lead }: RunNow) => lead === USER;

/** What is still missing before the run may end; none when it may end now. */
export function stillMissing(run: RunNow): Unmet[] {
	const open = alone(run) ? undone(run) : refusals(run);
	const faulty = faults(run);
	// Nobody is asked to sign off on work that is still to be done, or to change.
	const early = alone(run) && open.length > 0;
	const versions = early ? [] : twoVersions(run, faulty.length > 0);
	return [
		...atWork(run),
		...open,
		...(early ? [] : unmade(run)),
		...versions,
		...(early || faulty.length || versions.length ? [] : unsigned(run)),
		...faulty,
		...run.joining.map((id) => ({
			text: `@${id} is still working (it is joining the run).`,
			who: [],
			busy: true as const,
		})),
	];
}

/** The turns that are not over. */
function atWork({ working, resuming }: RunNow): Unmet[] {
	const texts = resuming.map(({ id, why }) => `@${id} is still working (${why}).`);
	if (working.length)
		texts.unshift(
			`${working.map((id) => `@${id}`).join(", ")} ${working.length === 1 ? "is" : "are"} still working (a turn is in progress).`,
		);
	return texts.map((text) => ({ text, who: [], busy: true as const }));
}

/** A member that refused a request of the coordinator's waits for the answer to it. */
const refusals = ({ refused, lead }: RunNow): Unmet[] =>
	refused.map((r) => ({
		text: `@${r.by} refused #${r.asked} in #${r.seq}, and @${lead} has not answered it: post a corrected brief to @${r.by} with ref ${r.seq}, or say there why that work is dropped.`,
		who: [lead],
	}));

/** What a run without a coordinator waits for first: answers from outside it, and a result for each task that was given out. */
function undone(run: RunNow): Unmet[] {
	const { questions, tasks } = run;
	const gaps: Unmet[] = questions.map((q) => ({ text: `${whoWaits(q)}.`, who: [] }));
	const verifies = (id: string) => ofRole(run, "verifier").some((m) => m.id === id);
	// What a verifier was asked for is its sign-off, which comes last. A review whose agent is gone needs
	// nobody to take it on either: the sign-off that it was for may come from another.
	const open = tasks.filter((t) => t.refusal || !(verifies(t.id) || (t.review && t.state === "failed")));
	for (const { n, id, from, state, outside, refusal, review } of open) {
		if (questions.some((q) => q.from === id)) continue;
		const asker = from === USER ? [] : [from];
		if (refusal)
			gaps.push({
				text: `@${id} refused #${n} in #${refusal}, and ${from === USER ? "the user" : `@${from}`} has not answered it, with a corrected brief to @${id} with ref ${refusal}, or by saying there that it is dropped.`,
				who: asker,
			});
		else if (outside && state !== "failed")
			gaps.push({ text: `#${n} is with ${outsider(id)}, and has no result.`, who: [] });
		else if (outside)
			gaps.push({
				text: `#${n} has no result, and none comes from ${outsider(id)}${from === USER ? "" : `: @${from} does that work, or gives it to another, and posts what came of it with kind result and ref ${n}`}.`,
				who: asker,
			});
		else if (state !== "failed")
			gaps.push({
				text: `#${n} has no result: @${id} ${review ? "makes the review" : "goes on with it"}, or posts what came of it with kind result${review ? "," : " and"} ref ${n}${review ? " and review good or fault" : ""}.`,
				who: [id],
			});
		else {
			// Not to a verifier, whose checkout is not one to work in.
			const others = ofRole(run, "worker").filter((m) => m.runs && m.id !== id);
			const next = others.find((m) => !open.some((x) => x.id === m.id)) ?? others[0];
			gaps.push({
				text: `@${id} is not running any more, and #${n} has no result${next ? `: @${next.id} takes it on, and posts what came of it with kind result and ref ${n}` : ""}.`,
				who: [next?.id ?? id],
			});
		}
	}
	return gaps;
}

/** The work that is not there. */
function unmade(run: RunNow): Unmet[] {
	const { work } = run;
	if (work.kind === "commits" && !work.head)
		return [
			{
				text: `No member has landed a commit on \`${work.branch}\` yet.`,
				who: ofRole(run, "worker").map((m) => m.id),
			},
		];
	return work.kind === "folders" ? work.empty.map((id) => ({ text: `@${id}'s folder is empty.`, who: [id] })) : [];
}

/** Files that nobody can check, where a check is needed: only the workers that have them can change that. */
function twoVersions(run: RunNow, faulty: boolean): Unmet[] {
	const { work, lead } = run;
	if (work.kind !== "folders" || !work.split || !(faulty || ofRole(run, "verifier").length)) return [];
	const { text, who } = work.split;
	const up = who.filter((id) => runs(run, id));
	return [
		{
			text: `${text}, and nobody can sign off while the run would deliver more than one. Whoever does not own the file deletes it from its folder, or puts its author's version there, then sends a new copy.`,
			who: up.length || alone(run) ? up : [lead],
		},
	];
}

/** Whether there is work to sign off. In a checkout that the members share, no one can tell. */
const hasWork = (work: TeamWork) => work.kind === "checkout" || (work.head !== undefined && work.pieces.length > 0);

/** Whether a check found the work as it is now good, and its author ran something on that. */
const holds = (run: RunNow, c: Check): boolean =>
	(c.found === "good" || (!c.found && !alone(run))) &&
	(run.work.kind === "checkout" || (c.at === run.work.head && c.ran && c.named && !c.gap));

/** Whether these checks together are of all of the work. */
const coverAll = (checks: readonly Check[], work: TeamWork): boolean =>
	checks.some((c) => c.of === "all") ||
	(work.kind !== "checkout" && work.pieces.every((p) => checks.some((c) => c.of.includes(p.id))));

/** What the plan has verifiers for: the latest state of the work, signed off. */
function unsigned(run: RunNow): Unmet[] {
	const verifiers = ofRole(run, "verifier");
	if (!verifiers.length || !hasWork(run.work)) return [];
	const running = verifiers.filter((v) => v.runs);
	// One that is there to check all of the work does it, whoever else has.
	if (running.length) return running.flatMap((v) => unsignedBy(run, v.id) ?? []);
	const reviews = run.checks.filter((c) => holds(run, c) && maySign(run, c));
	return coverAll(reviews, run.work) ? [] : [noVerifier(run)];
}

/** Whether an agent's check can be the sign-off when no verifier is running: it checks work that it has no part in. */
function maySign(run: RunNow, c: Check): boolean {
	if (ofRole(run, "verifier").some((v) => v.id === c.by)) return true;
	return run.work.kind !== "checkout" && !run.work.makers.includes(c.by);
}

/** Why a running verifier has not signed off on the work as it is now; undefined when it has. */
function unsignedBy(run: RunNow, verifier: MemberId): Unmet | undefined {
	const { checks, work, lead } = run;
	const own = checks.filter((c) => c.by === verifier);
	if (
		coverAll(
			own.filter((c) => holds(run, c)),
			work,
		)
	)
		return undefined;
	const last = own.at(-1);
	const who = [verifier];
	/** How it signs off. */
	const post = alone(run) ? "a post with kind result and review good" : `a post to @${lead} with kind result`;
	const partly =
		last?.found === "fault"
			? `it found a fault (#${last.seq})`
			: last?.found
				? `its last review (#${last.seq}) was not of all the work`
				: `its last sign-off (#${last?.seq}) does not say whether the work is good. It posts that again with review good, or fault when something is wrong`;
	if (work.kind === "checkout")
		return { text: `@${verifier} has not signed off yet${last ? `: ${partly}` : ` (${post})`}.`, who };
	if (work.kind === "folders") {
		const late = work.unsent.filter((x) => x.to === verifier && runs(run, x.by)).map((x) => x.by);
		if (late.length)
			return {
				text: `@${verifier} cannot check ${late.length > 1 ? "the files" : "all the files"} yet: ${names(late)} ${late.length > 1 ? "have" : "has"} not sent it a copy of ${late.length > 1 ? "theirs" : "its own"} as they are now (a post to @${verifier} with copy true).`,
				who: late,
			};
		if (!last) return { text: `@${verifier} has not signed off (${post}).`, who };
		const sign = `@${verifier}'s sign-off (#${last.seq})`;
		if (last.at !== work.head)
			return {
				text: `Files in the workers' folders changed after ${sign}. It checks them again, and signs off with ${post}: a message does not count.`,
				who,
			};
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
			`a sign-off is ${post}${alone(run) ? "" : ` that names ${sha}`}, made while its checkout is at ${sha} (each wake moves it there).`,
		);
	if (last.at !== work.head)
		return why(
			`its last sign-off (#${last.seq}) was posted with its checkout at ${short(last.at)}, so it covers that commit, not ${sha}. @mention it to check ${sha} (each wake moves its checkout there) and to sign off with ${post}: a message does not count.`,
		);
	if (!last.ran)
		return why(
			`its last sign-off (#${last.seq}) was posted at ${sha}, but none of its commands ran on the files of that commit after its checkout moved to it, so ${sha} was not tested. @mention it to run the tests at ${sha}.`,
		);
	if (!last.named && !alone(run))
		return why(`its last sign-off (#${last.seq}) was made at ${sha} but must name that commit.`);
	return why(`${partly}.`);
}

/** What to do when the plan's verifiers are gone and the work as it is now has no sign-off. */
function noVerifier(run: RunNow): Unmet {
	const { work } = run;
	const ids = ofRole(run, "verifier").map((v) => v.id);
	// Whoever asks for a review of commits opens its own to it with that.
	const asks = alone(run) && work.kind === "commits" ? asker(run) : undefined;
	const closedTo = (m: RunNow["free"][number]) => m.closed.filter((id) => id !== asks);
	// First those that were shown all of the work.
	const ready = run.free.filter((m) => !closedTo(m).length);
	const free = (ready.length ? ready : run.free).map((m) => m.id);
	const needs = ready.length ? [] : [...new Set(run.free.flatMap(closedTo))];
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
		? `Ask ${free.length > 1 ? `one of ${names(free)}` : names(free)}, who made none of the work, for a review: a post with kind brief and review all.${needs.length ? ` It sees only work that was opened to it, so ${names(needs)} ${needs.length > 1 ? "each send" : "sends"} it a copy, in a post with copy true.` : ""}`
		: `${nobody}${run.suggest ? ": suggest a new verifier with suggest_agent" : ""}.`;
	const why = notEnough(run);
	return {
		text: `${names(ids)} ${ids.length > 1 ? "have" : "has"} not signed off${on}, and ${ids.length > 1 ? "are" : "is"} not running any more. ${ask}${why && ` ${why}`}`,
		who: alone(run) ? [asker(run) ?? ids[0]!] : [run.lead],
	};
}

/**
 * Who asks for a review, or suggests an agent for it, in a run without a coordinator: whoever made the
 * latest work, else anyone but the only agent that could be asked. Undefined when nobody can.
 */
function asker(run: RunNow): MemberId | undefined {
	const { work, free } = run;
	if (!free.length && !run.suggest) return undefined;
	const up = run.members.flatMap((m) => (m.runs && !(free.length === 1 && free[0]!.id === m.id) ? m.id : []));
	const latest = work.kind === "checkout" ? undefined : work.pieces.findLast((p) => up.includes(p.by ?? ""));
	return latest?.by ?? up[0];
}

/** Why the last review that found the work good is not the sign-off, if there is one. */
function notEnough(run: RunNow): string {
	const { work, checks } = run;
	const last = checks.findLast((c) => c.found === "good");
	if (!last || work.kind === "checkout") return "";
	const it = `@${last.by}'s review (#${last.seq})`;
	if (!maySign(run, last)) return `${it} is not enough: @${last.by} made some of the work itself.`;
	const not = last.partial && last.of !== "all" ? work.pieces.filter((p) => !last.of.includes(p.id)) : [];
	const closed = [...new Set(not.flatMap((p) => p.by ?? []))];
	if (closed.length)
		return `${it} does not count for the work of ${names(closed)}, which was not opened to @${last.by}.`;
	if (last.at !== work.head)
		return work.kind === "commits"
			? `${it} was made at ${short(last.at)}, so it says nothing of ${short(work.head)}.`
			: `The workers' files have changed since ${it}.`;
	return `${it} was not of all the work.`;
}

/** The faults that reviews found and that no later one has found gone. */
function standing({ checks, work }: RunNow): Check[] {
	const sameWork = (later: readonly Check[], f: Check) =>
		later.some((c) => c.of === "all" || (c.review === f.review && !c.partial)) ||
		(f.of !== "all" && f.of.length > 0
			? f.of.every((p) => later.some((c) => c.of.includes(p)))
			: f.of === "all" && work.kind !== "checkout" && work.pieces.length > 0 && coverAll(later, work));
	return checks.filter((f) => {
		if (f.found !== "fault") return false;
		const later = checks.filter((c) => c.seq > f.seq && c.found !== undefined);
		// Whoever found it has looked again: what it found then counts in place of this.
		if (later.some((c) => c.by === f.by && sameWork([c], f))) return false;
		// To another it is gone when there is something new to check, and that is good.
		const good = later.filter((c) => c.found === "good" && c.at !== f.at);
		return !sameWork(good, f);
	});
}

/** What those faults need: first somebody who fixes it, then a new review. */
function faults(run: RunNow): Unmet[] {
	const { work, lead } = run;
	return standing(run).map((f) => {
		const again = /^\d{1,6}$/.test(f.review) ? f.review : "all";
		const what = f.review === "all" ? "the work" : again === "all" ? `commit ${short(f.review)}` : `#${f.review}`;
		const found = `@${f.by} found a fault in ${what}: see #${f.seq}.`;
		const ask = `a post with kind brief${work.kind === "folders" ? `, review ${again} and copy true` : ` and review ${again}`}, to an agent that did not make it`;
		if (work.kind === "checkout" || f.at === work.head) {
			const made = f.authors.filter((id) => runs(run, id));
			// Whoever made it is gone, or not known. The one that found it is to look at it again.
			const others = ofRole(run, "worker").filter((m) => m.runs && m.id !== f.by);
			const who = made.length ? made : alone(run) ? [others[0]?.id ?? f.by] : [lead];
			const fix = who[0] === lead ? "It is to be fixed" : `${names(who)} can fix it`;
			return { text: `${found} ${fix}, and then it needs a new review that finds it good: ${ask}.`, who };
		}
		if (work.kind === "folders" && work.split)
			return {
				text: `${found} There is new work since, to be checked once there is one version of each file.`,
				who: [],
			};
		const next = [f.by, ...ofRole(run, "verifier").map((v) => v.id)].find((id) => runs(run, id));
		return next
			? {
					text: `${found} There is new work since: @${next} checks whether it is gone, and posts a result with review good, or fault when it is not.`,
					who: [next],
				}
			: {
					text: `${found} There is new work since, which needs a review that finds it good: ${ask}.`,
					who: alone(run) ? [asker(run) ?? f.by] : [lead],
				};
	});
}
