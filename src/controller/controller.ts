// The swarm controller: spawns one persistent `pi --mode rpc` child per worker and verifier,
// owns the board, wakes members on @mentions, and keeps turns within the policy's limits.
// The coordinator is the user's own Pi session; its mentions are handed to the extension.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { AgentCard } from "../a2a.ts";
import { skillText } from "../asking.ts";
import {
	authFor,
	type BoardHandler,
	type BoardReply,
	type BoardRequest,
	swarmFiles,
	USER_SOCKET,
} from "../board/files.ts";
import { Outside } from "../board/outside.ts";
import { type BoardDraft, LocalBoard, PAGE } from "../board/store.ts";
import { answersTo, type Standing, type TaskSource } from "../board/tasks.ts";
import { cardText, memberCard, writesSpecs } from "../card.ts";
import { asNow, type Contact, keepIntroduced, loadContacts, meetTeam, registryCards, whoisText } from "../contacts.ts";
import { hasHome, makeHome, unmakeHome } from "../home.ts";
import { authMessage, checkAuthAnswer, makeKey, publicKeyOf, signerOf } from "../identity.ts";
import { cardContent, introducedTo, signCard, thisComputer, withCard } from "../introduction.ts";
import { aboutKey, latestKey } from "../keys/changes.ts";
import { mailboxes } from "../mail/maildir.ts";
import { formatEntry } from "../member.ts";
import { type Mount, mountRun } from "../mount.ts";
import { Client } from "../ninep/client.ts";
import { mirror } from "../ninep/mirror.ts";
import { type AuthConversation, NONE, Server } from "../ninep/server.ts";
import { shellPath } from "../paths.ts";
import { leadOf, planMember, relativeBrief } from "../plan.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../policy.ts";
import { loadPrompts, memberSystemPrompt, type SwarmPrompts, section, type Vars, withoutGit } from "../prompts.ts";
import { agentDir, Registry } from "../registry.ts";
import type { SwarmSource } from "../source.ts";
import type { AgentAsk, Decision, Suggestion } from "../suggestion.ts";
import {
	addUsage,
	type BoardEntry,
	fullModelId,
	type MemberId,
	type MemberState,
	type MemberView,
	type PlanMember,
	type StallReport,
	type SwarmPlan,
	type SwarmSnapshot,
	totals,
	USER,
	type Usage,
	ZERO_USAGE,
} from "../types.ts";
import { VERSION } from "../version.ts";
import { deliveries } from "./deliveries.ts";
import { type Collected, collectFolder, folderFiles, folderState, hasFiles } from "./folders.ts";
import {
	addScratchWorktree,
	addWorktree,
	type CheckoutState,
	checkoutChanges,
	checkoutState,
	cleanupWorktrees,
	fewPaths,
	findGit,
	git,
	gitWrapper,
	headSync,
	repoRoot,
	setAside,
	snapshotCommit,
	uncommitted,
	type Worktree,
} from "./git.ts";
import { type Acceptance, type ComputerAsk, Introductions } from "./introductions.ts";
import { checkMonitor, DEFAULT_RULES, ModelWait, type MonitorRules } from "./monitor.ts";
import { clockTime, ENDED, endedText, lastingError, shortError, waitText } from "./resume.ts";
import { mayTakePart, RevokedInRun } from "./revoked.ts";
import { RpcChild, type RpcEvent } from "./rpc.ts";
import { failureWords, SilenceWatch } from "./silence.ts";
import { Suggestions } from "./suggestions.ts";

export interface ControllerOptions {
	cwd: string;
	plan: SwarmPlan;
	policy: SwarmPolicy;
	/**
	 * The coordinator's usage since the run started, from its session (compaction included), in place of
	 * the sum of the responses passed to recordCoordinatorUsage.
	 */
	coordinatorUsage?: () => Usage;
	/** How to run Pi: the executable and leading arguments (e.g. node and Pi's cli.js), or one per member. */
	pi: PiCommand | ((member: PlanMember) => PiCommand);
	/** Path to src/member.ts, loaded into every child. */
	memberExtension: string;
	env?: NodeJS.ProcessEnv;
	/**
	 * The host's registry (registry.ts), where the run's agents are listed while it runs and where
	 * persistent cards are found; by default the one in Pi's agent folder. false: none.
	 */
	registry?: Registry | false;
	/** Wall time, for board timestamps and display. */
	clock?: () => number;
	/**
	 * Elapsed time for the time limit, the warning, the final round and the finish window
	 * (default performance.now): monotonic, so a wall-clock step never moves the deadline.
	 */
	monotonic?: () => number;
	rules?: MonitorRules;
	monitorIntervalMs?: number;
	/** How often the run looks at which keys the user has revoked (revoked.ts), in ms. Default: every second. */
	revokedLookMs?: number;
	/**
	 * How long swarm_finish waits for members' turns in progress to end before it aborts them
	 * (default 10s): a member that is committing gets to finish the commit.
	 */
	finishGraceMs?: number;
	/** Posts that mention the coordinator, to deliver into the user's session. */
	/**
	 * Posts that mention the coordinator, to deliver into the user's session. They are handed over
	 * only between the session's turns, when the controller has admitted a new coordinator turn
	 * (`triggerTurn`, its slot reserved until setCoordinatorBusy(false)); posts that arrive
	 * mid-turn wait for it to end. `resumed` is set when the turn resumes one the model's API cut
	 * short: a note that says so, to go before the posts, which are those the failed turn had,
	 * again, and any that came since (there may be none).
	 */
	onCoordinatorMention?: (entries: BoardEntry[], opts: { triggerTurn: boolean; resumed?: string }) => void;
	/** A new stall alert was posted. */
	onAlert?: (report: StallReport, entry: BoardEntry) => void;
	/**
	 * A member, or an agent outside the run, posted to the user (@user). The coordinator's posts are in
	 * the user's session as they are.
	 */
	onUserPost?: (entry: BoardEntry) => void;
	/** The board or members changed. */
	onNotice?: (text: string) => void;
	/**
	 * Asks the user about a new agent for the run (suggestions.ts), and returns what they say, or
	 * undefined when they put it off. `signal` takes the question back. Without this there is no one to
	 * ask, and the answer is no.
	 */
	onSuggestion?: (ask: AgentAsk, signal: AbortSignal) => Promise<Decision | undefined>;
	/**
	 * Asks the user whether they accept the computer of an agent that one outside the run introduces
	 * (introductions.ts), as onSuggestion asks about a new agent.
	 */
	onIntroduction?: (ask: ComputerAsk, signal: AbortSignal) => Promise<Acceptance | undefined>;
	/** The run ended by itself: its time was up or, without a coordinator, its work was done. */
	onEnd?: (results: RunResults) => void;
	/** Every RPC event from a member's Pi, for measuring a run (counting tool calls, say). */
	onMemberEvent?: (member: MemberId, e: RpcEvent) => void;
	/** The SWARM.md prompt layer. Default: the bundled one with the project's SWARM.md over it. */
	prompts?: SwarmPrompts;
}

export interface PiCommand {
	command: string;
	args: string[];
}

/** A resume of a turn that the model's API, or the end of the member's process, cut short, waiting for its time. */
interface Resume {
	/** The failed turn's error, in short. */
	error: string;
	/** Which resume this is, from 1, of how many there can be. */
	attempt: number;
	of: number;
	/** How long it waits, and the wall time it is due. */
	waitMs: number;
	at: number;
	/** Cleared once it is due: then its turn is queued, and that turn is the resume. */
	timer?: NodeJS.Timeout;
}

/**
 * Good replies a member's turn must have had for its failure to start the waits over: the API worked
 * in between. A turn that fails at the same step each time gets fewer, so its resumes still run out.
 */
const REPLIES_FOR_FRESH_WAITS = 5;

/** Turns in a row cut short by the model's API, or by the end of the process, for a member or the coordinator. */
interface Failures {
	count: number;
	/** The last one's error, in short. */
	error: string;
	/** Whether it cut a turn short. If not, the process ended between turns, and only needs to start again. */
	cut: boolean;
	/** Why there are no more resumes until a turn ends well: waiting cannot fix the error, or they ran out. */
	halted?: string;
	resume?: Resume;
}

/** When a queued turn starts, for a member's row: maxActiveTurns are at work. */
const FREE_TURN = "when another turn ends";

/** A pending resume, for a member's row: when it comes, its turn queued once it is due, and which one it is. */
const resumeActivity = (r: Resume) =>
	`${failureWords(r.error).row} · resumes ${r.timer ? `at ${clockTime(r.at)}` : FREE_TURN}${r.attempt > r.of ? "" : ` (${r.attempt} of ${r.of})`}`;

/** A member in a system post: without the @, so that the post wakes no one. */
const who = (id: MemberId) => (id === "coordinator" ? "The coordinator" : id);
/** What a member that was stopped shows, by why it was, whatever its process still did until it ended. */
const STOPPED = { stopped: "stopped by you", revoked: "stopped: its key is revoked" } as const;

interface Member {
	plan: PlanMember;
	child?: RpcChild;
	state: MemberState;
	activity: string;
	cwd: string;
	worktree?: Worktree;
	sessionDir: string;
	generation: number;
	queued: boolean;
	turnActive: boolean;
	stopping: boolean;
	usage: Usage;
	baseUsage: Usage;
	contextTokens: number;
	wakes: number;
	turns: number;
	toolErrors: number;
	failedCalls: string[];
	lastProgressAt: number;
	/** What of the time since then its model took to begin its answers. */
	modelWait: ModelWait;
	lastPost?: number;
	lastPostAt?: number;
	recent: string[];
	/** Board read cursor when the current turn started, to tell a productive turn from a failed one. */
	cursorAtTurn: number;
	/** The cursor when its session last kept the result of a tool: what it read after that ends with its process. */
	cursorKept: number;
	/** The board's last post when its latest turn started, which told it of the posts it had not read. */
	toldAt?: number;
	/** Why its session is over, once it is: the user stopped it, or its process ended and is not started again. */
	over?: Standing["over"];
	/** Model replies without an error in the current turn. */
	replies: number;
	/** Ends a turn whose model goes silent in the middle of a reply. */
	silence: SilenceWatch;
	lastError?: string;
	/** Board posts made and read_board calls, to spot silent members. */
	posts: number;
	reads: number;
}

export interface RunResults {
	runId: string;
	swarm: string;
	goal: string;
	model: string;
	provider: string;
	pin?: string;
	outcome: "done" | "stopped" | "failed";
	summary?: string;
	startedAt: string;
	endedAt: string;
	wallMs: number;
	commit?: string;
	policy: SwarmPolicy;
	members: Record<MemberId, Usage & { wakes: number; turns: number; toolErrors: number; posts: number; reads: number }>;
	/** Workers and verifiers that never posted. */
	silent: MemberId[];
	/** The team's shared branch and its last commit. */
	branch: { name: string; commit?: string };
	prompts: { sources: string[]; hash: string };
	totals: Usage;
	posts: number;
	stalls: { member: MemberId; rules: string[]; at: string; alertSeq: number }[];
	worktrees: { removed: string[]; kept: { path: string; reason: string }[] };
	/**
	 * Set when swarm_finish was accepted for a blocker: before a timed run's time warning
	 * (minutesLeft), or before the work was done (unmet: what the finish check found missing).
	 */
	earlyFinish?: { minutesLeft?: number; unmet?: string[]; blocker: string };
	/**
	 * Set when the run stopped because it could not go on: why, what a finish still lacked, the
	 * spend and budget then, and the explanation given to the user and the coordinator.
	 */
	cannotGoOn?: { reason: string; missing: string[]; spentUsd: number; budgetUsd?: number; explanation: string };
	/** Subfolder mode: where members' folders were collected, what was copied, and what was not overwritten. */
	output?: { dir: string; copied: string[]; skipped: string[]; error?: string };
	/**
	 * In a git repository, the user's checkout when the run started and ended. `changes` is empty
	 * when nothing moved; otherwise it says what did (by a member, the coordinator or the user).
	 */
	checkout?: { root: string; before: CheckoutState; after?: CheckoutState; changes: string[] };
}

/** Where a read-only member's checkout was moved on a wake, and what was kept from it first. */
interface Followed {
	head: string;
	/** Paths put in `keptIn` (relative to the checkout). */
	kept: string[];
	keptIn?: string;
	/** Why the checkout could not be moved to `head`; it is still at `at`. */
	failed?: string;
	at?: string;
}

/** Pi tools a read-only member never gets: file edits, and codemode, which can call them. */
export const READONLY_EXCLUDED = ["edit", "write", "codemode"];

const ZERO = ZERO_USAGE;
const isChildRole = (m: PlanMember) => m.role === "worker" || m.role === "verifier";

export const runIdFor = (plan: SwarmPlan, now: number): string => {
	const d = new Date(now);
	const p = (n: number) => String(n).padStart(2, "0");
	const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
	return `${plan.id}-${stamp}-${randomBytes(2).toString("hex")}`;
};

/**
 * Where a member works, for the {{workspace}} placeholder. `root` is the project folder; `branch`
 * the team branch, where a read-only member's checkout starts.
 */
export function workspaceText(m: PlanMember, cwd: string, noGit = false, root = cwd, branch?: string): string {
	if (noGit) {
		const others = `your teammates' folders next to it (${dirname(cwd)}/<name>)`;
		if (m.workspace.kind === "folder")
			return m.role === "verifier"
				? `your own folder at ${cwd}, for your tests and notes. Read the workers' work in ${others} and the project folder at ${root}, but never change their files: to run it, copy their files into your own folder.`
				: `your own folder at ${cwd}. Write files only there. You may read the project folder at ${root} and ${others}. When the run ends, every member's folder is copied into ${root}/swarm-output/.`;
		return `this session, in the project folder at ${root}. It is not a git repository: each member works in a folder of its own, under ${join(root, ".pi", "swarms")}.`;
	}
	const team = branch ? `\`${branch}\`` : "the team branch";
	const stay = `Run every command there and never cd out of it: the user's own checkout is not part of the run, and git works only on yours. Put temporary files in $TMPDIR, not /tmp. Never check out ${team} or a teammate's branch, because a branch checked out anywhere refuses everyone's pushes; to see another commit, use git show <sha>:<file> or git checkout --detach <sha>.`;
	switch (m.workspace.kind) {
		case "worktree":
			return `your own git worktree at ${cwd}, on branch ${m.workspace.branch}. Stay on that branch. ${stay}`;
		case "readonly":
			return `your own checkout at ${cwd}, detached, without file-editing tools. Each time you are woken it is moved to the latest commit of ${team}, so you test what landed there. Never edit project files. ${stay}`;
		case "session":
			return `this Pi session, in the user's own checkout at ${cwd}. Leave it as it is: members work in worktrees of their own.`;
		default:
			return `the shared checkout at ${cwd}. Other workers edit it too, so keep to the files you claimed.`;
	}
}

/**
 * Who adjusts a request a member refused ({{specs}}), said to member `id`: the members whose card
 * lists the skill of writing specs (card.ts), by default the coordinator, which writes the briefs.
 * Without one, whoever made the request fixes it.
 */
export function specsText(id: MemberId, writers: readonly MemberId[]): string {
	const others = writers.filter((w) => w !== id);
	const all = others.map((w) => `@${w}`).join(" and ");
	const any = others.map((w) => `@${w}`).join(" or ");
	if (writers.includes(id))
		return `You write the team's specs (your card lists the skill spec): when a member asks you to adjust a request that was refused, post the corrected request to whoever refused it, with ref set to the refusal.${others.length ? ` ${all} write specs too.` : ""}`;
	if (!others.length)
		return "No one on the team writes specs for the others (no card lists the skill spec): whoever made a refused request fixes it.";
	return `${all} write${others.length > 1 ? "" : "s"} the team's specs (${others.length > 1 ? "their cards list" : "its card lists"} the skill spec). When you refuse a teammate's request, recommend that they have ${any} adjust it; when a request of yours is refused, fix it or ask ${any} to, with ref set to the refusal.`;
}

/**
 * Values for SWARM.md placeholders, for one member of a plan. `specWriters` are the members whose
 * card lists the skill of writing specs; by default the coordinator, as the cards made from the plan say.
 */
export function promptVars(
	plan: SwarmPlan,
	m: PlanMember,
	cwd: string,
	branch: string,
	noGit = false,
	root = cwd,
	specWriters?: readonly MemberId[],
): Vars {
	const team = plan.members.filter((x) => x.role !== "monitor");
	const others = team.filter((x) => x.id !== m.id);
	const ofRole = (r: PlanMember["role"]) => team.filter((x) => x.role === r).map((x) => x.id);
	return {
		id: m.id,
		role: m.role,
		n: team.length,
		others: others.map((x) => `@${x.id} (${x.role})`).join(", "),
		goal: plan.goal,
		brief: m.brief,
		workspace: workspaceText(m, cwd, noGit, root, branch),
		branch,
		own_branch: m.workspace.branch ?? branch,
		example: others[0]?.id ?? m.id,
		coordinator: ofRole("coordinator")[0] ?? leadOf(plan),
		verifier: ofRole("verifier")[0] ?? leadOf(plan),
		workers: ofRole("worker")
			.map((id) => `@${id}`)
			.join(", "),
		finish: finishRule(ofRole("verifier"), noGit ? undefined : branch),
		finish_now: finishNow(),
		specs: specsText(m.id, specWriters ?? ofRole("coordinator")),
	};
}

/**
 * The coordinator's one rule for swarm_finish ({{finish}}). Without a time limit: once the verifiers
 * have signed off (on a commit of the team branch; without git, on the workers' files as they are
 * now), or the coordinator itself without any. With one, while more than the warning time is left the
 * work is not done, so swarm_finish is refused unless a stated blocker stops all useful work.
 */
export function finishRule(
	verifiers: readonly MemberId[],
	branch: string | undefined,
	timed?: { leftMs: number; warnMinutes: number },
): string {
	const whose = `${names(verifiers.length ? verifiers : ["coordinator"])} ${verifiers.length > 1 ? "have" : "has"}`;
	const signed = branch
		? `${whose} signed off on a commit of \`${branch}\`, saying which commit`
		: `${whose} signed off on the workers' files as they are now`;
	if (!timed) return `Call swarm_finish when ${signed}.`;
	return [
		`This run has a time budget: about ${minutesOf(timed.leftMs)} minutes remain.`,
		"While time remains the work is not done: keep improving the weakest results.",
		`Call swarm_finish only in the last ${timed.warnMinutes} minutes, when ${signed}; earlier calls are refused.`,
		"Only if a real blocker stops all useful work, call it earlier with blocker set to the reason, which goes on the board.",
	].join(" ");
}

/**
 * What the coordinator does on the verifier's sign-off ({{finish_now}}): finish, unless a timed run
 * is still before the window in which swarm_finish is accepted (the same check as finish()).
 */
export function finishNow(timed?: { leftMs: number; warnMinutes: number }): string {
	if (!timed || timed.leftMs <= timed.warnMinutes * 60_000) return "call swarm_finish now";
	return `do not call swarm_finish yet: hand out the next improvement or end your turn, and finish in the last ${timed.warnMinutes} minutes`;
}

const minutesOf = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/**
 * Posts the coordinator may make in one turn with no member posting in between: members read them
 * only once its turn ends, so the last one ends its turn.
 */
export const COORDINATOR_POSTS_PER_TURN = 5;
/** Refused swarm_finish calls in a row, with nothing posted or landed by members between them, that end the run. */
export const REFUSALS_WITHOUT_PROGRESS = 3;
/**
 * Wakes the controller sends, in a whole run, to get going again a run in which every member has
 * stopped after a refused swarm_finish. The next time it is stuck, the run ends.
 */
export const STUCK_WAKES = 2;

/** What swarm_finish returns when it is too early to finish. */
export interface FinishRefusal {
	refused: string;
	/**
	 * End the coordinator's turn: the same refusal came twice in one turn, so calling again cannot
	 * help until a member posts (which wakes the coordinator).
	 */
	endTurn?: boolean;
}

/** {{finish}} and {{finish_now}} in a run without a coordinator, which nobody has to finish. */
const ENDS_ITSELF = {
	finish: "This run ends by itself once every task has its result and the work is signed off.",
	finish_now: "there is nothing to call: the run ends by itself",
};

/** Something a finish still lacks, and the members who can do something about it. */
interface Unmet {
	text: string;
	who: MemberId[];
}

/** Why a no-git sign-off whose last command did not run on the workers' files does not count. */
const UNTESTED =
	"the workers' files were not all in its folder, unchanged, both before its last command started and after it ended, so that command did not run on them (copy them in one command, then run the checks in the next).";

/** "@a", "@a and @b", "@a, @b and @c". */
const names = (ids: readonly MemberId[]): string => {
	const at = ids.map((id) => `@${id}`);
	return at.length > 1 ? `${at.slice(0, -1).join(", ")} and ${at.at(-1)}` : (at[0] ?? "");
};

/** What the coordinator's tool call returns once the run has ended because it could not go on. */
const stuckNote = (text: string) =>
	`${text}\n\nTell the user this in plain words, then end your turn. Do not call swarm tools again: the run is over.`;

/** A member's appended system prompt, from the SWARM.md team and board sections. */
export function memberPrompt(
	plan: SwarmPlan,
	m: PlanMember,
	cwd: string,
	prompts: SwarmPrompts,
	branch: string,
	noGit = false,
): string {
	const vars = promptVars(plan, m, cwd, branch, noGit);
	return memberSystemPrompt(noGit ? withoutGit(prompts) : prompts, vars, plan.noCoordinator);
}

/** The user name the run's files show as their owner. */
function ownerName(): string {
	try {
		return userInfo().username;
	} catch {
		return "none";
	}
}

export class SwarmController implements SwarmSource {
	readonly runId: string;
	readonly runDir: string;
	/** The plan as it is now: an agent that joins the run is added to it. */
	plan: SwarmPlan;
	readonly board: LocalBoard;
	/** The new agents suggested for this run, and the user's word on them. */
	readonly suggestions: Suggestions;
	/** The run's file server (board/files.ts), and the private folder its socket is in. */
	private server: Server;
	/** What the run does about the keys that the user revokes while it goes. */
	readonly revoked: RevokedInRun;
	private files: ReturnType<typeof swarmFiles>;
	private serverDir: string | undefined;
	/** The dial string of the run's file server, once it is up: `unix!<private folder>/swarm`. */
	addr = "";
	/** The user's socket for the shell, `<private folder>/user`, once it is up (serveUser). */
	userSocket: string | undefined;
	private userFiles: { server: Server; client: Client } | undefined;
	/** Who gives out the run's work and gets its sign-off: the coordinator or, in a run without one, the user. */
	private readonly lead: MemberId;
	/** The user's folder of the run's files (mount.ts), once /swarm mount has been asked for. */
	private folder: Promise<Mount> | undefined;
	/** Where that folder is, while the files are there. */
	mounted: string | undefined;
	/** The user chose, for this run, to post without the coordinator (takeUserPosts). */
	private userPostsTaken = false;
	/** The coordinator's contacts (contacts.ts) as they were before this run. */
	private coordinatorContacts: Contact[] = [];
	private registry: Registry | undefined;
	/** The members of a plan whose card lists the skill of writing specs, once looked up (specWriters). */
	private writers: { plan: SwarmPlan; ids: MemberId[] } | undefined;
	/** The agents outside the run, and the posts between them and it (board/outside.ts). */
	private outside: Outside | undefined;
	/** Every author's public key (identity.ts), once the run has started: the roster's, the user's and the system's. */
	private pubkeys = new Map<string, string>();
	private members = new Map<MemberId, Member>();
	private queue: MemberId[] = [];
	private listeners = new Set<() => void>();
	private phase: SwarmSnapshot["phase"] = "planned";
	private startedAt: number;
	private stall: StallReport | undefined;
	private alerted = new Set<string>();
	private stalls: RunResults["stalls"] = [];
	private monitorTimer: NodeJS.Timeout | undefined;
	private monitorCheckedAt: number | undefined;
	private coordinatorBusy = false;
	private budgetNoticed = false;
	private maxTurnCost = 0;
	private commit: string | undefined;
	private root = "";
	private clock: () => number;
	private mono: () => number;
	private coordinatorUsage: Usage = ZERO;
	// The coordinator's usage once the run is over: set when it ends with the coordinator idle, or when
	// the coordinator turn in flight at the end settles. Nothing later is the run's.
	private coordinatorFinal: Usage | undefined;
	private coordinatorQueued = false;
	private coordinatorPosts = 0;
	private branchHead: string | undefined;
	private deadline: number | undefined;
	private earlyFinish: RunResults["earlyFinish"];
	private output: RunResults["output"];
	private checkout: RunResults["checkout"];
	/** The folder of the members' git wrapper (see gitWrapper), in a git repository. */
	private gitBin: string | undefined;
	/** The run's one shutdown, shared by every caller (swarm_finish, /swarm stop, the time limit). */
	private ended: Promise<RunResults> | undefined;
	/** A swarm_finish is being checked or has been accepted: a second call is refused. */
	private finishing = false;
	/** Counts the coordinator's turns, so a refusal repeated within one turn can end it. */
	private coordinatorTurn = 0;
	private lastRefusal: { turn: number; unmet: string } | undefined;
	/** Refused finishes in a row with the same members' progress (their last post and the team head). */
	private refusals = { progress: "", count: 0 };
	/** The coordinator's posts in its current turn since a member last posted. */
	private coordinatorStreak = { turn: -1, posts: 0, refused: 0 };
	/** The explanation, once the run has ended because it could not go on (see endStuck). */
	private stuckEnd: Promise<string> | undefined;
	private stuckDetails: RunResults["cannotGoOn"];
	/**
	 * In a git repository: the commit the verifier's checkout was at when it posted each of its
	 * results to the coordinator, by post number, and whether its last bash command ended there
	 * (`tested`). A sign-off counts for the commit it was tested on, not the one its text names.
	 */
	private checkedAt = new Map<number, { at?: string; tested: boolean }>();
	/**
	 * Subfolder mode: the verifier's sign-offs, by post number. Each records the workers' files when
	 * it was posted (`state`, and each file's fingerprint in `team`), why the verifier's folder did not
	 * hold them as they were (`gap`; undefined when it did), and whether every one of them was in its
	 * folder, unchanged, both just before its last bash command started and just after it ended
	 * (`tested`). It is the folder equivalent of a git sign-off's commit: it counts only for files the
	 * verifier's last command ran on. The verifier's own files (test output, notes) do not matter.
	 */
	private covered = new Map<number, { state: string; team: Map<string, string>; gap?: Unmet; tested: boolean }>();
	/** A finish was refused while members worked: tell the coordinator when they have all stopped. */
	private wakeWhenIdle = false;
	/**
	 * The last swarm_finish refused with no member at work: what it lacked and who can act on each,
	 * and the members' progress then. Cleared by a refusal while members work.
	 */
	private stuck: { progress: string; gaps: Unmet[] } | undefined;
	/** The wakes checkStuck has sent: whom, and the members' progress when it did. */
	private stuckWakes: { who: MemberId[]; progress: string }[] = [];
	private checkingStuck = false;
	/**
	 * What endWhenDone woke members for, by its text: how often, and their last post at the last time. It
	 * starts anew once the work has moved on, or the user has written.
	 */
	private pressed = { since: "", for: new Map<string, { times: number; said: number }>() };
	/** What the user was told that the run waits for. */
	private waitsFor = "";
	private warned = false;
	private ending = false;
	private endingAt: number | undefined;
	private lastNudgeAt = 0;
	/**
	 * Turns the model's API cut short, by member (the coordinator included), since each one's last
	 * turn that ended well: the resume pending, or why there is none.
	 */
	private failures = new Map<MemberId, Failures>();
	/** The coordinator's read cursor when its turn started: a failed turn's posts are unread again. */
	private coordinatorCursor = 0;
	/** The SWARM.md layer every prompt and tool description comes from. */
	/** The SWARM.md prompts; without git, their `(no git)` variants (set by start). */
	prompts: SwarmPrompts;
	/**
	 * Subfolder mode: the folder is not in a git repository (or the plan asked for folders), so
	 * each member works in a folder of its own, with no team branch.
	 */
	private noGit = false;
	/** The team's shared branch: members land work on it, and it is what the run produces. */
	readonly branch: string;
	results: RunResults | undefined;

	constructor(private opts: ControllerOptions) {
		this.clock = opts.clock ?? Date.now;
		this.mono = opts.monotonic ?? (() => performance.now());
		this.startedAt = this.clock();
		this.runId = runIdFor(opts.plan, this.startedAt);
		this.runDir = join(opts.cwd, ".pi", "swarms", this.runId);
		this.prompts = opts.prompts ?? loadPrompts(opts.cwd);
		this.branch = `swarm/${this.runId}/main`;
		this.plan = {
			...opts.plan,
			boardPath: `.pi/swarms/${this.runId}/`,
			members: opts.plan.members.map((m) => this.inRun(m)),
		};
		this.lead = leadOf(opts.plan);
		const roster = opts.plan.members.filter((m) => m.role !== "monitor").map((m) => m.id);
		if (this.lead !== USER && !roster.includes(this.lead)) roster.unshift(this.lead);
		if (opts.plan.members.some((m) => m.role === "monitor")) roster.push("monitor");
		this.board = new LocalBoard(this.runDir, roster, this.clock, opts.policy.board ?? { wake: ["mention"] });
		this.registry =
			opts.registry === false
				? undefined
				: (opts.registry ?? Registry.forAgentDir(agentDir({ ...process.env, ...opts.env })));
		this.suggestions = new Suggestions({
			most: opts.policy.suggestAgents ?? DEFAULT_POLICY.suggestAgents,
			closed: () => this.cannotJoin(),
			member: (s) => this.newMember(s),
			known: (id) => hasHome(id, this.env),
			minutesLeft: () => (this.deadline === undefined ? undefined : minutesOf(this.timeLeftMs()!)),
			...(opts.onSuggestion ? { ask: opts.onSuggestion } : {}),
			join: (m, signal) => this.join(m, signal),
			post: (text, wake, ref) =>
				this.board.postSync("system", { kind: "system", to: wake, wake, text, ...(ref ? { ref } : {}) }),
			notice: (text) => opts.onNotice?.(text),
			changed: () => {
				this.wakeOnceIdle();
				this.emit();
			},
		});
		const introductions =
			this.registry &&
			new Introductions({
				suggestions: this.suggestions,
				registry: this.registry,
				env: this.env,
				...(opts.onIntroduction ? { ask: opts.onIntroduction } : {}),
				post: (author, draft) => this.board.postSync(author, draft),
				notice: (text) => opts.onNotice?.(text),
			});
		this.outside =
			this.registry &&
			new Outside({
				introduced: (who, by) => introductions!.met(who, by),
				board: this.board,
				registry: this.registry,
				addr: () => this.addr,
				keyOf: (id) => this.pubkeys.get(id),
				user: () => this.board.keys?.signer("user"),
				mayPost: (author) => this.mayPost(author),
				mail: mailboxes(opts.cwd, this.env),
			});
		this.board.outside = this.outside;
		this.files = swarmFiles({
			...(this.outside ? { outside: this.outside, take: (letter) => this.outside!.take(letter) } : {}),
			board: this.board,
			handle: this.handle,
			goal: this.plan.goal,
			views: () => this.snapshot().members,
			card: (id) => this.cardOf(id),
			keys: () => [...this.pubkeys],
			aboutKey: (pubkey) => aboutKey(pubkey, this.env),
			signed: (id) => this.signedHere(id),
			resolve: (query) => {
				if (!this.registry) throw new Error("this run has no registry");
				return this.registry.resolve(query);
			},
			check: (author, draft) => this.checkPost(author, draft),
			tasks: this.taskSource(),
			suggest: this.suggestions.node(),
		});
		this.server = new Server({
			owner: ownerName(),
			attach: (uname, aname) => this.files.attach(uname, aname),
			auth: (uname) => this.authConversation(uname),
		});
		this.revoked = new RevokedInRun({
			env: this.env,
			keys: () => this.pubkeys,
			hangUp: (id) => this.server.hangUp(id),
			isMember: (id) => this.members.has(id),
			// It is off the host's list of who is up at once, for the programs that read the file themselves too.
			stop: (id, text) => Promise.all([this.stopMember(id, text), this.register()]),
			end: (why) => this.endStuck(why),
			notice: (text) => opts.onNotice?.(text),
			...(opts.revokedLookMs ? { lookMs: opts.revokedLookMs } : {}),
		});
		this.board.subscribe((e) => this.onPost(e));
		this.subscribe(() => this.files.changed());
		this.board.subscribe((e) => this.outside?.onPost(e));
	}

	// ── SwarmSource ──────────────────────────────────────────────────────────

	snapshot(): SwarmSnapshot {
		const now = this.clock();
		const plan = this.plan;
		const views: MemberView[] = plan.members.map((pm) => {
			const m = this.members.get(pm.id);
			const base = {
				id: pm.id,
				role: pm.role,
				workspace: pm.workspace,
				brief: pm.brief,
				readCursor: this.board.cursors.get(pm.id) ?? 0,
				wakes: m?.wakes ?? 0,
				toolErrors: m?.toolErrors ?? 0,
				flagged: this.stall?.member === pm.id,
				lastPost: m?.lastPost ?? this.lastPostBy(pm.id)?.seq,
				lastPostAt: m?.lastPostAt ?? this.lastPostBy(pm.id)?.ts,
			};
			if (pm.role === "coordinator") {
				return {
					...base,
					state: this.coordinatorBusy ? "working" : "waiting",
					activity: `this session · ${this.coordinatorActivity()}`,
					usage: this.coordinator(),
					contextTokens: 0,
				};
			}
			if (pm.role === "monitor") {
				return {
					...base,
					state: "rules",
					activity: `rule-based · 0 model calls · checks every ${Math.round((this.opts.monitorIntervalMs ?? 30_000) / 1000)} s`,
					usage: ZERO,
					contextTokens: 0,
				};
			}
			return {
				...base,
				state: m?.state ?? "starting",
				activity: m?.over && m.over !== "exited" ? STOPPED[m.over] : (m?.activity ?? "starting"),
				usage: m?.usage ?? ZERO,
				contextTokens: m?.contextTokens ?? 0,
			};
		});
		return {
			plan,
			phase: this.phase,
			startedAt: this.startedAt,
			now,
			members: views,
			posts: [...this.board.entries],
			...(this.stall ? { stall: this.stall } : {}),
			...(this.monitorCheckedAt ? { monitorCheckedAt: this.monitorCheckedAt } : {}),
		};
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(): void {
		for (const l of this.listeners) l();
	}

	/** What the coordinator is doing, for its row: working, waiting to resume a failed turn, or parked. */
	private coordinatorActivity(): string {
		if (this.coordinatorBusy) return "working";
		const f = this.failures.get("coordinator");
		if (f?.resume) return resumeActivity(f.resume);
		if (f?.halted) return failureWords(f.error).halted;
		return "parked until you or an @mention";
	}

	private lastPostBy(id: MemberId): BoardEntry | undefined {
		for (let i = this.board.entries.length - 1; i >= 0; i--) {
			if (this.board.entries[i]?.from === id) return this.board.entries[i];
		}
		return undefined;
	}

	/**
	 * Why the verifier's reports do not sign off on `head`, or undefined when one does: a sign-off
	 * names that commit and was posted while the verifier's checkout was at it (recorded on posting).
	 */
	private async signOffGap(verifier: MemberId, reports: BoardEntry[], head: string): Promise<string | undefined> {
		for (const e of reports.slice(-20).reverse()) {
			const rec = this.checkedAt.get(e.seq);
			if (rec?.at === head && rec.tested && (await this.namesCommit([e], head))) return undefined;
		}
		const sha = head.slice(0, 7);
		const missing = `@${verifier} has not signed off on the last commit of \`${this.branch}\` (${sha})`;
		const last = reports.at(-1);
		if (!last)
			return `${missing}: a sign-off is a post to @${this.lead} with kind result that names ${sha}, made while its checkout is at ${sha} (each wake moves it there).`;
		const rec = this.checkedAt.get(last.seq);
		if (rec?.at !== head)
			return `${missing}: its last sign-off (#${last.seq}) was posted with its checkout at ${rec?.at?.slice(0, 7) ?? "no commit"}, so it covers that commit, not ${sha}. @mention it to check ${sha}: each wake moves its checkout there.`;
		if (!rec.tested)
			return `${missing}: its last sign-off (#${last.seq}) was posted at ${sha}, but none of its commands ran there after its checkout moved to it, so ${sha} was not tested. @mention it to run the tests at ${sha}.`;
		return `${missing}: its last sign-off (#${last.seq}) was made at ${sha} but must name that commit.`;
	}

	/** Whether any of these posts names `commit` (a SHA or a prefix of 7 or more hex digits of it). */
	private async namesCommit(posts: BoardEntry[], commit: string): Promise<boolean> {
		for (const e of posts.slice(-20).reverse()) {
			for (const sha of new Set(e.text.match(/\b[0-9a-f]{7,40}\b/gi) ?? [])) {
				const named = await git(this.root, "rev-parse", "--verify", "-q", `${sha}^{commit}`).catch(() => undefined);
				if (named === commit) return true;
			}
		}
		return false;
	}

	/** The content of the workers' folders, as one hash, in subfolder mode. */
	private workersState(): string {
		return folderState(this.plan.members.filter((m) => m.role === "worker").map((m) => this.folderOf(m.id)));
	}

	/**
	 * Subfolder mode: why the verifier's folder does not hold the workers' files as they are now, or
	 * undefined when it does. Each worker file must be in it at the same path with the same content
	 * (the verifier's own extra files do not matter). Two workers with different files at one path
	 * cannot both be covered: the run would deliver both, so the coordinator must settle which counts.
	 */
	private coverage(verifier: MemberId, team = this.teamFiles()): Unmet | undefined {
		const clip = (xs: string[]) =>
			xs.length > 4 ? `${xs.slice(0, 4).join(", ")} and ${xs.length - 4} more` : xs.join(", ");
		const conflicts = [...team].filter(([, versions]) => versions.size > 1);
		if (conflicts.length)
			return {
				text: `${conflicts
					.slice(0, 3)
					.map(([rel, versions]) => `${names([...versions.values()].flat())} have different versions of ${rel}`)
					.join(
						"; ",
					)}, so the run would deliver more than one. The worker who does not own the file deletes its copy, then @${verifier} copies the files again and checks them.`,
				who: this.lead === USER ? [verifier] : [this.lead],
			};
		const mine = folderFiles(this.folderOf(verifier));
		const missing: string[] = [];
		const differ: string[] = [];
		for (const [rel, versions] of team) {
			const [hash, owners] = [...versions][0]!;
			const at = `${rel} (@${owners[0]}'s)`;
			if (!mine.has(rel)) missing.push(at);
			else if (mine.get(rel) !== hash) differ.push(at);
		}
		if (!missing.length && !differ.length) return undefined;
		const what = [
			differ.length ? `${clip(differ)} ${differ.length === 1 ? "is" : "are"} not the same in its folder` : "",
			missing.length ? `${clip(missing)} ${missing.length === 1 ? "is" : "are"} not in its folder` : "",
		]
			.filter(Boolean)
			.join(", and ");
		return {
			text: `@${verifier} did not check the workers' files as they are: ${what}. It copies each worker's folder into its own unchanged (cp -r <their folder>/. .), runs the checks there, then signs off again.`,
			who: [verifier],
		};
	}

	/** Subfolder mode: the workers' files, by path, with each version's fingerprint and its owners. */
	private teamFiles(): Map<string, Map<string, MemberId[]>> {
		const team = new Map<string, Map<string, MemberId[]>>();
		for (const w of this.plan.members.filter((m) => m.role === "worker")) {
			for (const [rel, hash] of folderFiles(this.folderOf(w.id))) {
				const versions = team.get(rel) ?? new Map<string, MemberId[]>();
				versions.set(hash, [...(versions.get(hash) ?? []), w.id]);
				team.set(rel, versions);
			}
		}
		return team;
	}

	/**
	 * Subfolder mode: why no sign-off of the verifier's covers the workers' files as they are now, or
	 * undefined when one does (see `covered`).
	 */
	private coverageGap(verifier: MemberId, reports: BoardEntry[]): Unmet | undefined {
		const state = this.workersState();
		for (const e of reports.slice(-20).reverse()) {
			const r = this.covered.get(e.seq);
			if (r && !r.gap && r.tested && r.state === state) return undefined;
		}
		const v = [verifier];
		const last = reports.at(-1);
		const r = last && this.covered.get(last.seq);
		if (!last || !r)
			return { text: `@${verifier} has not signed off (a post to @${this.lead} with kind result).`, who: v };
		if (r.state !== state)
			return { text: `Files in the workers' folders changed after @${verifier}'s sign-off (#${last.seq}).`, who: v };
		if (r.gap) return { text: `@${verifier}'s sign-off (#${last.seq}) does not count: ${r.gap.text}`, who: r.gap.who };
		return {
			text: `@${verifier}'s sign-off (#${last.seq}) does not count: ${UNTESTED} @mention it to run the checks again and sign off.`,
			who: v,
		};
	}

	/** A member's own folder in subfolder mode. */
	private folderOf(id: MemberId): string {
		return join(this.runDir, "folders", id);
	}

	/**
	 * Subfolder mode, at the end of the run: copy each member's folder into
	 * swarm-output/<run>/<member>/ in the project, never overwriting a file that is there.
	 */
	private collectOutputs(): NonNullable<RunResults["output"]> {
		const dir = join(this.opts.cwd, "swarm-output", this.runId);
		const all: Collected = { copied: [], skipped: [], failed: [] };
		for (const m of this.plan.members.filter(isChildRole)) {
			const got = collectFolder(this.folderOf(m.id), join(dir, m.id), this.opts.cwd);
			all.copied.push(...got.copied.map((f) => join(m.id, f)));
			all.skipped.push(...got.skipped.map((f) => join(m.id, f)));
			all.failed.push(...got.failed.map((f) => ({ ...f, path: join(m.id, f.path) })));
		}
		return {
			dir,
			copied: all.copied,
			skipped: all.skipped,
			...(all.failed.length
				? { error: `could not copy ${all.failed.map((f) => `${f.path} (${f.error})`).join(", ")}` }
				: {}),
		};
	}

	// ── Start ────────────────────────────────────────────────────────────────

	/** Create worktrees, spawn every member, post the briefs. A partial failure tears everything down. */
	async start(): Promise<void> {
		const plan = this.plan;
		mayTakePart([...this.board.roster, "user", "system"], this.env);
		const root = await repoRoot(this.opts.cwd);
		this.root = root ?? this.opts.cwd;
		const folders = plan.members.some((m) => m.workspace.kind === "folder");
		this.commit = root
			? await git(root, "rev-parse", "--verify", "-q", "HEAD^{commit}").catch(() => undefined)
			: undefined;
		// A repository with no commits yet: branch from a snapshot of the working tree instead. Only
		// run files are left out: a project's own .pi/ (SWARM.md, settings) is in the snapshot, as it
		// is in HEAD once committed. The user's checkout has no history to land work on, so buildPlan
		// gave shared members worktrees.
		if (root && !this.commit && !folders) {
			if (plan.members.some((m) => m.workspace.kind === "shared"))
				throw new Error("A shared checkout needs a commit to land on; give each editing member a worktree");
			this.commit = await snapshotCommit(root, join(this.runDir, "base.index"), [
				"**/.pi/swarms/**",
				"**/swarm-output/**",
			]);
		}
		if (!this.commit && plan.members.some((m) => m.workspace.kind === "worktree"))
			throw new Error("Worktrees need a git repository; run /swarm inside one or use a shared checkout");
		// Outside a repository there is no team branch: members work in folders of their own
		// (buildPlan gave them "folder" workspaces).
		this.noGit = !this.commit || folders;
		if (this.noGit) this.prompts = withoutGit(this.prompts);
		if (root && this.commit) await git(root, "branch", this.branch, this.commit);
		if (this.opts.policy.timeLimitMinutes) this.deadline = this.mono() + this.opts.policy.timeLimitMinutes * 60_000;
		// Each agent of the plan gets its own folder (home.ts) if it has none: the user started the
		// plan that names it. The controller never reads what is in them.
		const { env } = this;
		for (const m of plan.members) if (m.role !== "monitor") makeHome(m.id, env);
		// Every author of the board has a key (identity.ts), made now if need be: each member, the
		// coordinator, the monitor, the user and the system. The controller keeps the public keys, and
		// signs with the keys of those that post from this process; a member's key is its own process's.
		for (const id of [...this.board.roster, "user", "system"]) this.pubkeys.set(id, makeKey(id, env));
		const signers = new Map(
			["coordinator", "monitor", "user", "system"]
				.filter((id) => this.pubkeys.has(id))
				.map((id) => [id, signerOf(id, env)]),
		);
		this.board.keys = {
			pubkeyOf: (id) => this.pubkeys.get(id) ?? this.outside?.keyOf(id),
			signer: (id) => signers.get(id),
			refused: this.revoked.refused,
			latest: (key) => latestKey(key, env),
		};
		this.coordinatorContacts = this.meetTheTeam();
		// Keep run files (board, sessions, worktrees) out of the user's git status.
		const ignore = join(this.opts.cwd, ".pi", "swarms", ".gitignore");
		if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
		if (root) {
			this.gitBin = gitWrapper(this.runDir);
			// The user's checkout as the run found it, to tell them at the end if anything moved it.
			const before = await checkoutState(root, `refs/heads/swarm/${this.runId}/`).catch(() => undefined);
			if (before) this.checkout = { root, before, changes: [] };
		}
		this.writePlan();
		writeFileSync(join(this.runDir, "tools.json"), JSON.stringify(this.prompts.tools));
		// Only this user may enter the folder, so only this user's processes reach the files.
		this.serverDir = mkdtempSync(join(tmpdir(), "swarmfs-"));
		this.addr = await this.server.announce(`unix!${join(this.serverDir, "swarm")}`);
		await this.serveUser(env).catch((err) => {
			this.board.postSync("system", {
				kind: "system",
				text: `Could not open the user's socket for the shell: ${(err as Error).message}`,
			});
		});

		const spawned: Member[] = [];
		try {
			for (const pm of plan.members.filter(isChildRole)) {
				const m = await this.prepare(pm, this.commit);
				this.members.set(pm.id, m);
				spawned.push(m);
			}
			const results = await Promise.allSettled(spawned.map((m) => this.spawnChild(m, this.addr)));
			const failed = results
				.map((r, i) => ({ r, m: spawned[i]! }))
				.filter((x) => x.r.status === "rejected")
				.map((x) => `@${x.m.plan.id}: ${(x.r as PromiseRejectedResult).reason?.message ?? x.r}`);
			if (failed.length) throw new Error(`Could not start ${failed.join("; ")}`);
		} catch (err) {
			await Promise.allSettled(spawned.map((m) => m.child?.stop(2000)));
			const trees = spawned.flatMap((m) => (m.worktree ? [m.worktree] : []));
			if (trees.length) await cleanupWorktrees(this.root, trees);
			await this.closeFiles();
			this.phase = "stopped";
			this.board.postSync("system", { kind: "system", text: `Start failed: ${(err as Error).message}` });
			this.writeResults("failed", (err as Error).message);
			this.emit();
			throw err;
		}

		this.phase = "running";
		await this.register();
		this.writeMembers();
		for (const pm of plan.members.filter(isChildRole)) {
			this.board.postSync(this.lead, { to: [pm.id], kind: "brief", text: pm.brief });
		}
		const trees = spawned.filter((m) => m.worktree).map((m) => m.worktree!.branch);
		this.board.postSync("system", {
			kind: "system",
			text: `started ${spawned.length} members on ${fullModelId(plan.model)} · ${trees.length ? `worktrees ${trees.join(", ")}` : this.noGit ? `no git repo: members work in their own subfolders of ${join(this.runDir, "folders")}` : "shared checkout"}`,
		});
		const every = this.opts.monitorIntervalMs ?? 30_000;
		this.monitorTimer = setInterval(() => this.runMonitor(), every);
		this.monitorTimer.unref?.();
		this.revoked.start();
		this.emit();
	}

	/**
	 * Add the run's agents to the coordinator's contacts, and return those as they were. The coordinator is
	 * this process, so they are kept here; a member's, by its own process.
	 */
	private meetTheTeam(): Contact[] {
		if (this.lead === USER) return [];
		try {
			return meetTeam(this.lead, this.runId, this.pubkeys, this.env);
		} catch {
			// It works without its contacts, as from the start.
			return [];
		}
	}

	/** A member as this run has it: its branch is the run's own, so a new run never reuses an old base or a retained worktree. */
	private inRun(m: PlanMember): PlanMember {
		return m.workspace.kind === "worktree"
			? { ...m, workspace: { ...m.workspace, branch: `swarm/${this.runId}/${m.id}` } }
			: m;
	}

	/** The environment the run's agents get, which says where their folders are. */
	private get env(): NodeJS.ProcessEnv {
		return { ...process.env, ...this.opts.env };
	}

	/**
	 * Keep the plan in plan.json, and every member's own branch in the file `branches`, one per line, for
	 * the members' guardrails (guard.ts): only its owner may check one out, reset or delete it.
	 */
	private writePlan(plan = this.plan): void {
		this.board.writeJson("plan.json", {
			runId: this.runId,
			...plan,
			commit: this.commit,
			branch: this.branch,
			policy: this.opts.policy,
			prompts: { sources: this.prompts.sources, hash: this.prompts.hash },
		});
		if (this.noGit) return;
		const file = join(this.runDir, "branches");
		const own = plan.members.flatMap((m) => (m.workspace.branch ? [`${m.workspace.branch}\n`] : []));
		// In one step: a guardrail that reads it meanwhile finds every branch.
		writeFileSync(`${file}.new`, own.join(""));
		renameSync(`${file}.new`, file);
	}

	/** A member's place to work, a worktree from commit `base` or a folder, and its record. Nothing of it runs yet. */
	private async prepare(pm: PlanMember, base: string | undefined): Promise<Member> {
		let cwd = this.root;
		let worktree: Worktree | undefined;
		if (pm.workspace.kind === "worktree") {
			worktree = await addWorktree(this.root, this.runDir, pm.id, pm.workspace.branch!, base!);
			cwd = worktree.path;
		} else if (pm.workspace.kind === "folder") {
			cwd = this.folderOf(pm.id);
			mkdirSync(cwd, { recursive: true });
		} else if (pm.workspace.kind === "readonly") {
			// A checkout of its own, never the user's; with nothing to check out, a folder of its own.
			if (base) {
				worktree = await addScratchWorktree(this.root, this.runDir, pm.id, base);
				cwd = worktree.path;
			} else {
				cwd = this.folderOf(pm.id);
				mkdirSync(cwd, { recursive: true });
			}
		}
		return {
			plan: pm,
			state: "starting",
			activity: "starting",
			cwd,
			worktree,
			sessionDir: join(this.runDir, "sessions", pm.id),
			generation: 1,
			queued: false,
			turnActive: false,
			stopping: false,
			usage: ZERO,
			baseUsage: ZERO,
			contextTokens: 0,
			wakes: 0,
			turns: 0,
			toolErrors: 0,
			failedCalls: [],
			lastProgressAt: this.clock(),
			modelWait: new ModelWait(this.opts.rules?.modelWaitMs),
			recent: [],
			cursorAtTurn: 0,
			cursorKept: 0,
			replies: 0,
			silence: this.silenceWatch(pm.id),
			posts: 0,
			reads: 0,
		};
	}

	// ── Joining a run that is going (suggestions.ts asks the user first) ─────

	/** Why no agent can join the run now, or undefined while one can. */
	private cannotJoin(): string | undefined {
		if (this.ended || this.results) return "the run is over";
		if (this.phase === "planned") return "the run has not started yet";
		if (this.stuckEnd) return "the run is ending, because it cannot go on";
		if (this.ending || this.timeLeftMs() === 0) return "the run's time is up";
		if (!this.budgetAllows(1)) return "the budget has no room for another turn";
		return undefined;
	}

	/** The plan's entry for an agent that would join now. It works where the run's members work. */
	private newMember(s: Suggestion): PlanMember {
		const workers = this.plan.members.filter((m) => m.role === "worker");
		const shared = s.role === "worker" && workers.every((m) => m.workspace.kind === "shared");
		const m = planMember({ ...s, ...(shared ? { workspace: "shared" } : {}) }, this.plan.members, { git: !this.noGit });
		this.mayBeCalled(m.id);
		return this.inRun({ ...m, brief: relativeBrief(m.brief, this.root) });
	}

	/** Throws when a name is another agent's on this board, one outside the run that is up or has posted here, or when its key is revoked. */
	private mayBeCalled(id: MemberId): void {
		mayTakePart([id], this.env);
		const far = this.outside?.keyOf(id);
		if (far && far !== publicKeyOf(id, this.env))
			throw new Error(`@${id} is an agent outside this run already: post to it, or give the new one an id of its own`);
	}

	/**
	 * An agent joins the run, once the user has said yes to it: it starts, and then has its brief, which
	 * wakes it and no one that its text names. Returns the brief's post.
	 */
	private async join(pm: PlanMember, signal: AbortSignal): Promise<BoardEntry> {
		await this.startMember(pm, signal);
		return this.board.postSync(this.lead, { to: [pm.id], wake: [pm.id], kind: "brief", text: pm.brief });
	}

	/**
	 * Start a new member while the run is going: its own folder and key, its place to work and its
	 * process, as at the start of the run. It goes on the team once all of that is up, in one step, so
	 * no one meets an agent that is not there; when that fails, its process ends or `signal` stops it,
	 * nothing of it is left. From then on it is a member like any other.
	 */
	private async startMember(pm: PlanMember, signal: AbortSignal): Promise<void> {
		const { env } = this;
		const known = hasHome(pm.id, env);
		const members = [...this.plan.members];
		const at = members.findIndex((m) => m.role === "monitor");
		members.splice(at < 0 ? members.length : at, 0, pm);
		const plan = { ...this.plan, members };
		/** Throws once the run ends, or another agent has the name, whatever step of this it finds. */
		const go = () => {
			const why = signal.aborted ? (signal.reason as Error).message : this.cannotJoin();
			if (why) throw new Error(why);
			this.mayBeCalled(pm.id);
		};
		go();
		// A new member starts from the work the team has landed, not from where the run began.
		const base = (await this.teamHead()) ?? this.commit;
		let m: Member | undefined;
		const stop = () => void m?.child?.stop(2000);
		signal.addEventListener("abort", stop, { once: true });
		let pubkey: string;
		try {
			makeHome(pm.id, env);
			pubkey = makeKey(pm.id, env);
			m = await this.prepare(pm, base);
			go();
			await this.spawnChild(m, this.addr, false, plan);
			go();
			this.writePlan(plan);
		} catch (err) {
			await this.unmake(pm, m, base);
			if (!known) unmakeHome(pm.id, env);
			throw signal.aborted ? signal.reason : err;
		} finally {
			signal.removeEventListener("abort", stop);
		}
		this.plan = plan;
		this.pubkeys.set(pm.id, pubkey);
		this.members.set(pm.id, m);
		// Its first read of the board: the newest page, which ends with its brief and the post that it joined.
		this.board.join(pm.id, Math.max(0, this.board.last - PAGE + 2));
		this.meetTheTeam();
		this.writeMembers();
		this.emit();
		await this.register();
	}

	/** Take away what was made for an agent that did not come to join. It never had a turn, so none of it is its work. */
	private async unmake(pm: PlanMember, m: Member | undefined, base: string | undefined): Promise<void> {
		await m?.child?.stop(2000);
		const tidy = (...args: string[]) => git(this.root, ...args).catch(() => {});
		const tree = join(this.runDir, "worktrees", pm.id);
		if (existsSync(tree)) await tidy("worktree", "remove", "--force", tree);
		// The branch, which git deletes only while nothing new is on it.
		if (pm.workspace.branch && base) await tidy("update-ref", "-d", `refs/heads/${pm.workspace.branch}`, base);
		for (const part of ["worktrees", "folders", "scratch", "sessions"])
			rmSync(join(this.runDir, part, pm.id), { recursive: true, force: true });
	}

	/**
	 * A member with a worktree of its own has git pinned to it: GIT_DIR and GIT_WORK_TREE name its
	 * worktree, so a git command run from anywhere (after a cd, or by a script) acts on the member's
	 * checkout and never on the user's. The member's guardrail gets the run's branch names, and the file
	 * that lists its teammates' branches (writePlan).
	 */
	private gitPin(m: Member, scratch: string): NodeJS.ProcessEnv {
		const wt = m.worktree;
		if (!wt?.gitDir) return {};
		const path = this.opts.env?.PATH ?? process.env.PATH;
		const real = findGit(path);
		// Inside a repository nested in the worktree or scratch folder (a submodule, a test's own
		// repository), the wrapper lifts the pin so git finds that repository.
		const wrapper =
			real && this.gitBin
				? {
						PATH: [this.gitBin, path].filter(Boolean).join(delimiter),
						SWARMFS_GIT: real,
						SWARMFS_GIT_DIR: wt.gitDir,
						SWARMFS_WORKTREE: realpathSync(wt.path),
						SWARMFS_SCRATCH_DIR: realpathSync(scratch),
					}
				: {};
		return {
			...wrapper,
			GIT_DIR: wt.gitDir,
			GIT_WORK_TREE: wt.path,
			SWARMFS_REFS: `swarm/${this.runId}/`,
			SWARMFS_OWN_BRANCH: wt.branch,
			SWARMFS_TEAM_BRANCH: this.branch,
			SWARMFS_BRANCHES: join(this.runDir, "branches"),
		};
	}

	/**
	 * A member's AgentCard, reached at the run's address with its id as attach name: the persistent
	 * card the registry keeps for its id, or one made from its role and brief.
	 */
	private cardOf(id: MemberId, plan = this.plan): AgentCard | undefined {
		const pm = plan.members.find((m) => m.id === id);
		if (!pm || pm.role === "monitor") return undefined;
		const made = memberCard(
			{ id, role: pm.role, brief: pm.brief },
			{ version: VERSION, ...(this.addr ? { addr: this.addr } : {}) },
		);
		let kept: AgentCard | undefined;
		try {
			kept = this.registry?.identity(id);
		} catch {
			kept = undefined;
		}
		const card = kept
			? { ...kept, supportedInterfaces: [...made.supportedInterfaces, ...kept.supportedInterfaces] }
			: made;
		// The key it signs with is the one in its own folder, whatever a kept card says.
		const pubkey = this.pubkeys.get(id);
		return pubkey ? { ...card, pubkey } : card;
	}

	/** The signed card (introduction.ts) of an agent whose key this process has, the coordinator; a member signs its own. */
	private signedHere(id: MemberId): string | undefined {
		const signer = this.board.keys?.signer(id);
		const card = signer && this.cardOf(id);
		const at = card && thisComputer(this.env);
		return at ? signCard(signer!, cardContent(cardText(id, card!), at)) : undefined;
	}

	/**
	 * How `uname` authenticates to the run's files, once per connection (NIP-42 over Tauth): a
	 * member that runs as a child process, or the user. Its answer must be an event signed with its
	 * key, for this run's address and this challenge. Anyone else attaches as none, and only reads.
	 */
	private authConversation(uname: string): AuthConversation | undefined {
		const pubkey = this.pubkeys.get(uname);
		if (!pubkey || !(this.members.has(uname) || uname === "user")) return undefined;
		const challenge = randomBytes(32).toString("hex");
		return {
			challenge: authMessage(challenge),
			answer: (text) => {
				const { refused } = this.revoked;
				const bad = checkAuthAnswer(text, { pubkey, relay: this.addr, challenge, refused });
				if (bad) throw new Error(`@${uname} is not authenticated: ${bad}`);
			},
		};
	}

	/**
	 * Who adjusts a refused request ({{specs}}): the members whose card lists the skill of writing
	 * specs, in the plan's order. The coordinator's made card has it; a persistent card decides for
	 * its own id. Looked up once per plan, since cards do not change during a run.
	 */
	private specWriters(plan = this.plan): MemberId[] {
		if (this.writers?.plan !== plan)
			this.writers = {
				plan,
				ids: plan.members.filter((m) => writesSpecs(this.cardOf(m.id, plan))).map((m) => m.id),
			};
		return this.writers.ids;
	}

	/** List the run's agents in the host's registry; a failure is said on the board, and the run goes on. */
	private async register(): Promise<void> {
		if (!this.registry) return;
		const cards = this.plan.members.flatMap((m) => {
			const card = this.cardOf(m.id);
			return card ? [{ id: m.id, card }] : [];
		});
		try {
			await this.registry.register(this.runId, cards);
		} catch (err) {
			this.board.postSync("system", {
				kind: "system",
				text: `Could not list the members in the registry ${this.registry.root}: ${(err as Error).message}`,
			});
		}
	}

	/**
	 * The user's socket, `<private folder>/user`, for the user's shell (docs/shell.md), as plan9port's
	 * srv -a does it: the run authenticates one connection to its files as the user, with the user's
	 * key, and serves that connection's tree there. plan9port's 9p and 9pfuse, which do not
	 * authenticate, then read and post as the user, and the run signs those posts with the user's
	 * key. Only this user enters the folder; the members are this user's processes too, so their
	 * guards refuse commands that name the socket (home.ts othersFiles).
	 */
	private async serveUser(env: NodeJS.ProcessEnv): Promise<void> {
		const client = await Client.dial(this.addr, { uname: "user", auth: authFor(signerOf("user", env), this.addr) });
		const server = new Server({
			owner: ownerName(),
			attach: (_uname, aname) => mirror(client, aname ? `agents/${aname}` : ""),
		});
		const path = join(this.serverDir!, USER_SOCKET);
		try {
			await server.announce(`unix!${path}`);
		} catch (err) {
			client.close();
			throw err;
		}
		this.userFiles = { server, client };
		this.userSocket = path;
	}

	/**
	 * Mount the run's files, as the user, in `folder`, until unmount() or the end of the run. Throws,
	 * with the reason, when it cannot.
	 */
	async mount(folder: string): Promise<void> {
		if (this.folder)
			throw new Error(this.mounted ? `they are at ${shellPath(this.mounted)} already` : "one mount is under way");
		if (!this.userSocket) throw new Error("this run does not serve them to the user");
		this.folder = mountRun({
			socket: this.userSocket,
			folder,
			project: this.root,
			onLost: (why) => {
				this.folder = undefined;
				this.mounted = undefined;
				this.opts.onNotice?.(`The swarm's files are no longer at ${shellPath(folder)}: ${why}`);
			},
		});
		try {
			await this.folder;
			this.mounted = folder;
		} catch (err) {
			this.folder = undefined;
			throw err;
		}
	}

	/** Take the user's folder of the run's files away, if there is one. */
	async unmount(): Promise<void> {
		const mount = await this.folder?.catch(() => undefined);
		await mount?.unmount();
		this.folder = undefined;
		this.mounted = undefined;
	}

	/** Whether the user posts in this run without the coordinator. */
	get takesUserPosts(): boolean {
		return this.userPostsTaken || this.lead === USER || this.opts.policy.userPosts === "direct";
	}

	/** From now on, this run takes the user's own posts, whatever its policy says. */
	takeUserPosts(): void {
		this.userPostsTaken = true;
	}

	/** What the tasks' files need (board/tasks.ts): how members stand, and what they delivered. */
	private taskSource(): TaskSource {
		return {
			run: this.runId,
			lead: this.lead,
			now: () => this.clock(),
			standing: (id) => this.standing(id),
			outside: this.outside,
			delivered: deliveries({
				team: () =>
					this.commit && !this.noGit ? { root: this.root, branch: this.branch, base: this.commit } : undefined,
				places: () =>
					[...this.members.values()].map((m) => ({
						id: m.plan.id,
						...(m.worktree ? { worktree: m.worktree.path } : {}),
						...(this.noGit ? { folder: m.cwd } : {}),
					})),
			}),
		};
	}

	/**
	 * How a member stands, for its tasks. Between turns it still goes on by itself when a turn is
	 * queued, or will be: to resume one that was cut short, for posts it has not read, or because its
	 * session is starting. Once the model's API has halted it, only a post that names it starts another.
	 * A process that ended between turns only starts again: no turn follows, unless it has posts to read.
	 */
	private standing(id: MemberId): Standing | undefined {
		const m = this.members.get(id);
		if (id === "coordinator" && id === this.lead)
			return {
				told: this.board.cursors.get(id) ?? 0,
				busy: this.coordinatorBusy || this.coordinatorQueued || this.failures.get(id)?.resume !== undefined,
				activity: this.coordinatorActivity(),
			};
		if (!m) return undefined;
		const f = this.failures.get(id);
		const unread = this.board.unreadFor(id).length > 0;
		const goesOn = f?.resume ? f.cut || unread : m.queued || (!f?.halted && (m.state !== "waiting" || unread));
		return {
			told: Math.max(this.board.cursors.get(id) ?? 0, m.toldAt ?? 0),
			busy: m.turnActive || goesOn,
			...(m.over ? { over: m.over } : {}),
			activity: m.activity,
		};
	}

	/**
	 * End the board's log and the tasks (`finished`: by a finish, not a stop), take the run out of the
	 * registry, stop serving the files, remove the socket's folder.
	 */
	private async closeFiles(finished = false): Promise<void> {
		// The reads that wait for a post or a task end first, then the user's folder goes, then the servers.
		await this.files.end(finished);
		this.outside?.end();
		await this.unmount();
		await this.registry?.unregister(this.runId).catch(() => {});
		if (this.userFiles) {
			// The user's reads get their end from the run's server: give it a moment to come through.
			await this.userFiles.server.close(1000);
			this.userFiles.client.close();
			this.userFiles = undefined;
		}
		await this.server.close();
		if (this.serverDir) rmSync(this.serverDir, { recursive: true, force: true });
	}

	/** Start a member's Pi: in a session of its own, or `again` in the one it had. It learns the team from `plan`. */
	private async spawnChild(m: Member, addr: string, again = false, plan = this.plan): Promise<void> {
		const pi = typeof this.opts.pi === "function" ? this.opts.pi(m.plan) : this.opts.pi;
		const args = [
			...pi.args,
			"--mode",
			"rpc",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"-e",
			this.opts.memberExtension,
			"--provider",
			plan.model.provider,
			"--model",
			fullModelId(plan.model),
			"--session-dir",
			m.sessionDir,
			...(again ? ["--continue"] : []),
			"--append-system-prompt",
			// {{finish}} is the run's live rule, timed or not, in every section the controller renders.
			memberSystemPrompt(
				this.prompts,
				{
					...promptVars(plan, m.plan, m.cwd, this.branch, this.noGit, this.root, this.specWriters(plan)),
					...this.finishVars(),
				},
				plan.noCoordinator,
			),
			// Read-only members cannot edit files; their commands run in a scratch checkout.
			...(m.plan.workspace.kind === "readonly" ? ["--exclude-tools", READONLY_EXCLUDED.join(",")] : []),
		];
		const gen = m.generation;
		const scratch = join(this.runDir, "scratch", m.plan.id);
		mkdirSync(scratch, { recursive: true });
		const child = new RpcChild({
			command: pi.command,
			args,
			cwd: m.cwd,
			env: {
				...process.env,
				...this.opts.env,
				SWARMFS_ADDR: addr,
				SWARMFS_MEMBER: m.plan.id,
				// For its contacts: the run it met its teammates in.
				SWARMFS_RUN: this.runId,
				// Its default soul is its role's; its session is its own, and its teammates' are private.
				SWARMFS_ROLE: m.plan.role,
				SWARMFS_SESSION: m.sessionDir,
				SWARMFS_TOOLS: join(this.runDir, "tools.json"),
				// A private temp folder: the member may write there and nowhere else outside its workspace.
				SWARMFS_SCRATCH: scratch,
				// The user's files, of which its workspace has a copy: where it names one there, it is told of its own.
				SWARMFS_PROJECT: this.root,
				TMPDIR: scratch,
				TMP: scratch,
				TEMP: scratch,
				// It has no terminal: git takes the message there is, as after a conflict in a rebase, and asks no editor.
				GIT_EDITOR: "true",
				...this.gitPin(m, scratch),
				...(this.suggestions.on ? { SWARMFS_SUGGEST: "1" } : {}),
				// A verifier's sign-off counts only where its last command ran: it reports that commit.
				...(m.plan.role === "verifier" && !this.noGit ? { SWARMFS_REPORT_HEAD: "1" } : {}),
				// Without git, the state of its own folder there: a sign-off counts only for files it ran on.
				...(m.plan.role === "verifier" && this.noGit ? { SWARMFS_REPORT_FOLDER: "1" } : {}),
			},
			onEvent: (e) => {
				if (m.generation === gen) this.onEvent(m, e);
			},
			onExit: (how, stderr) => {
				// One that is only starting to join is no member yet: whoever asked for it is told (startMember).
				if (m.generation === gen && this.members.get(m.plan.id) === m) this.onExit(m, endedText(how, stderr));
			},
		});
		m.child = child;
		child.start();
		// The tasks of a member that was stopped, or given up on, go on from here.
		if (m.over) {
			m.over = undefined;
			this.emit();
		}
		// A cheap command proves the child is up and its extension loaded.
		await child.send({ type: "get_state" });
		m.state = "waiting";
		m.activity = "ready";
	}

	/**
	 * A member's process is gone. When it was not stopped, it starts again after the next of the policy's
	 * waits, in the same session, like a turn that the model's API cut short (turnFailed).
	 */
	private onExit(m: Member, error: string): void {
		const id = m.plan.id;
		const waiting = this.failures.get(id);
		const cut = m.turnActive || Boolean(waiting?.resume && waiting.cut);
		if (m.turnActive) {
			// What it had read of the board, and its session does not have, it reads again.
			this.board.cursors.set(id, Math.min(this.board.cursors.get(id) ?? 0, m.cursorKept));
		}
		m.turnActive = false;
		m.queued = false;
		this.queue = this.queue.filter((q) => q !== id);
		m.silence.settled(false);
		m.modelWait.answered(this.clock());
		if (m.stopping || this.ended) {
			this.clearFailures(id);
			m.state = "stopped";
			m.activity = "stopped";
		} else {
			m.state = "killed";
			m.activity = failureWords(error).what;
			if (m.replies >= REPLIES_FOR_FRESH_WAITS) this.clearFailures(id);
			m.replies = 0;
			this.turnFailed(id, error, cut);
			this.wakeOnceIdle();
		}
		this.pump();
		this.emit();
	}

	/**
	 * Start a member's process again, which ended by itself, in the same session: it keeps its context.
	 * When a turn of its was cut short, or posts wait for it, a turn follows, behind the turn limit and
	 * the budget like any other. When it ends again before that, onExit has said what comes next.
	 */
	private async startAgain(m: Member, r: Resume): Promise<void> {
		const id = m.plan.id;
		m.queued = true;
		m.state = "starting";
		m.activity = "process ended · starting again";
		this.emit();
		const up = this.spawnChild(m, this.addr, true);
		const child = m.child!;
		try {
			await up;
		} catch {
			// One that runs and does not answer is ended, and so comes back like one that ended by itself.
			if (!child.exited) await child.stop(3000);
			return;
		}
		const f = this.failures.get(id);
		if (m.child !== child || child.exited || m.stopping || f?.resume !== r) return;
		if (f.cut) {
			m.activity = resumeActivity(r);
			this.queue.push(id);
		} else {
			m.queued = false;
			f.resume = undefined;
			if (this.board.unreadFor(id).length) this.wake(id);
			this.wakeOnceIdle();
		}
		this.pump();
		this.emit();
	}

	// ── Board traffic ────────────────────────────────────────────────────────

	/** Throws unless `author` may post in this run: a member, or the user, if the run takes the user's posts. */
	private mayPost(author: string): void {
		if (author === NONE)
			throw new Error(
				"permission denied: authenticate first. Only a member, or the user, that authenticated with its key may post or use its ctl.",
			);
		if (author === "user") {
			if (!this.takesUserPosts)
				throw new Error(
					"permission denied: this run takes your posts through the coordinator. Set userPosts to direct to post as you.",
				);
		} else if (!this.members.has(author)) throw new Error(`@${author} is not a member of this swarm`);
	}

	/** Why a post not written to its end yet would be refused (board/files.ts check). */
	private checkPost(author: string, draft: BoardDraft): void {
		this.mayPost(author);
		if (author !== "user") this.board.checkLimits(author, this.board.wordsOf(author, draft));
		this.board.addressed(author, draft);
	}

	private handle: BoardHandler = async (member, req) => {
		if (member === "user") return this.userRequest(req);
		this.mayPost(member);
		const m = this.members.get(member)!;
		if (req.op === "post") {
			this.board.checkRules(member, this.board.wordsOf(member, req.draft));
			const entry = this.board.postSync(member, req.draft);
			m.posts++;
			// From a member's session (not a test's or the controller's post): the sign-off counts only
			// if the member's last command ended at the commit its checkout is at now.
			const rec = this.checkedAt.get(entry.seq);
			if (rec) rec.tested = rec.at !== undefined && req.tested === rec.at;
			// Without git: the workers' files were in its folder, unchanged, all through its last command.
			const cov = this.covered.get(entry.seq);
			if (cov) {
				const ran = req.ran;
				cov.tested =
					ran !== undefined && [...cov.team].every(([rel, fp]) => ran.before[rel] === fp && ran.after[rel] === fp);
			}
			const note = [await this.signOffNote(entry), this.noteOn(entry.seq)].filter(Boolean).join("\n\n");
			return note ? { entry, note } : { entry };
		}
		if (req.op === "read") {
			m.reads++;
			const since = req.since ?? this.board.cursors.get(member) ?? 0;
			const page = this.board.readSync(since, member, req.limit);
			const note = page.entries.length
				? await this.behindNote(m)
				: "Nothing new. Do not poll the board: once your work is posted, call swarm_wait, and a mention wakes you.";
			return note ? { page, note } : { page };
		}
		// park: if a mention landed after the member last read, hand it over instead of parking. It
		// is a wake within the turn: a read-only member's checkout follows the team branch, as on a wake.
		const unread = this.board.unreadFor(member);
		if (unread.length) {
			const entries = this.board.entries.filter((e) => unread.includes(e.seq));
			this.board.markRead(member, unread.at(-1)!);
			const note = this.checkoutNote(await this.followTeam(m, `wait-${m.wakes}-`));
			return note ? { parked: false, unread: entries, note } : { parked: false, unread: entries };
		}
		m.activity = req.reason ? `parked · ${req.reason}` : "parked until an @mention";
		return { parked: true, unread: [] };
	};

	/** The user's request through the files: a post signed with the user's key, if the run takes the user's posts. */
	private async userRequest(req: BoardRequest): Promise<BoardReply> {
		if (req.op !== "post") throw new Error("permission denied: the user has no ctl; read the board's files instead.");
		this.mayPost("user");
		const entry = this.board.postSync("user", await this.withCard(req.draft));
		const note = this.noteOn(entry.seq);
		return note ? { entry, note } : { entry };
	}

	/** A post that is made in this process, the coordinator's or the user's, with the signed card of the agent it introduces. */
	withCard<T extends Pick<BoardDraft, "introduces">>(draft: T): Promise<T> {
		return withCard(draft, (id) => this.files.signed(id));
	}

	/** What the author of a post is to know about it: that it waits in the mailbox of an agent that is not up. */
	noteOn(seq: number): string | undefined {
		return this.outside?.note(seq);
	}

	private onPost(e: BoardEntry): void {
		if (e.introduces && this.lead !== USER) this.introduceToCoordinator(e);
		const author = this.members.get(e.from);
		// A sign-off in subfolder mode speaks for the folders as they are now (later edits undo it), and
		// only if the verifier's folder holds the workers' files as they are.
		const report = author?.plan.role === "verifier" && e.kind === "result" && e.to.includes(this.lead);
		if (report && this.noGit && author) {
			const team = this.teamFiles();
			const gap = this.coverage(author.plan.id, team);
			this.covered.set(e.seq, {
				state: this.workersState(),
				team: new Map([...team].map(([rel, versions]) => [rel, [...versions.keys()][0]!])),
				tested: true,
				...(gap ? { gap } : {}),
			});
		}
		// Read now, before anything else runs: the checkout the sign-off was made in.
		else if (report && author) this.checkedAt.set(e.seq, { at: headSync(author.cwd), tested: true });
		if (author || this.outside?.guests.has(e.from)) {
			this.coordinatorStreak.posts = 0;
			this.coordinatorStreak.refused = 0;
			if (e.to.includes(USER)) this.opts.onUserPost?.(e);
		}
		if (author) {
			author.lastProgressAt = e.ts;
			author.modelWait.reset(e.ts);
			author.lastPost = e.seq;
			author.lastPostAt = e.ts;
			if (this.stall?.member === e.from) this.clearStall();
		}
		for (const id of e.wake ?? e.to) {
			// A turn waiting to resume waits no longer for a post of the user's.
			if (e.from === "user" && this.failures.get(id)?.resume) this.resumeDue(id);
			else if (id === "coordinator") this.wakeCoordinator();
			else this.wake(id);
		}
		this.emit();
	}

	/**
	 * A mention of the coordinator: a coordinator wake is queued behind the same turn limit and
	 * budget as member wakes. Posts that arrive while the user's session is mid-turn stay unread
	 * until that turn ends and a new one is admitted, so a turn that finishes the run leaves them
	 * undelivered, and no turn starts outside the limits.
	 */
	private wakeCoordinator(): void {
		if (this.phase === "stopped" || this.phase === "done" || this.stuckEnd) return;
		if (!this.board.unreadFor("coordinator").length) return;
		if (this.coordinatorQueued) return;
		// A failed turn waits to resume: the resume brings these posts too.
		if (this.failures.get("coordinator")?.resume) return;
		this.coordinatorQueued = true;
		this.queue.push("coordinator");
		this.pump();
	}

	/** Hand the coordinator its unread posts; with `resumed`, the note of a resume, even with none. */
	private deliverToCoordinator(triggerTurn: boolean, resumed?: string): void {
		const unread = this.board.unreadFor("coordinator");
		if (!unread.length && !resumed) return;
		const entries = this.board.entries.filter((e) => unread.includes(e.seq));
		if (unread.length) this.board.markRead("coordinator", unread.at(-1)!);
		this.opts.onCoordinatorMention?.(entries, resumed ? { triggerTurn, resumed } : { triggerTurn });
	}

	/**
	 * The user's session started or settled a turn. Its turns count toward maxActiveTurns; call this
	 * before start() if the session is already mid-turn (it is, when swarm_plan starts the swarm).
	 * `failed` is the model API error a settled turn ended with, when Pi's own retries did not get
	 * past it: the turn is resumed later, with its posts (see coordinatorEnded).
	 */
	setCoordinatorBusy(busy: boolean, failed?: string): void {
		if (this.results) {
			// The run is over: the turn that was in flight at the end has settled (or a new one began).
			this.coordinatorFinal ??= this.coordinator();
			this.coordinatorBusy = busy;
			return;
		}
		const starts = busy && !this.coordinatorBusy;
		this.coordinatorBusy = busy;
		// A wake queued for the coordinator waits for this turn to end (pump skips it while busy).
		if (busy) {
			this.coordinatorTurn++;
			if (starts) this.coordinatorStarts();
		} else {
			this.coordinatorEnded(failed);
			this.pump();
			this.endIfBudgetHeld();
		}
		this.emit();
	}

	/**
	 * A coordinator turn the session started itself (the user's input, say): it reads the board from
	 * here, and it takes the place of a pending resume, whose posts wait for it to end.
	 */
	private coordinatorStarts(): void {
		this.coordinatorCursor = this.board.cursors.get("coordinator") ?? 0;
		const f = this.failures.get("coordinator");
		if (f?.resume) {
			clearTimeout(f.resume.timer);
			f.resume = undefined;
		}
	}

	/**
	 * The coordinator's turn ended. When the model's API cut it short, the posts it was handed or read
	 * are unread again, and no wake goes before its resume, which brings them with any that came since.
	 * Otherwise posts a failed turn gave back are delivered now (a new post would wake it anyway).
	 */
	private coordinatorEnded(failed: string | undefined): void {
		if (!failed) {
			this.clearFailures("coordinator");
			this.wakeCoordinator();
			return;
		}
		if (this.coordinatorCursor < (this.board.cursors.get("coordinator") ?? 0))
			this.board.cursors.set("coordinator", this.coordinatorCursor);
		this.coordinatorQueued = false;
		this.queue = this.queue.filter((q) => q !== "coordinator");
		this.turnFailed("coordinator", failed);
	}

	/** The coordinator's usage in this run: its session totals when known, else the reported responses. */
	private coordinator(): Usage {
		return this.coordinatorFinal ?? this.opts.coordinatorUsage?.() ?? this.coordinatorUsage;
	}

	/**
	 * Usage of a completed coordinator response. With `coordinatorUsage` set, its totals replace the
	 * running sum; either way results.json is rewritten if the run already ended, as long as the
	 * coordinator turn in flight at the end has not settled.
	 */
	recordCoordinatorUsage(delta: Usage): void {
		if (this.coordinatorFinal) return;
		this.coordinatorUsage = addUsage(this.coordinatorUsage, delta);
		if (this.results) {
			this.results.members.coordinator = { ...this.results.members.coordinator!, ...this.coordinator() };
			this.results.totals = totals(
				Object.values(this.results.members).map((u) => ({ usage: u }) as unknown as MemberView),
			);
			this.board.writeJson("results.json", this.results);
		}
		this.emit();
	}

	/** Post as the coordinator (the user's session). */
	/** A post by the coordinator (the user's session), under the same board rules as members. */
	post(draft: Parameters<LocalBoard["postSync"]>[1]): BoardEntry {
		this.board.checkRules("coordinator", draft.text ?? "");
		const entry = this.board.postSync("coordinator", draft);
		this.coordinatorPosts++;
		return entry;
	}

	/**
	 * The coordinator's whois (contacts.ts): who `name` is in the run, what the coordinator's contacts
	 * say about it, and, for a name not in the run, the cards the host's registry has for it.
	 */
	whois(name: string): string {
		const id = name.trim().replace(/^@/, "");
		const here = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) ? this.files.contact(id) : undefined;
		const pubkey = here ? this.pubkeys.get(id) : undefined;
		return whoisText(
			id,
			here ? { text: here, ...(pubkey ? { pubkey } : {}) } : undefined,
			asNow(this.coordinatorContacts, this.env),
			here ? [] : registryCards(this.registry, id),
			loadContacts("coordinator", this.env),
		);
	}

	/** Whom a post introduces to the coordinator goes in its contacts, as a member's own process does it. */
	private introduceToCoordinator(e: BoardEntry): void {
		try {
			const who = introducedTo("coordinator", e, e.ref ? this.board.entries[e.ref - 1] : undefined);
			if (who) keepIntroduced("coordinator", [who], this.env);
		} catch {
			// The coordinator works without its contacts, as from the start.
		}
	}

	/** The coordinator's whois for a skill (asking.ts). */
	whoCan(skill: string): string {
		return skillText(skill, this.files.agents(), "coordinator");
	}

	/**
	 * The coordinator's placeholder values, with the run's live finish rule. A section for the whole run
	 * (keep-going, time-warning, final) has them too, with the `minutes` left, and in a run without a
	 * coordinator the user is in its place.
	 */
	private runVars(minutes?: number): Vars {
		const pm = this.plan.members.find((m) => m.role === "coordinator") ?? {
			id: this.lead,
			role: "coordinator" as const,
			workspace: { kind: "session" as const },
			brief: "",
		};
		const root = this.root || this.opts.cwd;
		return {
			...promptVars(this.plan, pm, root, this.branch, this.noGit, this.root, this.specWriters()),
			...this.finishVars(),
			...(minutes !== undefined ? { minutes: Math.max(0, Math.round(minutes)) } : {}),
		};
	}

	/**
	 * The coordinator's prompt for the user's session: SWARM.md's team and board, then the run's finish
	 * rule ({{finish}}), which no longer has a role section to ride in. Its soul comes apart.
	 */
	coordinatorPrompt(): string {
		return [memberSystemPrompt(this.prompts, this.runVars()), this.finishRule()].filter(Boolean).join("\n\n");
	}

	/**
	 * SWARM.md's `wake: coordinator`, sent with the board posts that wake the coordinator: the finish
	 * rule and the next action. Empty when a project switches the section off.
	 */
	coordinatorWake(): string {
		return section(this.prompts, "wake: coordinator", this.runVars()) ?? "";
	}

	/** Milliseconds left in a timed run; undefined without a time limit or before it starts. */
	timeLeftMs(): number | undefined {
		return this.deadline === undefined ? undefined : Math.max(0, this.deadline - this.mono());
	}

	/** A timed run's time left and finish window; undefined without a time limit or in the final round. */
	private timed(): { leftMs: number; warnMinutes: number } | undefined {
		const leftMs = this.timeLeftMs();
		return leftMs === undefined || this.ending ? undefined : { leftMs, warnMinutes: this.opts.policy.warnMinutes };
	}

	/** The coordinator's rule for swarm_finish right now, with the time left in a timed run. */
	finishRule(): string {
		const leftMs = this.timeLeftMs();
		return finishRule(
			this.verifiers(),
			this.noGit ? undefined : this.branch,
			leftMs === undefined ? undefined : { leftMs, warnMinutes: this.opts.policy.warnMinutes },
		);
	}

	/** {{finish}}, {{finish_now}} and who checks the work ({{verifier}}) for the run right now. */
	private finishVars(): Vars {
		const verifier = this.verifiers()[0] ?? this.lead;
		if (this.lead === USER) return { verifier, ...ENDS_ITSELF };
		return { verifier, finish: this.finishRule(), finish_now: finishNow(this.timed()) };
	}

	/**
	 * The verifiers whose sign-off a finish needs: each one that is running, since one may join while
	 * the run is going, beside the first or in its place. When none is, the plan's first: what it signed
	 * off before it went still counts.
	 */
	private verifiers(): MemberId[] {
		const all = this.plan.members.filter((m) => m.role === "verifier").map((m) => m.id);
		const up = all.filter((id) => this.runs(this.members.get(id)));
		return up.length ? up : all.slice(0, 1);
	}

	/**
	 * The final round: post the SWARM.md final section to every member and the coordinator and stop
	 * nudging. The caller waits for the turns to settle, then stops the run. It is everyone's last
	 * chance to land their work, so agents that were not being resumed any more get a fresh start:
	 * a turn the model's API cuts short now resumes, if its wait ends before the grace period does.
	 */
	finalRound(): BoardEntry | undefined {
		this.ending = true;
		void this.suggestions.end("the run's time is up");
		for (const [id, f] of [...this.failures]) if (!f.resume) this.failures.delete(id);
		const text = section(this.prompts, "final", this.runVars());
		if (!text) return undefined;
		const to = this.board.roster.filter((id) => id !== "monitor");
		return this.board.postSync("system", { kind: "system", to, text });
	}

	/**
	 * True when no member is mid-turn or queued, the coordinator is idle, no turn the model's API cut
	 * short waits to resume, and no agent is joining the run.
	 */
	idle(): boolean {
		return (
			!this.coordinatorBusy &&
			!this.suggestions.joining.length &&
			!this.coordinatorQueued &&
			this.queue.length === 0 &&
			[...this.members.values()].every((m) => !m.turnActive && !m.queued) &&
			!this.resuming().length
		);
	}

	// ── Wakes and turns ──────────────────────────────────────────────────────

	/** Queue one wake. Repeated mentions while queued or mid-turn collapse into this one. */
	wake(id: MemberId): void {
		const m = this.members.get(id);
		if (!m?.child || m.stopping || this.phase === "stopped" || this.phase === "done") return;
		// A run ending because it cannot go on: its explanation names members, but wakes no one.
		if (this.stuckEnd || this.ended) return;
		if (m.turnActive || m.queued) return;
		// A failed turn waits to resume: the resume brings the new posts too.
		if (this.failures.get(id)?.resume) return;
		if (m.child.exited) {
			// Its process ended, and nothing starts it again by itself any more: this is one more try.
			const f: Failures = this.failures.get(id) ?? { count: 0, error: ENDED, cut: false };
			this.failures.set(id, f);
			f.resume = { error: f.error, attempt: 1, of: 0, waitMs: 0, at: this.clock() };
			this.resumeDue(id);
			return;
		}
		m.queued = true;
		m.activity = `woken · starts ${FREE_TURN}`;
		this.queue.push(id);
		this.pump();
	}

	private activeTurns(): number {
		let n = this.coordinatorBusy ? 1 : 0;
		for (const m of this.members.values()) if (m.turnActive) n++;
		return n;
	}

	spent(): number {
		return (
			totals([...this.members.values()].map((m) => ({ usage: m.usage }) as MemberView)).costUsd +
			this.coordinator().costUsd
		);
	}

	/** Stop dispatching before the cap: keep room for every turn in flight plus the next one. */
	private budgetAllows(turns = this.activeTurns() + 1): boolean {
		const cap = this.opts.policy.budgetUsd;
		if (!cap) return true;
		const p = this.plan.model.price;
		const reserve = Math.max(this.maxTurnCost, (20_000 * p.input + 2_000 * p.output) / 1e6);
		return this.spent() + reserve * turns < cap;
	}

	/**
	 * Why no member can take another turn, or undefined while one can: none is mid-turn, and the
	 * budget has no room for even one more turn, or (with `gone`) no worker or verifier is running.
	 */
	private cannotGoOn(gone = true): string | undefined {
		if (this.ended || this.phase === "planned") return undefined;
		const ms = [...this.members.values()];
		if (ms.some((m) => m.turnActive)) return undefined;
		if (!this.budgetAllows(1)) {
			const cap = this.opts.policy.budgetUsd ?? 0;
			return `the budget is spent ($${this.spent().toFixed(3)} of $${cap.toFixed(2)}), so no member can be woken`;
		}
		// Unless a new agent may still come: one is joining, or the user has yet to say.
		if (gone && !this.suggestions.pending && !ms.some((m) => this.runs(m)))
			return "no worker or verifier is running any more, so no one can be woken";
		return undefined;
	}

	/** Whether a member's process runs, or ended and starts again by itself. */
	private runs(m: Member | undefined): boolean {
		return Boolean(m?.child && !m.stopping && (!m.child.exited || this.failures.get(m.plan.id)?.resume));
	}

	/** What members have done so far: their last post, and their work. */
	private async progress(): Promise<string> {
		const posted = Math.max(0, ...[...this.members.values()].map((m) => m.lastPost ?? 0));
		return `${posted}:${await this.workState()}`;
	}

	/** Which work there is: the team branch's head, or the state of the workers' files. */
	private async workState(): Promise<string | undefined> {
		return this.noGit ? this.workersState() : this.teamHead();
	}

	/**
	 * True when nothing is left to happen on its own: no turn in progress or queued (the coordinator's
	 * included), no post waiting for a member or the coordinator to read it (the monitor retries those
	 * wakes, but not those of a member that is not resumed any more), no wake promised for when
	 * members stop, and no new agent for the user to decide on.
	 */
	private settled(): boolean {
		if (!this.idle() || this.wakeWhenIdle || this.suggestions.pending) return false;
		if (this.board.unreadFor("coordinator").length) return false;
		return [...this.members.values()].every(
			(m) =>
				!this.runs(m) || this.failures.get(m.plan.id)?.halted !== undefined || !this.board.unreadFor(m.plan.id).length,
		);
	}

	/**
	 * A run is stuck when swarm_finish was refused and then everyone stopped, with no wake pending:
	 * nobody will act again on their own. The monitor checks on each of its rounds (every 30 s by
	 * default), which leaves a turn that has just ended time for what follows it. Wake whoever can unblock it, with what the finish lacked:
	 * the coordinator when members have changed something since the refusal (so it can try again),
	 * otherwise the members the refusal names. At most STUCK_WAKES wakes in a run, never the same one
	 * twice with nothing changed in between; after that the run ends as one that cannot go on.
	 */
	private async checkStuck(): Promise<void> {
		const refused = this.stuck;
		if (!refused || this.checkingStuck || this.ended || this.finishing || !this.settled()) return;
		if (this.phase !== "running" && this.phase !== "stalled") return;
		this.checkingStuck = true;
		try {
			const progress = await this.progress();
			if (this.stuck !== refused || this.ended || this.finishing || !this.settled()) return;
			const running = (id: MemberId) => id === "coordinator" || this.runs(this.members.get(id));
			const named = [...new Set(refused.gaps.flatMap((g) => g.who))].filter(running);
			const changed = progress !== refused.progress;
			const who = changed || !named.length ? ["coordinator"] : named;
			const last = this.stuckWakes.at(-1);
			const again = last && last.progress === progress && last.who.join() === who.join();
			// The reasons name members; without the @, the post wakes only those it is for.
			const lacked = refused.gaps.map((g) => `- ${g.text.replace(/@([\w-]+)/g, "$1")}`).join("\n");
			if (again || this.stuckWakes.length >= STUCK_WAKES) {
				const woken = this.stuckWakes.map((w) => names(w.who)).join(", then ");
				await this.endStuck(
					`swarm_finish was refused, then every member stopped with nothing left to wake them${woken ? `, and waking ${woken} with the reason changed nothing that lets it finish` : ""}`,
				);
				return;
			}
			this.stuckWakes.push({ who, progress });
			const text = changed
				? `@coordinator every member has stopped since swarm_finish was refused for:\n${lacked}\n\nMembers have posted or changed files since. If the verifier has now signed off on the latest work, call swarm_finish; otherwise @mention who must act. Nothing else will wake anyone.`
				: `${names(who)} swarm_finish was refused, and every member has stopped, so the run is stuck until you act. It lacked:\n${lacked}\n\n${who[0] === "coordinator" ? "@mention the members who must act on it now." : "Do what it needs now, then post what you did and mention the coordinator."}`;
			this.board.postSync("system", { kind: "system", to: who, text });
		} finally {
			this.checkingStuck = false;
		}
	}

	/**
	 * A run without a coordinator ends by itself, since nobody calls swarm_finish: on the round of the
	 * monitor that finds no one at work and nothing missing. When something is, whoever can do it is woken
	 * with what it is, at most STUCK_WAKES times for the same thing with the same work, and not again when
	 * nothing came of it. After that the run ends as one that cannot go on. While it waits for the user, or
	 * for an agent outside it, it only says so, once. With `timeUp` it ends now, whatever is missing.
	 */
	private async endWhenDone(timeUp = false): Promise<void> {
		const over = () => this.ended || this.stuckEnd || !(timeUp || this.settled());
		if (this.checkingStuck || over()) return;
		this.checkingStuck = true;
		try {
			const since = `${this.lastPostBy(USER)?.seq ?? 0}:${await this.workState()}`;
			const gaps = await this.endGaps();
			if (over()) return;
			if (!gaps.length) return this.endItself("done", this.resultsText());
			if (this.pressed.since !== since) this.pressed = { since, for: new Map() };
			const pressed = this.pressed.for;
			const lacking = (some: Unmet[]) => some.map((g) => `- ${g.text.replace(/@([\w-]+)/g, "$1")}`).join("\n");
			if (timeUp) return this.endItself("stopped", `Time limit reached, and this is missing:\n${lacking(gaps)}`);
			const said = (g: Unmet) => Math.max(...g.who.map((id) => this.members.get(id)?.lastPost ?? 0));
			const again = (g: Unmet) => {
				const last = pressed.get(g.text);
				return last !== undefined && (last.times >= STUCK_WAKES || last.said === said(g));
			};
			const running = (id: MemberId) => this.runs(this.members.get(id));
			const now = gaps.filter((g) => g.who.some(running) && !again(g));
			if (now.length) {
				for (const g of now) pressed.set(g.text, { times: (pressed.get(g.text)?.times ?? 0) + 1, said: said(g) });
				const who = [...new Set(now.flatMap((g) => g.who))].filter(running);
				const text = `${names(who)} nobody is at work, and the run does not end while this is missing:\n${lacking(now)}\n\nDo your part of it now. Nothing else will wake anyone.`;
				this.board.postSync("system", { kind: "system", to: who, text });
				return;
			}
			const outside = gaps.filter((g) => !g.who.length);
			if (!outside.length) {
				await this.endStuck(
					this.cannotGoOn() ?? "every member has stopped, and waking them did not bring what is missing",
				);
				return;
			}
			const text = `Nobody is at work: the run waits.\n${lacking(outside)}\n\nWrite to an agent by its name, as in @${this.plan.members.find(isChildRole)?.id} …, or end the run with /swarm stop.`;
			if (text === this.waitsFor) return;
			this.waitsFor = text;
			this.board.postSync("system", { kind: "system", to: [USER], toOnly: true, text });
			this.opts.onNotice?.(text);
		} finally {
			this.checkingStuck = false;
		}
	}

	/**
	 * What a run without a coordinator lacks before it ends, and who can do it: no one, when it has to
	 * come from outside the run. First the answers that members wait for and a result for each task that
	 * was given out; once it has those, what any finish needs.
	 */
	private async endGaps(): Promise<Unmet[]> {
		const up = this.plan.members.filter((m) => isChildRole(m) && this.runs(this.members.get(m.id)));
		const questions = up.flatMap((m) => this.openQuestion(m.id) ?? []);
		const gaps: Unmet[] = questions.map((q) => ({
			text: `@${q.from} waits for the user's answer to #${q.seq}.`,
			who: [],
		}));
		// What a verifier was asked for is its sign-off, which any finish needs.
		const verifies = (id: string) => this.plan.members.some((m) => m.id === id && m.role === "verifier");
		const open = this.files.unfinished().filter((t) => t.refusal || !verifies(t.id));
		for (const { n, id, from, state, outside, refusal } of open) {
			if (questions.some((q) => q.from === id)) continue;
			const asker = from === USER ? [] : [from];
			if (refusal)
				gaps.push({
					text: `@${id} refused #${n} in #${refusal}, and ${from === USER ? "the user" : `@${from}`} has not answered it, with a corrected brief to @${id} with ref ${refusal}, or by saying there that it is dropped.`,
					who: asker,
				});
			else if (outside)
				gaps.push({
					text: `#${n} is with @${id}, an agent outside this run, and has no result.`,
					who: state === "failed" ? asker : [],
				});
			else if (state !== "failed")
				gaps.push({
					text: `#${n} has no result: @${id} goes on with it, or posts what came of it with kind result and ref ${n}.`,
					who: [id],
				});
			else {
				// Not to a verifier, whose checkout is not one to work in.
				const others = up.filter((m) => m.id !== id && m.role === "worker");
				const next = others.find((m) => !open.some((x) => x.id === m.id)) ?? others[0];
				gaps.push({
					text: `@${id} is not running any more, and #${n} has no result${next ? `: @${next.id} takes it on, and posts what came of it with kind result and ref ${n}` : ""}.`,
					who: [next?.id ?? id],
				});
			}
		}
		return gaps.length ? gaps : this.finishGaps(0);
	}

	/** The question to the user that member `id` ended on, while it has no answer. */
	private openQuestion(id: MemberId): BoardEntry | undefined {
		const last = this.lastPostBy(id);
		if (last?.kind !== "message" || !last.to.includes(USER) || !/[?？]/.test(last.text)) return undefined;
		const answers = (e: BoardEntry) => e.from === USER && e.seq > last.seq && (!e.to.length || e.to.includes(id));
		return this.board.entries.some(answers) ? undefined : last;
	}

	/** How a run without a coordinator ended, for the user: what came of each task, and where the work is. */
	private resultsText(): string {
		const line = (text: string) => {
			const first = text
				.trim()
				.split(/\n\s*\n/)[0]!
				.replace(/\s+/g, " ");
			return first.length > 300 ? `${first.slice(0, 299)}…` : first;
		};
		const some = (kind: "shared" | "worktree") => this.plan.members.some((m) => m.workspace.kind === kind);
		const where = this.noGit
			? [`The files are in swarm-output/${this.runId}/.`]
			: [
					...(some("shared") ? [`The work is in your checkout, ${this.root}.`] : []),
					...(some("worktree") && this.commit
						? [`The work is on \`${this.branch}\`. To merge it: \`git merge ${this.branch}\``]
						: []),
				];
		const came = this.files.results().map(({ n, id, text }) => `- @${id}, #${n}: ${line(text)}`);
		return [...came, "", ...where].join("\n");
	}

	/** The coordinator is idle and the budget holds every member: nothing can happen, so end the run. */
	private endIfBudgetHeld(): void {
		if (this.coordinatorBusy) return;
		const why = this.cannotGoOn(false);
		if (why) void this.endStuck(why);
	}

	/**
	 * End a run that cannot go on (cannotGoOn, or finishes refused with no progress), once: stop it
	 * and say in plain words why, what is still missing for a finish, the budget left and what the
	 * user can do. The text goes on the board, to the user, and back to the coordinator's tool call.
	 */
	private endStuck(why: string): Promise<string> {
		this.stuckEnd ??= (async () => {
			const missing = await this.missing();
			const cap = this.opts.policy.budgetUsd;
			const spent = this.spent();
			const head = this.noGit ? undefined : await this.teamHead();
			const work = this.noGit
				? `the members' folders are copied into swarm-output/${this.runId}/`
				: `the team branch \`${this.branch}\`${head ? ` (at ${head.slice(0, 7)})` : ""} and the members' branches are kept`;
			const next = [
				...(cap && !this.budgetAllows(1) ? ["raise budgetUsd in .pi/swarm.json and start a new run"] : []),
				missing.length
					? "check the work yourself (run its tests and the program) before you merge it"
					: "merge it: nothing was missing for a finish",
			];
			const text = [
				`The swarm stopped because it cannot go on: ${why}.`,
				missing.length ? `Still missing for a finish:\n${missing.map((u) => `- ${u}`).join("\n")}` : "",
				cap
					? `Spent $${spent.toFixed(3)} of the $${cap.toFixed(2)} budget ($${Math.max(0, cap - spent).toFixed(3)} left).`
					: `Spent $${spent.toFixed(3)}.`,
				`The work is not lost: ${work}. You can ${next.join(", or ")}.`,
			]
				.filter(Boolean)
				.join("\n\n");
			this.board.postSync("system", { kind: "system", to: [], text });
			this.stuckDetails = {
				reason: why,
				missing,
				spentUsd: Math.round(spent * 1e6) / 1e6,
				...(cap ? { budgetUsd: cap } : {}),
				explanation: text,
			};
			const results = await this.stop(`Stopped: ${why}.`);
			if (this.lead === USER) this.opts.onEnd?.({ ...results, summary: text });
			else this.opts.onNotice?.(text);
			return text;
		})();
		return this.stuckEnd;
	}

	/** What a finish needs that the run does not have yet, without waiting for turns to settle. */
	private async missing(): Promise<string[]> {
		const gaps = this.lead === USER ? await this.endGaps() : await this.finishGaps(0);
		return gaps.map((g) => g.text).filter((text) => !text.includes("still working"));
	}

	/**
	 * After each attempt by the coordinator to post, sent (`failed` undefined) or refused by the
	 * board's rules (`failed` is why): when the run cannot go on, end it; when the coordinator can
	 * post no more in this run, or has tried COORDINATOR_POSTS_PER_TURN times in this turn with no
	 * member posting, end its turn. Undefined when it may go on.
	 */
	async afterCoordinatorPost(failed?: string): Promise<{ note: string; endTurn: true } | undefined> {
		if (this.stuckEnd) return { note: stuckNote(await this.stuckEnd), endTurn: true };
		const why = this.cannotGoOn();
		if (why) return { note: stuckNote(await this.endStuck(why)), endTurn: true };
		if (this.ended) return undefined;
		if (this.coordinatorStreak.turn !== this.coordinatorTurn)
			this.coordinatorStreak = { turn: this.coordinatorTurn, posts: 0, refused: 0 };
		const streak = this.coordinatorStreak;
		const n = ++streak.posts;
		if (failed) streak.refused++;
		if (failed && this.board.postsLeft("coordinator") === 0)
			return {
				note: "You have used all of your posts for this run, so posting again cannot help. Your turn ends here. Members' posts still wake you: call swarm_finish once the verifier has signed off on the latest work.",
				endTurn: true,
			};
		if (n < COORDINATOR_POSTS_PER_TURN) return undefined;
		const refused = streak.refused ? ` (${streak.refused} of them refused by the board)` : "";
		return {
			note: `That is ${n} posts in this turn${refused} with no reply from a member: members read them only once your turn ends, and their replies wake you then. Your turn ends here.`,
			endTurn: true,
		};
	}

	private pump(): void {
		// The coordinator's wake waits while its session is mid-turn: it keeps its place in the queue.
		const waiting = this.coordinatorBusy && this.queue.includes("coordinator");
		if (waiting) this.queue = this.queue.filter((q) => q !== "coordinator");
		try {
			this.admit();
		} finally {
			if (waiting) this.queue.unshift("coordinator");
		}
	}

	private admit(): void {
		while (this.queue.length && this.activeTurns() < this.opts.policy.maxActiveTurns) {
			if (!this.budgetAllows()) {
				if (!this.budgetNoticed) {
					this.budgetNoticed = true;
					const cap = this.opts.policy.budgetUsd ?? 0;
					this.board.postSync("system", {
						kind: "system",
						text: `budget: $${this.spent().toFixed(3)} spent of $${cap.toFixed(2)}; no new turns will start. ${this.queue.length} wake(s) held.`,
					});
					this.opts.onNotice?.(
						`Swarm budget reached ($${this.spent().toFixed(3)} of $${cap.toFixed(2)}); wakes are held.`,
					);
				}
				this.endIfBudgetHeld();
				return;
			}
			const id = this.queue.shift()!;
			if (id === "coordinator") {
				this.coordinatorQueued = false;
				const resumed = this.takeResume("coordinator");
				if (!resumed && !this.board.unreadFor("coordinator").length) continue;
				// Reserve the slot now; the session reports the turn's end with setCoordinatorBusy(false).
				this.coordinatorBusy = true;
				this.coordinatorCursor = this.board.cursors.get("coordinator") ?? 0;
				this.deliverToCoordinator(true, resumed);
				continue;
			}
			const m = this.members.get(id);
			if (!m) continue;
			m.queued = false;
			if (!m.child || m.child.exited || m.stopping) continue;
			void this.startTurn(m);
		}
	}

	/** What a wake tells a member; a resume (`resumed`, its note) names only posts it has not read. */
	private wakeMessage(m: Member, latest?: Followed, resumed?: string): string {
		const unread = this.board.unreadFor(m.plan.id);
		const which = unread.length ? `#${unread.join(", #")}` : "the board";
		const posts = !resumed || unread.length ? `New posts for you on the swarm board: ${which}.` : undefined;
		const wake = section(this.prompts, "wake", {
			...promptVars(this.plan, m.plan, m.cwd, this.branch, this.noGit, this.root, this.specWriters()),
			...this.finishVars(),
		});
		return [resumed, posts, this.checkoutNote(latest), wake].filter(Boolean).join("\n\n");
	}

	/** Where a read-only member's checkout is after following the team branch, and what was kept. */
	private checkoutNote(latest: Followed | undefined): string | undefined {
		if (!latest) return undefined;
		const sha = latest.head.slice(0, 7);
		const at = this.nothingLanded(latest.head)
			? `Your checkout is at ${sha}, where this run started: no one has landed a commit on \`${this.branch}\` yet, so there is nothing to check or to sign off. Do what your posts ask that does not need one, then call swarm_wait: a handoff wakes you.`
			: latest.failed
				? `Your checkout could not be moved to ${sha}, the latest commit of \`${this.branch}\` (${latest.failed}); it is still at ${latest.at?.slice(0, 7) ?? "its last commit"}. Run git checkout --detach ${this.branch} there, then the committed tests as they are and the program on a real input; a sign-off must name ${sha}.`
				: `Your checkout is now at ${sha}, the latest commit of \`${this.branch}\`. Run the committed tests there as they are, and the program on a real input; a sign-off must name ${sha}.`;
		const kept =
			latest.kept.length && latest.keptIn
				? `Before moving it, the files you changed there and your files at paths that commit now tracks were put in ${latest.keptIn}: ${latest.kept.slice(0, 5).join(", ")}${latest.kept.length > 5 ? ` and ${latest.kept.length - 5} more` : ""}.`
				: undefined;
		return [at, kept].filter(Boolean).join("\n\n");
	}

	/** The team branch's latest commit, or undefined without one. */
	private teamHead(): Promise<string | undefined> {
		return git(this.root, "rev-parse", "--verify", "-q", `${this.branch}^{commit}`).catch(() => undefined);
	}

	/** Whether the team's work is commits on its branch: some worker has a worktree of its own. */
	private get landsCommits(): boolean {
		return (
			!!this.commit &&
			!this.noGit &&
			this.plan.members.some((m) => m.role === "worker" && m.workspace.kind === "worktree")
		);
	}

	/** Whether the team branch, with its latest commit at `head`, is still where the run started. */
	private nothingLanded(head: string | undefined): boolean {
		return this.landsCommits && head === this.commit;
	}

	/**
	 * For a read-only member reading the board mid-turn: its checkout moves only on a wake (or a
	 * swarm_wait that hands it posts), so say when the team branch has moved past it.
	 */
	private async behindNote(m: Member): Promise<string | undefined> {
		if (m.plan.workspace.kind !== "readonly" || !m.worktree || this.noGit) return undefined;
		const head = await this.teamHead();
		const at = headSync(m.cwd);
		if (!head || at === head) return undefined;
		return `Your checkout is at ${at?.slice(0, 7) ?? "no commit"}, not at ${head.slice(0, 7)}, the latest commit of \`${this.branch}\`. To check ${head.slice(0, 7)}, run git checkout --detach ${this.branch} first; a sign-off counts only for the commit your checkout is at when you post it.`;
	}

	/**
	 * For the verifier's sign-off (a result to the coordinator): when its checkout was not at the
	 * team branch's latest commit, say so in the post's result. Such a sign-off does not count.
	 */
	private async signOffNote(e: BoardEntry): Promise<string | undefined> {
		const cov = this.covered.get(e.seq);
		if (cov) {
			if (cov.gap) return `This sign-off does not count: ${cov.gap.text}`;
			if (!cov.tested)
				return `This sign-off does not count: ${UNTESTED.replace("its folder", "your folder").replace("its last command", "your last command")} Run the checks there again now, then post your sign-off again.`;
			return undefined;
		}
		const rec = this.checkedAt.get(e.seq);
		if (!rec) return undefined;
		const at = rec.at;
		const head = await this.teamHead();
		if (!head) return undefined;
		if (this.nothingLanded(head))
			return `No one has landed a commit on \`${this.branch}\` yet, so there is nothing to sign off, and this does not count. Call swarm_wait: a handoff wakes you.`;
		const sha = head.slice(0, 7);
		if (at === head)
			return rec.tested
				? this.extraNote(e.from, sha)
				: `Your checkout moved to ${sha} after your last command ran, so nothing you ran tested ${sha} and this sign-off does not count. Run the committed tests and the program there now, then post your sign-off again naming ${sha}.`;
		return `Your checkout is at ${at?.slice(0, 7) ?? "no commit"}, not at ${sha}, the latest commit of \`${this.branch}\`, so this sign-off does not count for ${sha}. Run git checkout --detach ${this.branch}, run the committed tests and the program there, and post your sign-off again naming ${sha}.`;
	}

	/**
	 * For a sign-off that covers `sha`: what the verifier's checkout has that this commit does not. It may
	 * have checked a file that nobody committed, so the user would not get it. Its own tests are there too,
	 * so the sign-off still counts.
	 */
	private async extraNote(id: MemberId, sha: string): Promise<string | undefined> {
		const extra = await uncommitted(this.members.get(id)!.cwd).catch(() => []);
		if (!extra.length) return undefined;
		return `Your checkout also has changes that are not in ${sha}: ${fewPaths(extra.map((f) => f.path))}. The user gets only what is on \`${this.branch}\`. If the goal needs any of these, it is not delivered yet: do not commit it yourself, but @mention the member who owns it.`;
	}

	/**
	 * A read-only member's checkout follows the team branch: each time it is woken, the controller
	 * checks out the branch's latest commit there, detached, so the verifier tests what landed with
	 * no git of its own (a 9B model tried folders, new branches and remotes to reach it). Files it
	 * changed there, and its own files and repositories at paths the commit now tracks, are first
	 * put in a fresh folder under the run's `kept/` (see setAside); its other untracked files stay.
	 * When the checkout cannot be moved, the board and the wake message say why. Undefined when there
	 * is no commit to follow.
	 */
	private async followTeam(m: Member, label = `wake-${m.wakes}-`): Promise<Followed | undefined> {
		if (m.plan.workspace.kind !== "readonly" || !m.worktree || this.noGit) return undefined;
		const head = await this.teamHead();
		if (!head) return undefined;
		const at = await git(m.cwd, "rev-parse", "HEAD").catch(() => undefined);
		if (at === head) return { head, kept: [] };
		// A fresh folder of the controller's, outside the member's scratch: nothing it made can redirect the copies.
		let aside: Awaited<ReturnType<typeof setAside>> = { dir: undefined, kept: [] };
		try {
			aside = await setAside(m.cwd, head, join(this.runDir, "kept", m.plan.id), label);
			if (aside.error) throw new Error(`could not keep your files first: ${aside.error}`);
			await git(m.cwd, "checkout", "-q", "--force", "--detach", head);
			return { head, kept: aside.kept, keptIn: aside.dir };
		} catch (err) {
			const failed = ((err as { stderr?: string }).stderr || (err as Error).message).trim().split("\n")[0]!;
			this.board.postSync("system", {
				kind: "system",
				text: `@${m.plan.id}'s checkout could not follow \`${this.branch}\` to ${head.slice(0, 7)}: ${failed}`,
			});
			return { head, kept: aside.kept, keptIn: aside.dir, failed, at };
		}
	}

	private async startTurn(m: Member): Promise<void> {
		const resumed = this.takeResume(m.plan.id);
		m.turnActive = true;
		m.wakes++;
		m.turns++;
		m.state = "working";
		m.activity = resumed ? "resumed" : "woken";
		m.lastProgressAt = this.clock();
		m.modelWait.reset(m.lastProgressAt);
		m.cursorAtTurn = this.board.cursors.get(m.plan.id) ?? 0;
		m.cursorKept = m.cursorAtTurn;
		m.toldAt = this.board.last;
		m.replies = 0;
		m.lastError = undefined;
		this.emit();
		try {
			const latest = await this.followTeam(m);
			const r = await m.child!.prompt(this.wakeMessage(m, latest, resumed), false);
			if (r.disposition === "handled") m.turnActive = false;
		} catch (err) {
			m.turnActive = false;
			m.state = "waiting";
			m.activity = `wake failed: ${(err as Error).message}`;
		}
		this.pump();
		this.emit();
	}

	private onEvent(m: Member, e: RpcEvent): void {
		this.opts.onMemberEvent?.(m.plan.id, e);
		m.silence.see(e);
		switch (e.type) {
			case "agent_start":
				m.state = "working";
				break;
			case "turn_start":
				m.modelWait.asked(this.clock());
				break;
			case "message_update":
				m.modelWait.answered(this.clock());
				break;
			case "tool_execution_start": {
				m.state = "tool";
				const args = JSON.stringify(e.args ?? {});
				m.activity = `${e.toolName}: ${args.length > 60 ? `${args.slice(0, 59)}…` : args}`;
				break;
			}
			case "tool_execution_end": {
				m.state = "working";
				if (e.isError) {
					m.toolErrors++;
					m.failedCalls.push(`${e.toolName}`);
					m.failedCalls = m.failedCalls.slice(-10);
				} else m.failedCalls = [];
				break;
			}
			case "tool_execution_start_args":
				break;
			case "auto_retry_start":
				// Pi tries the failed request again by itself; a resume comes only once it gives up.
				m.modelWait.asked(this.clock());
				m.activity = `API error · Pi retries (${e.attempt} of ${e.maxAttempts})`;
				break;
			case "message_end": {
				const msg = e.message as
					| { role?: string; content?: unknown; stopReason?: string; errorMessage?: string }
					| undefined;
				if (msg?.role === "toolResult") m.cursorKept = this.board.cursors.get(m.plan.id) ?? 0;
				// The turn's last reply decides: an error Pi's own retry got past is no error.
				if (msg?.role === "assistant") {
					m.modelWait.answered(this.clock());
					m.lastError = msg.stopReason === "error" ? (msg.errorMessage ?? "model error") : undefined;
					if (!m.lastError && msg.stopReason !== "aborted") m.replies++;
				}
				if (msg?.role === "assistant" && Array.isArray(msg.content)) {
					const text = msg.content
						.filter((c: { type?: string }) => c.type === "text")
						.map((c: { text?: string }) => c.text ?? "")
						.join("")
						.trim();
					if (text) m.recent = [...m.recent, text].slice(-5);
				}
				break;
			}
			case "agent_settled": {
				// A turn that the silence watch ended settles as aborted, but it failed, as on an API error.
				const silent = m.silence.settled(Boolean(e.aborted));
				m.modelWait.answered(this.clock());
				if (silent) m.lastError = silent;
				void this.onSettled(m, Boolean(e.aborted) && !silent);
				break;
			}
		}
		this.emit();
	}

	private async onSettled(m: Member, aborted: boolean): Promise<void> {
		m.turnActive = false;
		m.state = m.stopping ? "stopped" : "waiting";
		if (aborted && !m.stopping) m.activity = "aborted";
		else if (!m.activity.startsWith("parked")) m.activity = "parked";
		if (m.lastError) {
			m.activity = `error: ${m.lastError.split("\n")[0]!.slice(0, 80)}`;
			m.toolErrors++;
		}
		// A turn that ended on a model API error Pi's own retries did not get past resumes later, in
		// the same session. Decided before anything is awaited, so that no wake starts a turn first.
		const failed = aborted || m.stopping ? undefined : m.lastError;
		if (!failed || m.replies >= REPLIES_FOR_FRESH_WAITS) this.clearFailures(m.plan.id);
		if (failed) this.turnFailed(m.plan.id, failed);
		try {
			const s = await m.child!.stats();
			const before = m.usage.costUsd;
			m.usage = addUsage(m.baseUsage, { ...s.tokens, costUsd: s.cost });
			this.maxTurnCost = Math.max(this.maxTurnCost, m.usage.costUsd - before);
			m.contextTokens = s.contextUsage?.tokens ?? m.contextTokens;
		} catch {
			// The child may be exiting; keep the last numbers.
		}
		this.writeMembers();
		this.endIfBudgetHeld();
		// A post that raced with parking still gets its wake, but only after a turn that read the
		// board: a turn that failed before reading is left to the monitor's slower retry, and one the
		// model's API cut short to its resume.
		const progressed = (this.board.cursors.get(m.plan.id) ?? 0) > m.cursorAtTurn;
		if (!failed && !m.stopping && progressed && this.board.unreadFor(m.plan.id).length) this.wake(m.plan.id);
		this.pump();
		this.wakeOnceIdle();
		this.emit();
	}

	/**
	 * swarm_finish was refused while members worked, which promised the coordinator a wake once they
	 * have all ended their turns: send it when they have. One that waits to resume its turn has not.
	 */
	private wakeOnceIdle(): void {
		const resuming = this.resuming();
		const done = (m: Member) => !m.turnActive && !m.queued && !resuming.includes(m.plan.id);
		if (!this.wakeWhenIdle || this.ended || ![...this.members.values()].every(done)) return;
		// An agent that is joining has its work before it.
		if (this.suggestions.joining.length) return;
		this.wakeWhenIdle = false;
		this.board.postSync("system", {
			kind: "system",
			to: ["coordinator"],
			text: "Every member has ended its turn. If the work is done and verified, call swarm_finish now.",
		});
	}

	// ── Resuming turns that were cut short ───────────────────────────────────

	/** A watch that ends `id`'s turn when its model goes silent in the middle of a reply. */
	private silenceWatch(id: MemberId): SilenceWatch {
		return new SilenceWatch(
			() => this.opts.policy.modelSilenceS ?? DEFAULT_POLICY.modelSilenceS,
			() => {
				const m = this.members.get(id);
				if (!m?.child || !m.turnActive || m.stopping) return false;
				void m.child.abort().catch(() => {});
				return true;
			},
		);
	}

	/** The waits before each resume, in ms (policy resumeDelaysS). */
	private resumeDelays(): number[] {
		return (this.opts.policy.resumeDelaysS ?? DEFAULT_POLICY.resumeDelaysS).map((s) => s * 1000);
	}

	/**
	 * How much longer turns may start: until the run's time limit or, in the final round, until its
	 * grace period ends. Undefined without a time limit.
	 */
	private turnsLeftMs(): number | undefined {
		if (this.endingAt === undefined) return this.timeLeftMs();
		return Math.max(0, this.endingAt + this.opts.policy.finalMinutes * 60_000 - this.mono());
	}

	/** Who waits to resume a turn that was cut short: members, and the coordinator. */
	private resuming(): MemberId[] {
		return [...this.failures].filter(([, f]) => f.resume && f.cut).map(([id]) => id);
	}

	/**
	 * A turn of `id`'s (a member's or the coordinator's) ended on a model API error that Pi's own
	 * retries did not get past. It resumes after the next of the policy's waits, in the same session,
	 * so it keeps its context. Not when waiting cannot fix the error, when the waits have run out, or
	 * when the next one would end after the run does: the board then says it stopped, and why. The same
	 * goes for a member whose process ended, whether or not that cut a turn short (`cut`).
	 */
	private turnFailed(id: MemberId, error: string, cut = true): void {
		if (this.ended || this.stuckEnd || (this.phase !== "running" && this.phase !== "stalled")) return;
		const f: Failures = this.failures.get(id) ?? { count: 0, error: "", cut };
		this.failures.set(id, f);
		clearTimeout(f.resume?.timer);
		f.resume = undefined;
		f.count++;
		f.error = shortError(error);
		f.cut = cut;
		const delays = this.resumeDelays();
		const waitMs = delays[f.count - 1];
		const why = f.halted ?? this.noResume(error, delays, waitMs);
		if (why !== undefined || waitMs === undefined) this.halt(id, f, why ?? "");
		else this.scheduleResume(id, f, waitMs, delays.length);
	}

	/** Why a failed turn is not resumed, or undefined when it is, after `waitMs`. */
	private noResume(error: string, delays: number[], waitMs: number | undefined): string | undefined {
		const { attempt, again } = failureWords(error);
		const lasting = error.startsWith(ENDED) ? undefined : lastingError(error);
		if (lasting === "auth") return "the API refused the key, and waiting will not change that";
		if (lasting === "quota") return "the account has no quota or credit left, and waiting will not change that";
		if (!delays.length) return "resuming is off (resumeDelaysS is empty)";
		if (waitMs === undefined) return `${again} after ${delays.length} ${attempt}${delays.length > 1 ? "s" : ""}`;
		const left = this.turnsLeftMs();
		if (left !== undefined && waitMs >= left)
			return `the next ${attempt}, in ${waitText(waitMs)}, would come after the run's time is up`;
		return undefined;
	}

	/**
	 * Resume `id`'s failed turn after `waitMs`, and say so on the board and on the screen: who, the
	 * error in short, and when. The post wakes no one, whatever the wake rules: the API is failing.
	 */
	private scheduleResume(id: MemberId, f: Failures, waitMs: number, of: number): void {
		const r: Resume = { error: f.error, attempt: f.count, of, waitMs, at: this.clock() + waitMs };
		r.timer = setTimeout(() => this.resumeDue(id), waitMs);
		r.timer.unref?.();
		f.resume = r;
		const m = this.members.get(id);
		if (m) m.activity = resumeActivity(r);
		const { what, does, attempt } = failureWords(f.error);
		const text = `${who(id)}'s ${what}. swarmfs ${does[0]} in ${waitText(waitMs)}, at ${clockTime(r.at)} (${attempt} ${r.attempt} of ${of}).`;
		this.board.postSync("system", { kind: "system", to: [], mentionsOnly: true, text });
		this.opts.onNotice?.(text);
		this.emit();
	}

	/**
	 * No more resumes for `id` until a turn of its ends well: said once on the board and the screen. A
	 * member shows as stopped, out of the monitor's retries, and the run's lead is told, since only
	 * another agent can pick the work up. A post that mentions the member, or the user's next message
	 * for the coordinator, still starts one more try.
	 */
	private halt(id: MemberId, f: Failures, why: string): void {
		const first = f.halted === undefined;
		f.halted = why;
		const m = this.members.get(id);
		if (m) {
			m.state = "stopped";
			m.activity = failureWords(f.error).halted;
			// Its session is over, until a post that mentions it starts its process once more.
			if (f.error.startsWith(ENDED)) m.over = "exited";
		}
		if (!first) {
			this.emit();
			return;
		}
		const next =
			id === "coordinator"
				? "A post that mentions the coordinator, or your next message in this session, gives it one more try."
				: `A post that mentions ${id} gives it one more try, in the same session.`;
		const { what, does } = failureWords(f.error);
		const text = `${who(id)} is stopped: its ${what}, and swarmfs does not ${does[1]}: ${why}. ${next}${this.files.waitingFor(id)}`;
		const to = id === "coordinator" ? [] : [this.lead];
		this.board.postSync("system", { kind: "system", to, mentionsOnly: true, text });
		this.opts.onNotice?.(text);
		this.emit();
	}

	/**
	 * A resume's wait is over, or the user asked for the agent before it was: queue its turn, behind
	 * the same turn limit and budget as wakes.
	 */
	private resumeDue(id: MemberId): void {
		const r = this.failures.get(id)?.resume;
		if (!r) return;
		clearTimeout(r.timer);
		r.timer = undefined;
		if (this.ended || this.stuckEnd || (this.phase !== "running" && this.phase !== "stalled")) {
			this.clearFailures(id);
			return;
		}
		if (id === "coordinator") {
			if (!this.coordinatorQueued) {
				this.coordinatorQueued = true;
				this.queue.push(id);
			}
		} else {
			const m = this.members.get(id);
			if (!m?.child || m.stopping || m.turnActive || m.queued) return;
			if (m.child.exited) {
				void this.startAgain(m, r);
				return;
			}
			m.queued = true;
			m.activity = resumeActivity(r);
			this.queue.push(id);
		}
		this.pump();
		this.emit();
	}

	/** The note for the turn that resumes one the model's API cut short; the resume is used up. */
	private takeResume(id: MemberId): string | undefined {
		const f = this.failures.get(id);
		const r = f?.resume;
		if (!f || !r) return undefined;
		clearTimeout(r.timer);
		f.resume = undefined;
		return failureWords(r.error).note;
	}

	/** Forget `id`'s failed turns and cancel its resume: a turn ended well, or its session is gone. */
	private clearFailures(id: MemberId): void {
		clearTimeout(this.failures.get(id)?.resume?.timer);
		this.failures.delete(id);
	}

	// ── Monitor ──────────────────────────────────────────────────────────────

	runMonitor(): void {
		if (this.phase !== "running" && this.phase !== "stalled") return;
		const now = this.clock();
		this.monitorCheckedAt = now;
		const finding = checkMonitor(
			{
				now,
				posts: this.board.entries,
				done: false,
				resuming: this.resuming(),
				endsItself: this.lead === USER,
				members: [...this.members.values()].map((m) => ({
					id: m.plan.id,
					state: m.state,
					lastProgressAt: m.lastProgressAt,
					failedCalls: m.failedCalls,
					unread: this.board.unreadFor(m.plan.id),
					queued: m.queued,
					modelWaitMs: m.modelWait.total(now),
				})),
			},
			this.opts.rules ?? DEFAULT_RULES,
		);
		for (const id of finding.rewake) this.wake(id);
		// A refused finish's recovery comes first: it says what the finish lacked, which a generic
		// keep-going nudge does not (timedNudges sends none while it is pending).
		if (this.lead !== USER) void this.checkStuck();
		else if (!this.ending) void this.endWhenDone();
		this.timedNudges(now);
		if (finding.stall && finding.key && !this.alerted.has(finding.key)) {
			this.alerted.add(finding.key);
			const r = finding.stall;
			const text = `Stall: ${r.summary} Rules hit: ${r.rules.join(", ")}. Press alt+t or run /swarm triage.`;
			const author = this.board.roster.includes("monitor") ? "monitor" : "system";
			const entry = this.board.postSync(author, { kind: "alert", text });
			this.stall = { ...r, alertSeq: entry.seq };
			this.stalls.push({ member: r.member, rules: r.rules, at: new Date(now).toISOString(), alertSeq: entry.seq });
			this.phase = "stalled";
			this.opts.onAlert?.(this.stall, entry);
		}
		this.emit();
	}

	/** Time warning before the deadline; keep-going for the coordinator when everyone is parked. */
	private timedNudges(now: number): void {
		// The deadline and the grace period run on the monotonic clock; `now` (wall) is for the board.
		const mono = this.mono();
		const left = this.deadline !== undefined ? this.deadline - mono : undefined;
		// Time is up: one final round, then stop once everyone is idle or the grace period ends.
		if (left !== undefined && left <= 0) {
			if (!this.ending) {
				this.finalRound();
				this.endingAt = mono;
			} else if (this.idle() || mono - (this.endingAt ?? mono) >= this.opts.policy.finalMinutes * 60_000) {
				if (this.lead === USER) void this.endWhenDone(true);
				else this.endItself("stopped", "Time limit reached");
			}
			return;
		}
		if (this.ending) return;
		const to = this.board.roster.filter((id) => id !== "monitor");
		if (left !== undefined && !this.warned && left <= this.opts.policy.warnMinutes * 60_000) {
			this.warned = true;
			const text = section(this.prompts, "time-warning", this.runVars(left / 60_000));
			if (text) this.board.postSync("system", { kind: "system", to, text });
			return;
		}
		// A run without a coordinator goes on or ends by what is missing (endWhenDone).
		if (!this.opts.policy.keepGoing || this.lead === USER || (left !== undefined && left <= 0)) return;
		// A refused finish is pending recovery (checkStuck): its wakes, which carry the reasons, or its end.
		if (this.stuck) return;
		// Everyone parked for a full monitor interval: send the coordinator back to work.
		const quietFor = Math.min(now - this.lastNudgeAt, now - (this.board.entries.at(-1)?.ts ?? now));
		if (!this.idle() || quietFor < (this.opts.monitorIntervalMs ?? 30_000)) return;
		const text = section(this.prompts, "keep-going", this.runVars(left !== undefined ? left / 60_000 : undefined));
		if (!text) return;
		this.lastNudgeAt = now;
		this.board.postSync("system", { kind: "system", to: ["coordinator"], text });
	}

	private clearStall(): void {
		this.stall = undefined;
		if (this.phase === "stalled") this.phase = "running";
	}

	// ── Triage and control ───────────────────────────────────────────────────

	/** Steer unread posts into a member's session now, or wake it if parked. */
	async deliver(id: MemberId): Promise<string> {
		const m = this.members.get(id);
		if (!m?.child) return `@${id} has no session`;
		const unread = this.board.unreadFor(id);
		// A turn waiting to resume goes now, with any unread posts: the user asked for it.
		if (this.failures.get(id)?.resume) {
			this.resumeDue(id);
			return `Resumed @${id}'s turn`;
		}
		if (!unread.length) return `@${id} has nothing unread`;
		if (!m.turnActive) {
			this.wake(id);
			return `Woke @${id} for #${unread.join(", #")}`;
		}
		const entries = this.board.entries.filter((e) => unread.includes(e.seq));
		await m.child.send({
			type: "steer",
			message: `New board posts for you:\n\n${entries.map(formatEntry).join("\n\n")}`,
		});
		this.board.markRead(id, unread.at(-1)!);
		this.clearStall();
		this.emit();
		return `Delivered #${unread.join(", #")} to @${id}`;
	}

	nudge(id: MemberId): string {
		const author = this.board.roster.includes("monitor") ? "monitor" : "system";
		const e = this.board.postSync(author, {
			to: [id],
			text: `@${id} reminder: read the board and post where you are.`,
		});
		// The user asked for it: a turn waiting to resume waits no longer.
		this.resumeDue(id);
		return `Nudged @${id} (#${e.seq})`;
	}

	async compact(id: MemberId): Promise<string> {
		const m = this.members.get(id);
		if (!m?.child) return `@${id} has no session`;
		if (m.turnActive) await m.child.abort().catch(() => {});
		await m.child.compact();
		this.clearStall();
		this.emit();
		return `Compacted @${id}'s context`;
	}

	/** Abort and replace a member with a fresh session from its brief and the board. Worktree kept. */
	async replace(id: MemberId): Promise<string> {
		const m = this.members.get(id);
		if (!m) return `@${id} is not a member`;
		const refused = this.revoked.why(id);
		if (refused) return `@${id} cannot start again, since ${refused}`;
		m.stopping = true;
		// The fresh session has nothing to resume.
		this.clearFailures(id);
		await m.child?.stop(3000);
		m.baseUsage = m.usage;
		m.generation++;
		m.stopping = false;
		m.queued = false;
		m.turnActive = false;
		m.failedCalls = [];
		m.sessionDir = join(this.runDir, "sessions", `${id}-${m.generation}`);
		await this.spawnChild(m, this.addr);
		this.board.markRead(id, 0);
		this.board.cursors.set(id, 0);
		this.clearStall();
		this.board.postSync("system", { kind: "system", text: `replaced @${id} with a fresh session` });
		this.wake(id);
		return `Replaced @${id}; it will re-read its brief and the board`;
	}

	recent(id: MemberId): string[] {
		return this.members.get(id)?.recent ?? [];
	}

	/**
	 * Stop one member (abort, then end its process). The board and its worktree stay. `why` is what whoever
	 * leads the run is told when the user revoked its key (revoked.ts): its work is not called off then.
	 */
	async stopMember(id: MemberId, why?: string): Promise<string> {
		const m = this.members.get(id);
		if (!m?.child) return `@${id} is not running`;
		m.stopping = true;
		m.over = why ? "revoked" : "stopped";
		const waiting = this.files.waitingFor(id);
		this.clearFailures(id);
		this.queue = this.queue.filter((q) => q !== id);
		if (m.turnActive) await m.child.abort().catch(() => {});
		await m.child.stop(3000);
		m.state = "stopped";
		this.board.postSync("system", {
			kind: "system",
			...(why ? { to: [this.lead], mentionsOnly: true } : {}),
			text: why ? `${why}${waiting}` : `stopped @${id}${waiting && `.${waiting}`}`,
		});
		this.wakeOnceIdle();
		this.emit();
		return `Stopped @${id}`;
	}

	/**
	 * What still stands between the run and a finish, for swarm_finish: members with a turn in
	 * progress or waiting to resume, or only joining, no member work (a commit on the team branch, or
	 * files in each worker's folder), and no sign-off of each verifier's that covers the latest work.
	 */
	async finishCheck(graceMs = this.opts.finishGraceMs ?? 10_000): Promise<string[]> {
		return (await this.finishGaps(graceMs)).map((u) => u.text);
	}

	/** finishCheck, with the members who can do something about each gap (none while turns run). */
	private async finishGaps(graceMs: number): Promise<Unmet[]> {
		const unmet: Unmet[] = [];
		// A member that has just posted is often still ending its turn (parking): give turns in
		// progress the grace period to settle before counting them.
		const end = Date.now() + graceMs;
		const settling = () => [...this.members.values()].some((m) => m.turnActive || m.queued);
		while (settling() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
		const busy = [...this.members.values()].filter((m) => m.turnActive || m.queued).map((m) => `@${m.plan.id}`);
		if (busy.length)
			unmet.push({
				text: `${busy.join(", ")} ${busy.length === 1 ? "is" : "are"} still working (a turn is in progress).`,
				who: [],
			});
		const here = [...this.members.keys()].filter((id) => !this.suggestions.joining.includes(id));
		// A turn that was cut short is not over while it waits to resume.
		for (const m of this.members.values()) {
			const f = this.failures.get(m.plan.id);
			const r = f?.cut && !m.turnActive && !m.queued ? f.resume : undefined;
			if (r)
				unmet.push({
					text: `@${m.plan.id} is still working (${failureWords(r.error).working}; it resumes at ${clockTime(r.at)}).`,
					who: [],
				});
		}
		// A member that refused a request of the lead's waits for its answer: a corrected request, or why
		// the work is dropped.
		for (const r of this.board.entries) {
			const asked = r.kind === "reject" ? this.board.entries.find((e) => e.seq === r.ref) : undefined;
			if (asked?.from === this.lead && !answersTo(r, this.lead, this.board.entries).length)
				unmet.push({
					text: `@${r.from} refused #${asked.seq} in #${r.seq}, and @${this.lead} has not answered it: post a corrected brief to @${r.from} with ref ${r.seq}, or say there why that work is dropped.`,
					who: [],
				});
		}
		// Only a verifier's result post to the lead is a report: status updates and questions, even ones
		// naming a commit, are not.
		const reports = (verifier: MemberId) =>
			this.board.entries.filter((e) => e.from === verifier && e.kind === "result" && e.to.includes(this.lead));
		const verifiers = this.verifiers();
		const workers = this.plan.members.filter((m) => m.role === "worker").map((m) => m.id);
		if (this.noGit) {
			// No commits to go by: each worker needs files in its folder, and the verifier a sign-off made
			// with those files, as they are now, in its own folder. Who handed off to whom does not matter:
			// the sign-off covers what the run delivers.
			for (const w of workers)
				if (!hasFiles(this.folderOf(w))) unmet.push({ text: `@${w}'s folder is empty.`, who: [w] });
			if (workers.some((w) => hasFiles(this.folderOf(w))))
				for (const v of verifiers) {
					const gap = this.coverageGap(v, reports(v));
					if (gap) unmet.push(gap);
				}
		} else if (this.landsCommits) {
			const head = await git(this.root, "rev-parse", this.branch).catch(() => this.commit);
			if (this.nothingLanded(head)) {
				unmet.push({ text: `No member has landed a commit on \`${this.branch}\` yet.`, who: workers });
			} else if (head) {
				for (const v of verifiers) {
					const gap = await this.signOffGap(v, reports(v), head);
					if (gap) unmet.push({ text: gap, who: [v] });
				}
			}
		} else {
			for (const v of verifiers)
				if (!reports(v).length)
					unmet.push({ text: `@${v} has not signed off yet (a post to @${this.lead} with kind result).`, who: [v] });
		}
		// An agent that is joining has all of its work before it, and so has one that joined since the
		// turns were counted.
		for (const id of new Set([...this.suggestions.joining, ...this.members.keys()]))
			if (!here.includes(id)) unmet.push({ text: `@${id} is still working (it is joining the run).`, who: [] });
		return unmet;
	}

	/**
	 * Coordinator reports the goal met: end the run. While the work is not done it is refused with
	 * the keep-going section: in a timed run before the time warning, and in any run while the finish
	 * check finds something missing (finishCheck). A blocker overrides both, and goes on the board and
	 * into results.json. Once the final round of a timed run has begun, a finish is always accepted.
	 * Only one finish is accepted: a second call, in the same turn or later, is refused.
	 */
	async finish(summary: string, blocker?: string): Promise<RunResults | FinishRefusal> {
		if (this.finishing || this.ended)
			return { refused: "swarm_finish was already called and the run is ending. Do not call it again." };
		this.finishing = true;
		const reason = blocker?.trim();
		const left = this.timeLeftMs();
		const early = left !== undefined && !this.ending && left > this.opts.policy.warnMinutes * 60_000;
		const gaps = this.ending ? [] : await this.finishGaps(this.opts.finishGraceMs ?? 10_000);
		const unmet = gaps.map((g) => g.text);
		// The run may have been stopped while the check waited for turns to settle.
		if (this.ended) return { refused: "The run ended while swarm_finish was checking it. Do not call it again." };
		const keep = () =>
			section(this.prompts, "keep-going", this.runVars(left === undefined ? undefined : left / 60_000)) ??
			"Keep improving the weakest results.";
		const blockerHint =
			"Only if a real blocker stops all useful work, call swarm_finish again with blocker set to the reason.";
		if (!reason && (early || unmet.length)) {
			this.finishing = false;
			if (early) {
				// The same early refusal twice in one turn ends it, as below: the time warning wakes it.
				const again = this.lastRefusal?.turn === this.coordinatorTurn && this.lastRefusal.unmet === "early";
				this.lastRefusal = { turn: this.coordinatorTurn, unmet: "early" };
				return {
					...(again ? { endTurn: true } : {}),
					refused: [
						`swarm_finish refused${again ? " again; your turn ends here" : ""}: about ${minutesOf(left)} of the run's ${this.opts.policy.timeLimitMinutes} minutes remain, and it is accepted only in the last ${this.opts.policy.warnMinutes}.`,
						keep(),
						blockerHint,
					].join("\n\n"),
				};
			}
			const key = unmet.join(" ");
			// Refused again with nothing new from members (no post, nothing landed): count it. A refusal
			// while members work does not count, since their turns are progress.
			const busy = unmet.some((u) => u.includes("still working"));
			const progress = await this.progress();
			// Once everyone has stopped, checkStuck takes it from here (a refusal while members work is
			// left to wakeWhenIdle).
			this.stuck = busy ? undefined : { progress, gaps };
			this.refusals = {
				progress,
				count: busy ? 0 : this.refusals.progress === progress ? this.refusals.count + 1 : 1,
			};
			const why =
				this.cannotGoOn() ??
				(this.refusals.count >= REFUSALS_WITHOUT_PROGRESS
					? `swarm_finish was refused ${this.refusals.count} times in a row, and no member posted or landed anything in between`
					: undefined);
			if (why) return { refused: stuckNote(await this.endStuck(why)), endTurn: true };
			if (this.lastRefusal?.turn === this.coordinatorTurn && this.lastRefusal.unmet === key) {
				return {
					refused: `swarm_finish refused again, and nothing has changed: ${key} Your turn ends here. Members' posts to you will wake you; finish once they have landed and the verifier has reported. ${blockerHint}`,
					endTurn: true,
				};
			}
			this.lastRefusal = { turn: this.coordinatorTurn, unmet: key };
			// Members still working may end their turns without posting to the coordinator: wake it then.
			if (unmet.some((u) => u.includes("still working"))) this.wakeWhenIdle = true;
			return {
				refused: [
					"swarm_finish refused: the work is not done yet.",
					unmet.map((u) => `- ${u}`).join("\n"),
					keep(),
					"Ask the members on the board for what is missing, then end your turn: their posts wake you. Do not claim in the summary that work was done or verified unless it was.",
					blockerHint,
				].join("\n\n"),
			};
		}
		if (reason && (early || unmet.length)) {
			this.earlyFinish = {
				...(early ? { minutesLeft: Math.round((left / 60_000) * 10) / 10 } : {}),
				...(unmet.length ? { unmet } : {}),
				blocker: reason,
			};
			this.board.postSync("system", {
				kind: "system",
				to: [],
				text: early
					? `@coordinator finished early, with about ${minutesOf(left)} minutes left, for a blocker: ${reason}`
					: `@coordinator finished early, before the work was done (${unmet.join(" ")}), for a blocker: ${reason}`,
			});
		}
		this.board.postSync("coordinator", { kind: "result", text: summary });
		return this.shutdown("done", summary);
	}

	async stop(summary?: string): Promise<RunResults> {
		return this.shutdown("stopped", summary);
	}

	/** End the run with no one having asked for it, and say so. */
	private endItself(outcome: "done" | "stopped", summary: string): void {
		if (!this.ended) void this.shutdown(outcome, summary).then((r) => this.opts.onEnd?.(r));
	}

	/** Ends the run once: every caller shares the same shutdown and gets the same results. */
	private shutdown(outcome: RunResults["outcome"], summary?: string): Promise<RunResults> {
		this.ended ??= this.doShutdown(outcome, summary);
		return this.ended;
	}

	private async doShutdown(outcome: RunResults["outcome"], summary?: string): Promise<RunResults> {
		clearInterval(this.monitorTimer);
		this.revoked.end();
		this.files.closing();
		this.outside?.closing();
		// Turns waiting to resume do not: the run is over.
		for (const id of [...this.failures.keys()]) this.clearFailures(id);
		this.queue = [];
		for (const m of this.members.values()) m.stopping = true;
		// No agent joins any more: one that was starting is on the team by now, or gone again.
		await this.suggestions.end("the run is over");
		const ms = [...this.members.values()];
		for (const m of ms) m.stopping = true;
		// A finish lets members' turns in progress end first (a commit half done is not cut off), for a
		// short grace period; /swarm stop and the time limit stop them now.
		const grace = outcome === "done" ? (this.opts.finishGraceMs ?? 10_000) : 0;
		const working = ms.filter((m) => m.turnActive);
		if (grace > 0 && working.length) {
			this.board.postSync("system", {
				kind: "system",
				to: [],
				text: `Finishing: waiting up to ${Math.round(grace / 1000)}s for ${working.map((m) => `@${m.plan.id}`).join(", ")} to end ${working.length === 1 ? "its turn" : "their turns"}.`,
			});
			const end = Date.now() + grace;
			while (Date.now() < end && ms.some((m) => m.turnActive)) await new Promise((r) => setTimeout(r, 100));
		}
		await Promise.allSettled(ms.map(async (m) => (m.turnActive ? m.child?.abort() : undefined)));
		await Promise.allSettled(ms.map((m) => m.child?.stop(3000)));
		for (const m of ms) {
			m.state = "stopped";
			m.activity = outcome === "done" ? "done" : "stopped";
		}
		await this.closeFiles(outcome === "done" && !this.earlyFinish);
		const trees = ms.flatMap((m) => (m.worktree ? [m.worktree] : []));
		const cleaned = trees.length ? await cleanupWorktrees(this.root, trees) : { removed: [], kept: [] };
		if (this.commit) this.branchHead = await git(this.root, "rev-parse", this.branch).catch(() => undefined);
		const moved = await this.checkCheckout();
		// Every end of a run collects: the folders hold the run's work, whoever ended it.
		// A failed copy must not keep the run from ending: it is reported instead.
		if (this.noGit) {
			try {
				this.output = this.collectOutputs();
			} catch (err) {
				const dir = join(this.opts.cwd, "swarm-output", this.runId);
				this.output = { dir, copied: [], skipped: [], error: (err as Error).message };
			}
		}
		this.phase = outcome === "done" ? "done" : "stopped";
		this.stall = undefined;
		const out = this.output;
		const trail = out
			? `${out.copied.length} files collected in ${out.dir}${out.skipped.length ? `; kept the existing ${out.skipped.join(", ")} (not overwritten)` : ""}${out.error ? `; collecting failed: ${out.error}` : ""}`
			: `worktrees removed ${cleaned.removed.length}${cleaned.kept.length ? `, kept ${cleaned.kept.map((k) => `${k.worktree.member} (${k.reason})`).join(", ")}` : ""}`;
		this.board.postSync("system", {
			kind: "system",
			text: `${outcome === "done" ? "done" : "stopped"} · $${this.spent().toFixed(3)} · ${trail}`,
		});
		if (moved) this.board.postSync("system", { kind: "system", text: moved });
		const results = this.writeResults(outcome, summary, cleaned);
		// Ended with the coordinator idle: its usage is final now. Mid-turn (swarm_finish, or a stop
		// while it works), that turn still counts until it settles.
		if (!this.coordinatorBusy) this.coordinatorFinal = this.coordinator();
		this.emit();
		return results;
	}

	/**
	 * Compare the user's checkout with how the run found it. Returns a warning for the board when
	 * it changed, or undefined. Members' git is pinned to their own worktrees, so a change here comes
	 * from a command the guardrail could not see, from the coordinator (the user's own session) or
	 * from the user.
	 */
	private async checkCheckout(): Promise<string | undefined> {
		const c = this.checkout;
		if (!c) return undefined;
		const after = await checkoutState(c.root, `refs/heads/swarm/${this.runId}/`).catch(() => undefined);
		if (!after) return undefined;
		c.after = after;
		c.changes = checkoutChanges(c.before, after);
		if (!c.changes.length) return undefined;
		const back = c.before.branch ? `git switch ${c.before.branch}` : `git switch --detach ${c.before.head ?? "HEAD"}`;
		return `⚠ Your checkout at ${c.root} changed during the run: ${c.changes.join("; ")}. Check it with git status before you merge (${back} returns HEAD to where it was).`;
	}

	private writeMembers(): void {
		this.board.writeJson(
			"members.json",
			[...this.members.values()].map((m) => ({
				id: m.plan.id,
				role: m.plan.role,
				state: m.state,
				cwd: m.cwd,
				branch: m.worktree?.branch,
				sessionDir: m.sessionDir,
				usage: m.usage,
				wakes: m.wakes,
				turns: m.turns,
				toolErrors: m.toolErrors,
			})),
		);
	}

	private writeResults(
		outcome: RunResults["outcome"],
		summary?: string,
		cleaned: { removed: Worktree[]; kept: { worktree: Worktree; reason: string }[] } = { removed: [], kept: [] },
	): RunResults {
		const end = this.clock();
		const model = this.plan.model;
		const members: RunResults["members"] = {};
		for (const m of this.members.values()) {
			members[m.plan.id] = {
				...m.usage,
				wakes: m.wakes,
				turns: m.turns,
				toolErrors: m.toolErrors,
				posts: m.posts,
				reads: m.reads,
			};
		}
		const silent = [...this.members.values()].filter((m) => m.posts === 0).map((m) => m.plan.id);
		if (this.lead !== USER)
			members[this.lead] = {
				...this.coordinator(),
				wakes: 0,
				turns: 0,
				toolErrors: 0,
				posts: this.coordinatorPosts,
				reads: 0,
			};
		const results: RunResults = {
			runId: this.runId,
			swarm: this.plan.id,
			goal: this.plan.goal,
			model: fullModelId(model),
			provider: model.provider,
			...(model.pin ? { pin: model.pin } : {}),
			outcome,
			...(summary ? { summary } : {}),
			...(this.stuckDetails ? { cannotGoOn: this.stuckDetails } : {}),
			startedAt: new Date(this.startedAt).toISOString(),
			endedAt: new Date(end).toISOString(),
			wallMs: end - this.startedAt,
			...(this.commit ? { commit: this.commit } : {}),
			policy: this.opts.policy,
			members,
			totals: totals(Object.values(members).map((u) => ({ usage: u }) as unknown as MemberView)),
			posts: this.board.entries.length,
			silent,
			branch: { name: this.branch, ...(this.branchHead ? { commit: this.branchHead } : {}) },
			prompts: { sources: this.prompts.sources, hash: this.prompts.hash },
			stalls: this.stalls,
			...(this.output ? { output: this.output } : {}),
			...(this.earlyFinish ? { earlyFinish: this.earlyFinish } : {}),
			...(this.checkout ? { checkout: this.checkout } : {}),
			worktrees: {
				removed: cleaned.removed.map((w) => w.path),
				kept: cleaned.kept.map((k) => ({ path: k.worktree.path, reason: k.reason })),
			},
		};
		this.results = results;
		this.board.writeJson("results.json", results);
		this.writeMembers();
		return results;
	}
}
