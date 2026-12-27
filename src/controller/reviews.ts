// Checks of the team's work: a verifier's sign-offs, and what other members find in work that they did
// not make, asked for a review or not (../board/review.ts). This module says who may be asked for one and
// whose counts, keeps what each was made on, and puts together for ending.ts what the team has made and
// which checks there are of it.
//
// A check counts for what its author itself ran something on, and for nothing that came after. In git
// that is a commit. Without git it is the workers' files as they were, in a copy that its author has: a
// verifier's folder is for that, and any other member has the folder `review` in its scratch folder.
//
// Nobody signs off their own work. The log of a member's worktree says which commits it made
// (deliveries.ts), and who made a commit that touches a file is an author of that file. In a checkout
// that the members share no one can tell, so only verifiers check the work there.
//
// Nor does a member review work that was not opened to it: by default each sees only its own
// (../ns.ts). Its review counts for the work of those who have sent it a copy, or share a space with it,
// and of whoever asked it for the review. The plan's verifiers check whatever the team has landed, and
// the user may ask anyone for a review of anything.
import { join } from "node:path";
import type { BoardRequest } from "../board/files.ts";
import { parseMentions } from "../board/mentions.ts";
import { NO_REVIEW, reviewIn, subjectOf, subjectWords, verdictOf } from "../board/review.ts";
import type { BoardDraft, LocalBoard } from "../board/store.ts";
import type { ReviewTasks, TaskWork, Work } from "../board/tasks.ts";
import { type BoardEntry, type MemberId, USER } from "../types.ts";
import { history, keepsLog, type MadeCommit, type Team } from "./deliveries.ts";
import { type Check, names, type RunNow, short, type TeamWork, UNTESTED, type Unmet } from "./ending.ts";
import { filesState, folderFiles, folderState } from "./folders.ts";
import { fewPaths, git, headSync, ownVersions, uncommitted } from "./git.ts";

/** A member that works: a worker or a verifier. */
export interface Reviewer {
	id: MemberId;
	verifier: boolean;
	/** Where it works: its worktree, its folder, or the checkout that the members share. */
	cwd: string;
	worktree?: string;
	/** Its private scratch folder. */
	scratch: string;
	runs: boolean;
}

export interface ReviewsHost {
	board: LocalBoard;
	/** Who gives out the run's work and gets its sign-off. */
	lead: MemberId;
	tasks(): ReviewTasks;
	/** The run's workers and verifiers, stopped ones too. */
	members(): Reviewer[];
	/** Whether a member has opened its work to another (sharing.ts). */
	opened(owner: MemberId, reader: MemberId): boolean;
	/** Without git: the copies of its files that a member has sent to another, by their hash, and where each is. */
	filesSent(owner: MemberId, reader: MemberId): { state: string; dir: string }[];
	/** Where the team's work is: on its branch, in the user's checkout, or, without git, in folders. */
	team(): Team | "checkout" | "folders";
}

/** What a member's own process says of its last command (../ran.ts). */
type Ran = Pick<Extract<BoardRequest, { op: "post" }>, "tested" | "ran">;

/** The workers' files, by path: the fingerprint of each version, and whose it is. */
type TeamFiles = Map<string, Map<string, MemberId[]>>;

/** The team's work now, with what says who made which part of it. */
type Now =
	/** `unknown`: the members of whom no log says what they made. */
	| { kind: "commits"; team: Team; head: string; landed: MadeCommit[]; beside: MadeCommit[]; unknown: MemberId[] }
	| { kind: "folders"; head: string; files: TeamFiles }
	| { kind: "checkout" };

/** What a review is of, in the work as it is now, and who made that. */
interface Scope {
	of: Check["of"];
	/** Those whose work it is. */
	owners: MemberId[];
	/** They, and with them whoever made something that is in the same files. */
	authors: MemberId[];
	/** In git, the commits that a checkout needs for this to be checked there; without them, any state of the branch will do. */
	needs?: string[];
}

/** What a check is of, and what it was made on. */
interface Made {
	/** What was checked (../board/review.ts): all, for a sign-off. */
	review: string;
	/** Nobody had asked its author for it, who is no verifier. */
	unasked?: Work;
	/** Those whose work was open to its author when it was posted; undefined when all of it was. */
	sees?: MemberId[];
	at?: string;
	ran: boolean;
	/** Without git: the files, by path, and why its author's copy did not have them as they were. */
	files?: Map<string, string>;
	gap?: Unmet;
}

/** To a verifier whose message reads like a sign-off, and is none. */
const ONLY_SAID =
	"This is a message, so it does not count as a sign-off. If you have checked all of the work and it is good, post that again with kind result and review good.";

const no = (why: string) => new Error(`Post not sent: ${why}`);
const unique = <T>(xs: Iterable<T>): T[] => [...new Set(xs)];
/** Work as a refusal names it, for whoever is to give its number. */
const whose = (w: Work): string => `#${w.n} (${names(w.ids)})`;
const lines = async (root: string, ...args: string[]): Promise<string[]> =>
	(await git(root, ...args).catch(() => "")).split("\n").filter(Boolean);

export class Reviews {
	/** What each check was made on, by its post: read as it was posted, since a later change undoes it. */
	private readonly made = new Map<number, Made>();

	constructor(private readonly host: ReviewsHost) {}

	// ── Who may ask, and who may answer ──────────────────────────────────────

	/**
	 * Refuse, before it is posted, a brief that asks someone for a review who cannot give it, and a result
	 * that says what its author found when that cannot count. The refusal says what to do instead.
	 */
	async check(author: string, draft: BoardDraft, ran: Ran = {}): Promise<void> {
		if (draft.kind === "brief") await this.checkAsked(author, draft);
		else if (draft.kind === "result") await this.checkFound(author, draft, ran);
	}

	private async checkAsked(author: string, draft: BoardDraft): Promise<void> {
		const { board } = this.host;
		// Whoever hands a review on asks another for the same one.
		const task = draft.whole && draft.ref ? board.work?.held(author, draft.ref) : undefined;
		const review = draft.whole ? task?.review : draft.review && reviewIn("brief", draft.review);
		if (!review) return;
		const named = board.addressed(author, draft).named.filter((id) => id !== USER);
		const asked = named.length ? named : parseMentions(draft.text, board.roster).slice(0, 1);
		const now = await this.now();
		const scope = await this.scope(review, now);
		const { authors } = scope;
		const members = this.host.members();
		const can = members.filter((m) => m.runs && m.id !== author && mayCheck(m, now, authors)).map((m) => m.id);
		const fit = asked.filter((id) => can.includes(id));
		const others = can.filter((id) => !asked.includes(id));
		const whom = fit.length
			? `Name only ${names(fit)} in to: the text can name the others.`
			: others.length
				? `Ask ${others.length > 1 ? "one of " : ""}${names(others)}.`
				: "No other member of this run can: suggest a new agent for it.";
		// A model that has checked some work may put that in review, and not what it found.
		const instead = `${whom} This post asks for a review: to say what you found in one, set review to good or fault.`;
		for (const id of asked) {
			const m = members.find((x) => x.id === id);
			if (!m)
				throw no(
					`a review by @${id} would not count, since ${board.roster.includes(id) ? "it does not work where the team's work can be checked" : "it is not in this run, which cannot see what it runs"}. ${instead}`,
				);
			if (mayCheck(m, now, authors)) continue;
			throw no(
				now.kind === "checkout"
					? `the members of this run share one checkout, so who made what is not known, and only a verifier can review it. ${instead}`
					: `@${id} made some of ${subjectWords(review)} itself, and nobody signs off their own work. ${instead}`,
			);
		}
		// Whoever asks for a review of its own work sends it along, unless the reviewer has it already.
		const blind = asked.filter((id) => !this.has(id, author, now, scope));
		if (blind.length && !draft.copy)
			throw no(
				`${names(blind)} cannot see your work, since no one does until you send a copy. Set copy to true in this post, and it goes along with it.`,
			);
	}

	/** Whether a reviewer has what a review is of, as far as it is `owner`'s: it is landed, or the owner has sent it. */
	private has(id: MemberId, owner: MemberId, now: Now, { owners, needs }: Scope): boolean {
		if (!owners.includes(owner) || now.kind === "checkout") return true;
		if (now.kind === "folders") return this.lacking(id, [owner]).late.length === 0;
		return !needs || needs.every((sha) => now.landed.some((c) => c.sha === sha)) || this.host.opened(owner, id);
	}

	/**
	 * Without git: of those whose files a reviewer needs as they are now, the ones that have not sent it
	 * these files (`late`), and the folders where it finds those of the others.
	 */
	private lacking(reader: MemberId, owners: readonly MemberId[]): { late: MemberId[]; from: string[] } {
		const late: MemberId[] = [];
		const from: string[] = [];
		for (const m of this.host.members().filter((x) => owners.includes(x.id))) {
			const state = filesState(m.cwd);
			const sent = this.host.filesSent(m.id, reader).find((c) => c.state === state);
			if (sent) from.push(sent.dir);
			// Nobody can ask it any more, so its folder is open.
			else if (!m.runs) from.push(m.cwd);
			else late.push(m.id);
		}
		return { late, from };
	}

	/** Of those whose work a review is of, the ones that have not opened it to the reviewer. */
	private closedTo(m: Reviewer, owners: readonly MemberId[], asker?: string): MemberId[] {
		if (m.verifier || asker === USER) return [];
		const team = this.host.members().map((x) => x.id);
		return owners.filter((id) => team.includes(id) && id !== m.id && id !== asker && !this.host.opened(id, m.id));
	}

	private async checkFound(author: string, draft: BoardDraft, ran: Ran): Promise<void> {
		const tasks = this.host.tasks();
		const verdict = draft.review === undefined ? undefined : verdictOf(reviewIn("result", draft.review));
		const task = tasks.reviewFor(author, { ...(draft.ref ? { ref: draft.ref } : {}), found: verdict !== undefined });
		if (!verdict) {
			// Words alone do not say whether the work is good.
			if (!task?.open) return;
			throw no(
				`#${task.n} asks you for a review of ${subjectWords(task.review)}. Set review to good, or to fault when something is wrong, and post this again with ref ${task.n}.`,
			);
		}
		const m = this.host.members().find((x) => x.id === author);
		const inWords = "Leave review out, and say what you found in a message to whoever made the work.";
		if (!m) throw no(`you do not work where the team's work can be checked, so this would not count. ${inWords}`);
		if (!m.verifier && this.host.team() === "checkout")
			throw no(
				`the members of this run share one checkout, so who made what is not known, and only a verifier can review it. ${inWords}`,
			);
		const open = tasks.openReviews(author);
		if (!draft.ref && open.length > 1)
			throw no(
				`you have ${open.length} open reviews, ${open.map((r) => `#${r.n}`).join(" and ")}: set ref to the number of the one that this answers.`,
			);
		// Nobody has to ask: whoever was shown work that it did not make may say what it found there.
		const review = task?.review ?? (m.verifier ? "all" : String(this.unasked(author, draft.ref).n));
		// A fault is worth knowing, however it was found.
		if (!verdict.good && m.verifier) return;
		const now = await this.now();
		const scope = await this.scope(review, now);
		const closed = this.closedTo(m, scope.owners, task?.by);
		if (closed.length && scope.owners.every((id) => id === author || closed.includes(id)))
			throw no(
				`${names(closed)} ${closed.length > 1 ? "have" : "has"} not opened ${closed.length > 1 ? "their" : "its"} work to you, and nobody reviews work that is not open to them. Ask ${names(closed)} to send you a copy or to share a space with you, check that, then post this again. If you only came across something, tell ${closed.length > 1 ? "them" : "it"} in a message.`,
			);
		if (!verdict.good) return;
		if ((task || !m.verifier) && scope.authors.includes(author))
			throw no(
				`you made some of ${subjectWords(review)} yourself, and nobody signs off their own work. ${task ? `Refuse #${task.n} (kind reject, ref ${task.n}) and say so, or hand it on to an agent that made none of it (kind brief, ref ${task.n}, whole true).` : inWords}`,
			);
		const why =
			now.kind === "commits"
				? await this.notAt(m, now, scope, review, verdict.at, ran.tested)
				: now.kind === "folders" && this.notOn(m, now.files, scope, review, ran.ran);
		if (why) throw no(why);
	}

	/**
	 * The work that a member says it has checked, when nobody asked it to: a task of others, by its Ref.
	 * Which one is never guessed. A result that says that all is good may be its author's report of its
	 * own work, and would count as a review of a teammate's.
	 */
	private unasked(author: MemberId, ref?: number): Work {
		const tasks = this.host.tasks();
		const [work, more] = ref ? tasks.works(author, ref) : [];
		const its = work?.ids.includes(author);
		const one = work && !more && !its ? work : undefined;
		const [open] = tasks.openReviews(author);
		if (one && open && ref !== one.n)
			throw no(
				`you have an open review, #${open.n}, of ${subjectWords(open.review)}. Set ref to ${open.n} to answer it, or to ${one.n} if you checked the work of ${names(one.ids)}.`,
			);
		if (one) return one;
		const others = tasks.works(author);
		const some = `${others.slice(0, 8).map(whose).join(", ")}${others.length > 8 ? ` and ${others.length - 8} more` : ""}`;
		if (!others.length)
			throw no(
				"nobody signs off their own work, and there is no task here that you have no part in. Leave review out, and say in the text what you did or found, and how you tested it.",
			);
		throw no(
			`${its ? `#${work!.n} is your own work, and nobody signs off their own work.` : "this does not say which work you checked."} Set ref to the number of the task whose work it was: ${some}. In a report on your own work, leave review out: others check that.`,
		);
	}

	/** In git: why nothing that a reviewer ran ran at a commit that has what it reviewed, and what to do. */
	private async notAt(
		m: Reviewer,
		{ team, landed }: Extract<Now, { kind: "commits" }>,
		{ needs }: Scope,
		review: string,
		at: string | undefined,
		tested: string | undefined,
	): Promise<string | undefined> {
		const what = subjectWords(review);
		if (!landed.length && !needs)
			return `no one has landed a commit on \`${team.branch}\` yet, so there is nothing to check. Call swarm_wait: a handoff wakes you.`;
		if (needs && !needs.length)
			return `nothing of ${what} is on \`${team.branch}\` yet. Whoever makes it lands it first, or asks for a review of a commit.`;
		const target = "commit" in subjectOf(review)! ? review : team.branch;
		const steps = `Run git checkout --detach ${target}, run the checks there, and post this again right after them${m.verifier ? "" : ", before you go back to your own branch"}.`;
		if (!at || at !== tested || (m.verifier && headSync(m.cwd) !== tested))
			return (
				this.mended(m, team) ??
				`a review is of the commit that your last command ran at, ${m.verifier ? "with your checkout still there" : "with its files as that commit has them"}, and none ran so. ${steps}`
			);
		const has = new Set(await lines(team.root, "rev-list", `${team.base}..${at}`));
		if (needs ? needs.every((sha) => has.has(sha)) : landed.some((c) => c.sha === at)) return undefined;
		return `your last command ran at ${short(at)}, which ${needs ? `does not have ${what}` : `is no commit of \`${team.branch}\``}. ${steps}`;
	}

	/** Without git: why nothing that a reviewer ran ran on the files that it reviewed, and what to do. */
	private notOn(m: Reviewer, all: TeamFiles, { of }: Scope, review: string, had: Ran["ran"]): string | undefined {
		const what = subjectWords(review);
		const files = filesOf(all, of);
		if (!files.size) return `there is no file of ${what} yet. Wait until whoever makes it has saved some.`;
		const conflict = conflictIn(files);
		if (conflict)
			return `${conflict.text}, so there is no telling which one you checked, and only they can change that. Tell them in a post now: whoever does not own the file deletes it from its folder, or puts its author's version there, and sends you a new copy. Check that, then post this again.`;
		const here = m.verifier ? "your folder" : "$TMPDIR/review";
		const gap = [had?.before, had?.after].map((x) => differs(files, new Map(Object.entries(x ?? {})), here));
		if (!gap[0] && !gap[1]) return undefined;
		const { late, from } = this.lacking(m.id, unique([...files.values()].flatMap((v) => [...v.values()].flat())));
		const ran = `a review is of the files that your last command ran on, from before it started until it ended, and ${gap[0] ?? gap[1]}.`;
		if (late.length)
			return `${ran} ${names(late)} ${late.length > 1 ? "have" : "has"} not sent you a copy of ${late.length > 1 ? "their" : "its"} files as they are now: ask for one, then check that.`;
		const copy = `cp -r ${from.map((dir) => `${dir}/.`).join(" ")} ${m.verifier ? "." : "$TMPDIR/review/"}`;
		return `${ran} Copy them there unchanged (${m.verifier ? "" : "mkdir -p $TMPDIR/review && "}${copy}), run the checks there in your next command, then post this again.`;
	}

	// ── What each check was made on ──────────────────────────────────────────

	/** Keep what a check is of and was made on, as it is posted: a verifier's result to the lead, or what anyone found. */
	onPost(e: BoardEntry): void {
		const m = this.host.members().find((x) => x.id === e.from);
		if (!m || e.kind !== "result" || !(e.review || (m.verifier && e.to.includes(this.host.lead)))) return;
		const { review = "all", by, unasked } = this.host.tasks().checked(e) ?? {};
		const made: Made = { review, ran: true, ...(unasked ? { unasked } : {}) };
		const all = this.host.members().map((x) => x.id);
		const closed = this.closedTo(m, all, by);
		if (closed.length) made.sees = all.filter((id) => !closed.includes(id));
		if (this.host.team() === "folders") {
			const files = filesOf(this.teamFiles(), this.doersOf(review));
			const gap = this.gap(m, files);
			made.at = this.foldersState();
			made.files = new Map([...files].map(([path, versions]) => [path, [...versions.keys()][0]!]));
			if (gap) made.gap = gap;
		} else made.at = verdictOf(e.review)?.at ?? headSync(m.cwd);
		this.made.set(e.seq, made);
	}

	/**
	 * A check came from its author's own session, which says what its last command ran on. Gives what the
	 * author is to know: which work it counts for, when nobody had asked for it, and why it does not
	 * count, or not for the latest work. Of any other post, what keeps such a check from being made.
	 */
	async ranOn(e: BoardEntry, ran: Ran): Promise<string | undefined> {
		const made = this.made.get(e.seq);
		if (!made) return (await this.onlySaid(e, ran).catch(() => false)) ? ONLY_SAID : this.twoVersions(e);
		const of = made.unasked && `This counts as a review of the work in ${whose(made.unasked)}.`;
		const closed = await this.unseen(made).catch(() => []);
		const not =
			closed.length &&
			`It does not count for the work of ${names(closed)}, which was not opened to you: ask for a copy to review that too.`;
		return [of, not, await this.shortOf(e, made, ran)].filter(Boolean).join(" ") || undefined;
	}

	/**
	 * Whether a message may be meant as its author's sign-off: a verifier's to the lead, right after it
	 * tested the latest work, which it has not signed off. Only a result counts (onPost), and a verifier
	 * that does not know waits for a run that cannot end. In git a sign-off names the commit, so one that
	 * does not is some other message.
	 */
	private async onlySaid(e: BoardEntry, { tested, ran }: Ran): Promise<boolean> {
		const m = this.host.members().find((x) => x.id === e.from && x.verifier);
		if (!m || e.kind !== "message" || !e.to.includes(this.host.lead)) return false;
		const team = this.host.team();
		const state = await this.state();
		const { entries } = this.host.board;
		if (!state || entries.some((x) => x.from === m.id && this.made.get(x.seq)?.at === state)) return false;
		if (typeof team === "object") return state !== team.base && tested === state && e.text.includes(short(state));
		const files = [...this.teamFiles()].map(([path, versions]) => [path, [...versions.keys()][0]!] as const);
		return files.length > 0 && files.every(([path, print]) => ran?.before[path] === print && ran.after[path] === print);
	}

	/** Without git: that a worker sends a copy with a file that another worker has too, and not the same. */
	private twoVersions(e: BoardEntry): string | undefined {
		if (!e.copy || this.host.team() !== "folders") return undefined;
		const conflict = conflictIn(
			new Map([...this.teamFiles()].filter(([, v]) => [...v.values()].flat().includes(e.from))),
		);
		if (!conflict) return undefined;
		return `${conflict.text}, and nobody can sign off while the run would deliver more than one. Where the file is not yours, delete it from your folder, or put its author's version there, then send a new copy.`;
	}

	/** Whose work a check was to be of, and was not open to its author. */
	private async unseen({ review, sees }: Made): Promise<MemberId[]> {
		if (!sees) return [];
		return (await this.scope(review, await this.now())).owners.filter((id) => !sees.includes(id));
	}

	/** Why a check does not count, or not for the latest work. */
	private async shortOf(e: BoardEntry, made: Made, { tested, ran }: Ran): Promise<string | undefined> {
		const team = this.host.team();
		const found = verdictOf(e.review);
		// What it says in words is for the lead to judge (ending.ts).
		const inWords =
			found || this.host.lead !== USER
				? undefined
				: "This does not count as a sign-off, since it does not say whether the work is good. If you have checked it all, post this again with review good, or with review fault when something is wrong.";
		if (team === "checkout") return inWords;
		if (team === "folders") {
			// What a review found was checked before it was posted.
			if (found) return undefined;
			made.ran = [...made.files!].every(([path, print]) => ran?.before[path] === print && ran.after[path] === print);
			if (made.gap) return `This sign-off does not count: ${made.gap.text}`;
			if (!made.ran)
				return `This sign-off does not count: ${UNTESTED.replace("its folder", "your folder").replace("its last command", "your last command")} Run the checks there again now, then post your sign-off again.`;
			return inWords ?? this.stillFault(e);
		}
		const { at } = made;
		if (!found) made.ran = at !== undefined && tested === at;
		const head = await this.head(team);
		if (!head || (found && !found.good)) return undefined;
		const sha = short(head);
		if (!found && head === team.base)
			return `No one has landed a commit on \`${team.branch}\` yet, so there is nothing to sign off, and this does not count. Call swarm_wait: a handoff wakes you.`;
		if (found && at !== head)
			return `This is a review of ${short(at)}. The latest commit of \`${team.branch}\` is ${sha}, which is still to be checked before the run can end.`;
		if (at === head)
			return made.ran
				? (inWords ?? this.stillFault(e) ?? (await this.extra(e.from, team, sha)))
				: this.untested(e.from, team, sha);
		return `Your checkout is at ${short(at)}, not at ${sha}, the latest commit of \`${team.branch}\`, so this sign-off does not count for ${sha}. Run git checkout --detach ${team.branch}, run the committed tests and the program there, and post your sign-off again naming ${sha}.`;
	}

	/** Why nothing that a verifier ran tested commit `sha`, which its checkout is at. */
	private untested(id: MemberId, team: Team, sha: string): string {
		const m = this.host.members().find((x) => x.id === id);
		const mended = m && this.mended(m, team);
		return mended
			? `This sign-off does not count: ${mended}`
			: `Your checkout moved to ${sha} after your last command ran, so nothing you ran tested ${sha} and this sign-off does not count. Run the committed tests and the program there now, then post your sign-off again naming ${sha}.`;
	}

	/** For a verifier whose checkout has a version of its own of a file that the team made: what that means. */
	private mended(m: Reviewer, team: Team): string | undefined {
		const files = m.verifier ? [...ownVersions(m.cwd, team.base).keys()] : [];
		if (!files.length) return undefined;
		const [version, it] = files.length === 1 ? ["version", "it"] : ["versions", "them"];
		return `your checkout has its own ${version} of ${fewPaths(files)}, so what you ran is not what the user gets: that is only what is on \`${team.branch}\`. If the work needs your change, do not sign off: post a result with review fault to whoever made ${it}, and say what has to change. If it does not, run git checkout --force --detach ${team.branch} and the checks in one command, then post this again right after it.`;
	}

	/**
	 * For a verifier that signs off on commit `sha`: what its checkout has that this commit does not. It may
	 * have checked a file that nobody committed, so the user would not get it. Its own tests are there too,
	 * so the sign-off still counts.
	 */
	private async extra(id: MemberId, team: Team, sha: string): Promise<string | undefined> {
		const m = this.host.members().find((x) => x.id === id && x.verifier);
		const files = m ? await uncommitted(m.cwd).catch(() => []) : [];
		if (!files.length) return undefined;
		return `Your checkout also has changes that are not in ${sha}: ${fewPaths(files.map((f) => f.path))}. The user gets only what is on \`${team.branch}\`. If the goal needs any of these, it is not delivered yet: do not commit it yourself, but @mention the member who owns it.`;
	}

	/** A verifier's sign-off in words does not take back a fault that it found: a review that finds the work good does. */
	private stillFault(e: BoardEntry): string | undefined {
		if (verdictOf(e.review)) return undefined;
		const last = this.host.board.entries.findLast((x) => x.from === e.from && this.made.has(x.seq) && x.review);
		return last && !verdictOf(last.review)?.good
			? `The fault that you found in #${last.seq} still keeps the run from ending. If it is gone, post this again with review good.`
			: undefined;
	}

	/** Without git, the files that a check was made on, by path, with their fingerprints. */
	checked(seq: number): Record<string, string> | undefined {
		const files = this.made.get(seq)?.files;
		return files && Object.fromEntries(files);
	}

	// ── What the team has made, and who made it ──────────────────────────────

	private workers(): Reviewer[] {
		return this.host.members().filter((m) => !m.verifier);
	}

	private teamFiles(): TeamFiles {
		const team: TeamFiles = new Map();
		for (const w of this.workers())
			for (const [path, print] of folderFiles(w.cwd)) {
				const versions = team.get(path) ?? new Map<string, MemberId[]>();
				versions.set(print, [...(versions.get(print) ?? []), w.id]);
				team.set(path, versions);
			}
		return team;
	}

	/** The content of the workers' folders, as one hash. */
	private foldersState(): string {
		return folderState(this.workers().map((m) => m.cwd));
	}

	/**
	 * Why a reviewer's copy does not hold the workers' files as they are now, or undefined when it does.
	 * Each must be there at the same path with the same content; the reviewer's own extra files do not
	 * matter. Two workers with different files at one path cannot both be covered: the run would deliver
	 * both, so the lead must settle which counts.
	 */
	private gap({ id, verifier, cwd, scratch }: Reviewer, files: TeamFiles): Unmet | undefined {
		const conflict = conflictIn(files);
		if (conflict)
			return {
				text: `${conflict.text}, so the run would deliver more than one. The worker who does not own the file deletes its copy, then @${id} copies the files again and checks them.`,
				who: [this.host.lead === USER ? id : this.host.lead],
			};
		const what = differs(files, folderFiles(verifier ? cwd : join(scratch, "review")), "its folder");
		if (!what) return undefined;
		const { late } = this.lacking(id, unique([...files.values()].flatMap((v) => [...v.values()].flat())));
		const said = `@${id} did not check the workers' files as they are: ${what}.`;
		if (late.length)
			return {
				text: `${said} ${names(late)} ${late.length > 1 ? "have" : "has"} not sent @${id} a copy of ${late.length > 1 ? "their" : "its"} files as they are now, with a post to @${id} that has copy true. Then @${id} checks them, and signs off again.`,
				who: late,
			};
		return {
			text: `${said} It copies the files that each worker sent it into its own folder, unchanged (cp -r <the copy>/. .), runs the checks there, then signs off again.`,
			who: [id],
		};
	}

	/** The team branch's latest commit, or undefined without one. */
	private head(team: Team): Promise<string | undefined> {
		return git(team.root, "rev-parse", "--verify", "-q", `${team.branch}^{commit}`).catch(() => undefined);
	}

	/** The state of the team's work in one word: the team branch's latest commit, or a hash of the workers' files. */
	async state(): Promise<string | undefined> {
		const team = this.host.team();
		return team === "folders" ? this.foldersState() : team === "checkout" ? undefined : this.head(team);
	}

	private async now(): Promise<Now> {
		const team = this.host.team();
		if (team === "checkout") return { kind: "checkout" };
		if (team === "folders") return { kind: "folders", head: this.foldersState(), files: this.teamFiles() };
		const head = (await this.head(team)) ?? team.base;
		const members = this.host.members();
		const [made, logs] = await Promise.all([
			history(team, head, members),
			Promise.all(members.map((m) => m.worktree !== undefined && keepsLog(m.worktree))),
		]);
		return { kind: "commits", team, head, ...made, unknown: members.filter((_, i) => !logs[i]).map((m) => m.id) };
	}

	private taskOf(seq: number): TaskWork {
		const task = this.host.tasks().workOn(seq);
		if (!task)
			throw no(
				`#${seq} belongs to no task. Set review to the number of the brief that asked for the work. ${NO_REVIEW}`,
			);
		if (task.review) throw no(`#${task.n} is a review itself. Set review to the task that it checks, or to all.`);
		return task;
	}

	/** Those who do what a review is of; "all" for a review of all the work. */
	private doersOf(review: string): Check["of"] {
		const s = subjectOf(review);
		if (!s || !("task" in s)) return "all";
		return unique((this.host.tasks().workOn(s.task)?.shares ?? []).map((x) => x.id));
	}

	/** What a review is of, now. Throws what is wrong with one that is of nothing here. */
	private async scope(review: string, now: Now): Promise<Scope> {
		const s = subjectOf(review)!;
		const task = "task" in s ? this.taskOf(s.task) : undefined;
		if (now.kind !== "commits") {
			if ("commit" in s)
				throw no("this run has no team branch, so a review here is of a task, or of all the work, not of a commit.");
			const doers = this.doersOf(review);
			if (now.kind === "checkout") return { of: doers, owners: [], authors: [] };
			const its = [...filesOf(now.files, doers).values()].flatMap((versions) => [...versions.values()].flat());
			const owners = doers === "all" ? unique(its) : doers;
			return { of: doers, owners, authors: unique([...owners, ...its]) };
		}
		const { team, landed, beside, unknown } = now;
		/** Who made these commits, or others that touch the same files, and those of whom that is not known. */
		const authorsOf = (mine: readonly MadeCommit[]): MemberId[] => {
			const files = new Set(mine.flatMap((c) => c.files));
			const same = [...landed, ...beside].filter((c) => mine.includes(c) || c.files.some((f) => files.has(f)));
			return mine.length ? unique([...same.flatMap((c) => c.by ?? []), ...unknown]) : [];
		};
		if ("commit" in s) {
			const [sha] = await lines(team.root, "rev-parse", "--verify", "-q", `${s.commit}^{commit}`);
			if (!sha) throw no(`there is no commit ${s.commit} here. Give one as git log --oneline shows it.`);
			const of = await lines(team.root, "rev-list", `${team.base}..${sha}`);
			if (!of.length) throw no(`commit ${short(sha)} was there before this run, so it is not the team's work.`);
			const its = [...landed, ...beside].filter((c) => c.sha === sha);
			return { of, needs: [sha], owners: madeBy(its), authors: authorsOf(its) };
		}
		if (!task) return { of: "all", owners: madeBy(landed), authors: authorsOf(landed) };
		const mine = landed.filter((c) => task.shares.some((x) => x.id === c.by && c.at > x.from && c.at <= x.until));
		const of = mine.map((c) => c.sha);
		const owners = unique(task.shares.map((x) => x.id));
		return { of, needs: of, owners, authors: unique([...owners, ...authorsOf(mine)]) };
	}

	// ── For the decision of whether the run may end ──────────────────────────

	/** The team's work, the checks of it, and who could make another (ending.ts). */
	async facts(): Promise<Pick<RunNow, "work" | "checks" | "free">> {
		const now = await this.now();
		const { authors: makers, owners } = await this.scope("all", now);
		const work = this.work(now, makers);
		const pieces = work.kind === "checkout" ? [] : work.pieces;
		const checks: Check[] = [];
		for (const e of this.host.board.entries) {
			const made = this.made.get(e.seq);
			if (!made) continue;
			const { review, at, ran, gap, sees } = made;
			const found = verdictOf(e.review);
			// What it was of may be gone, such as a commit that no branch has any more.
			const { of, authors } = await this.scope(review, now).catch((): Scope => ({ of: [], owners: [], authors: [] }));
			// A commit has all that it was made on, which may be work of the one that checked it, or not open to it.
			const own = now.kind === "commits" ? now.landed.filter((c) => c.by === e.from).map((c) => c.sha) : [];
			const closed = sees ? pieces.filter((p) => p.by && !sees.includes(p.by)).map((p) => p.id) : [];
			const partial = closed.some((id) => of === "all" || of.includes(id));
			const all = of === "all" && partial ? pieces.map((p) => p.id) : of;
			checks.push({
				seq: e.seq,
				by: e.from,
				...(found ? { found: found.good ? "good" : "fault" } : {}),
				review,
				of: all === "all" ? all : all.filter((id) => !own.includes(id) && !closed.includes(id)),
				...(partial ? { partial: true } : {}),
				...(at ? { at } : {}),
				ran,
				named: found !== undefined || now.kind !== "commits" || at !== now.head || (await this.namesHead(e, now)),
				...(gap ? { gap } : {}),
				authors,
			});
		}
		const free = this.host.members().filter((m) => m.runs && mayCheck(m, now, makers));
		const closed = (m: Reviewer) =>
			now.kind === "folders" ? this.lacking(m.id, owners).late : this.closedTo(m, owners);
		return { work, checks, free: free.map((m) => ({ id: m.id, closed: closed(m) })) };
	}

	private work(now: Now, makers: MemberId[]): TeamWork {
		if (now.kind === "checkout") return { kind: "checkout" };
		if (now.kind === "commits") {
			const { team, head, landed } = now;
			const pieces = landed.map((c) => ({ id: c.sha, ...(c.by ? { by: c.by } : {}) }));
			return { kind: "commits", branch: team.branch, ...(head === team.base ? {} : { head }), pieces, makers };
		}
		const owners = new Set([...now.files.values()].flatMap((versions) => [...versions.values()].flat()));
		const [has, empty] = [true, false].map((x) => this.workers().filter((m) => owners.has(m.id) === x));
		const split = conflictIn(now.files);
		return {
			kind: "folders",
			head: now.head,
			pieces: has!.map((m) => ({ id: m.id, by: m.id })),
			makers,
			// Whoever was only asked to check work, or has handed its own on, has none to save.
			empty: empty!.filter((m) => this.host.tasks().owes(m.id)).map((m) => m.id),
			unsent: this.host
				.members()
				.filter((m) => m.verifier && m.runs)
				.flatMap((m) => this.lacking(m.id, [...owners]).late.map((by) => ({ by, to: m.id }))),
			...(split ? { split } : {}),
		};
	}

	/** Whether a post names the team branch's latest commit, by its SHA or 7 or more hex digits of it. */
	private async namesHead(e: BoardEntry, { team, head }: { team: Team; head: string }): Promise<boolean> {
		for (const sha of new Set(e.text.match(/\b[0-9a-f]{7,40}\b/gi) ?? []))
			if ((await lines(team.root, "rev-parse", "--verify", "-q", `${sha}^{commit}`))[0] === head) return true;
		return false;
	}
}

/** Whether a member can check work that `authors` made. */
const mayCheck = (m: Reviewer, now: Now, authors: readonly MemberId[]): boolean =>
	now.kind === "checkout" ? m.verifier : !authors.includes(m.id);

/** Who made these commits, as far as it is known. */
const madeBy = (commits: readonly MadeCommit[]): MemberId[] => unique(commits.flatMap((c) => c.by ?? []));

/** The workers' files that are of a review: those of its doers, or all. */
const filesOf = (files: TeamFiles, of: Check["of"]): TeamFiles =>
	of === "all"
		? files
		: new Map([...files].filter(([, versions]) => [...versions.values()].flat().some((id) => of.includes(id))));

/** At which paths the workers have different files, in words, and those workers; undefined when they have none. */
function conflictIn(files: TeamFiles): { text: string; who: MemberId[] } | undefined {
	const conflicts = [...files]
		.filter(([, versions]) => versions.size > 1)
		.slice(0, 3)
		.map(([path, versions]) => ({ path, who: [...versions.values()].flat() }));
	if (!conflicts.length) return undefined;
	return {
		text: conflicts.map(({ path, who }) => `${names(who)} have different versions of ${path}`).join("; "),
		who: unique(conflicts.flatMap((c) => c.who)),
	};
}

/** How a copy in `place` differs from the workers' files, in words; undefined when it has them all as they are. */
function differs(files: TeamFiles, copy: ReadonlyMap<string, string>, place: string): string | undefined {
	const missing: string[] = [];
	const other: string[] = [];
	for (const [path, versions] of files) {
		const [print, owners] = [...versions][0]!;
		const at = `${path} (@${owners[0]}'s)`;
		if (!copy.has(path)) missing.push(at);
		else if (copy.get(path) !== print) other.push(at);
	}
	const say = (xs: string[], how: string) => {
		const some = xs.length > 4 ? `${xs.slice(0, 4).join(", ")} and ${xs.length - 4} more` : xs.join(", ");
		return xs.length ? [`${some} ${xs.length === 1 ? "is" : "are"} ${how} ${place}`] : [];
	};
	const said = [...say(other, "not the same in"), ...say(missing, "not in")];
	return said.length ? said.join(", and ") : undefined;
}
