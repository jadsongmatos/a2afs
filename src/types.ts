// Shared data model for the swarm UI and (later) the controller.
// The UI renders a SwarmSnapshot; it never reaches into processes or files directly.

export type MemberId = string;

/** The user's name on the board: they post and are posted to, like a member, but no post wakes them. */
export const USER = "user";

/** What the user calls everyone in a run at once, as in `@all`. No agent has this name. */
export const ALL = "all";

/** The agent of the folder that Pi is open in, which the user's session is unless Pi was opened as another (default-agent.ts). */
export const DEFAULT_AGENT = "default";

/**
 * `coordinator` and `session` are the agent of the user's own Pi session: it leads the run or, in a run
 * without a coordinator, takes part in it as any other agent does.
 */
export type MemberRole = "coordinator" | "session" | "worker" | "verifier" | "monitor";

/**
 * Member lifecycle: working during inference or tools, waiting once settled and
 * parked, stopped after a deliberate abort, killed once the process is terminated.
 * `tool` is a display sub-state of working; `starting` covers spawn; `rules` is the
 * monitor, which never runs inference.
 */
export type MemberState = "starting" | "working" | "tool" | "waiting" | "stopped" | "killed" | "rules";

export type WorkspaceKind = "session" | "worktree" | "shared" | "readonly" | "folder" | "none";

export interface Workspace {
	kind: WorkspaceKind;
	/** Branch for a worktree, or the ref a read-only member checks. */
	branch?: string;
	path?: string;
}

/** Token use and cost, in Pi's categories: `input` is uncached prompt tokens. */
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costUsd: number;
}

export const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };

export const addUsage = (a: Usage, b: Usage, sign = 1): Usage => ({
	input: a.input + sign * b.input,
	output: a.output + sign * b.output,
	cacheRead: a.cacheRead + sign * b.cacheRead,
	cacheWrite: a.cacheWrite + sign * b.cacheWrite,
	costUsd: a.costUsd + sign * b.costUsd,
});

/** Prompt tokens of every kind, for display. */
export const promptTokens = (u: Usage): number => u.input + u.cacheRead + u.cacheWrite;

/** Pi's usage record (an assistant message's, a compaction's) as a Usage. */
export interface PiUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}
export const fromPiUsage = (u: PiUsage | undefined): Usage => ({
	input: u?.input ?? 0,
	output: u?.output ?? 0,
	cacheRead: u?.cacheRead ?? 0,
	cacheWrite: u?.cacheWrite ?? 0,
	costUsd: u?.cost?.total ?? 0,
});

/**
 * A session's total usage from its entries, summed the way Pi's get_session_stats does: assistant
 * and tool-result messages, usage entries, and compaction and branch summaries.
 */
export function sessionUsage(
	entries: readonly { type: string; usage?: PiUsage; message?: { role?: string; usage?: PiUsage } }[],
): Usage {
	let total = ZERO_USAGE;
	for (const e of entries) {
		if (e.type === "usage" || e.type === "compaction" || e.type === "branch_summary")
			total = addUsage(total, fromPiUsage(e.usage));
		else if (e.type === "message" && (e.message?.role === "assistant" || e.message?.role === "toolResult"))
			total = addUsage(total, fromPiUsage(e.message.usage));
	}
	return total;
}

export interface MemberView {
	id: MemberId;
	role: MemberRole;
	state: MemberState;
	/** One-line description of what the member is doing now. */
	activity: string;
	workspace: Workspace;
	brief: string;
	usage: Usage;
	/** Tokens in the member's current Pi context. */
	contextTokens: number;
	/** Highest post number the member has read. */
	readCursor: number;
	lastPost?: number;
	lastPostAt?: number;
	wakes: number;
	toolErrors: number;
	/** Set by the monitor when it flags this member. */
	flagged?: boolean;
}

/**
 * What a post is. `reject` refuses the request it refs (A2A's rejected): it says what the request
 * lacks and recommends the fix, and goes to whoever asked.
 */
export type PostKind = "brief" | "result" | "message" | "reject" | "system" | "alert";

export interface BoardEntry {
	seq: number;
	ts: number;
	from: MemberId | "system" | typeof USER;
	to: MemberId[];
	kind: PostKind;
	text: string;
	/** Post this one answers or refers to. */
	ref?: number;
	/** The agent that this post introduces to those it is for (introduction.ts), by its name on this host. */
	introduces?: MemberId;
	/** Of a brief: it hands the whole of its author's task on, the one its `ref` leads to (board/work.ts). */
	whole?: true;
	/** Of a brief: by when it is needed, in ms. */
	due?: number;
	/** Of a brief that asks for a review: what to check. Of a result that answers one: what was found (board/review.ts). */
	review?: string;
	/** The copy of its author's work that it sends to those it is to: "commit <sha>" or, without git, "files <hash>" (ns.ts). */
	copy?: string;
	/** The space that it founds with those it is to, or agrees to use (ns.ts). */
	share?: string;
	/** Of a brief: those of `to` that it does not ask for the work. Its text only names them, or its work concerns them. */
	told?: MemberId[];
	/** Members the post wakes, when the board's wake rules reach beyond `to` (threads, channel). */
	wake?: MemberId[];
	/**
	 * The post as a signed Nostr event (identity.ts): its id, its author's key, when the author
	 * signed it, its tags and its signature. The event's kind is the post's kind and its content
	 * the post's text.
	 */
	nostr?: PostSignature;
}

/** What a post's Nostr event adds to the post. */
export interface PostSignature {
	id: string;
	pubkey: string;
	created_at: number;
	tags: string[][];
	sig: string;
}

/** The single model binding every member shares. */
export interface HostedModel {
	/** Pi provider id, e.g. `llamacpp`. */
	provider: string;
	/** Model id without the provider suffix, e.g. `qwen3.5-9b`. */
	model: string;
	/** HF router provider pin (the `:provider` suffix of a `huggingface` model id). Empty means unpinned. */
	pin?: string;
	/** Human label for the route: `HF router` for `huggingface`, else the provider id. */
	route: string;
	contextWindow: number;
	maxOutputTokens: number;
	/** USD per million tokens. */
	price: { input: number; output: number };
}

export interface StallAction {
	key: string;
	label: string;
	description: string;
}

export interface StallReport {
	member: MemberId;
	detectedAt: number;
	/** Time since the member last posted. */
	silentForMs: number;
	summary: string;
	/** Rules that fired, e.g. `same tool ≥ 3×`. */
	rules: string[];
	/** Who is waiting on whom. */
	waitingOn: Record<MemberId, string>;
	unread: number[];
	alertSeq: number;
	actions: StallAction[];
}

export interface PlanMember {
	id: MemberId;
	role: MemberRole;
	workspace: Workspace;
	brief: string;
}

export interface SwarmPlan {
	id: string;
	goal: string;
	model: HostedModel;
	members: PlanMember[];
	boardPath: string;
	estimatedCostUsd?: number;
	/**
	 * The folder is not in a git repository: each member works in a subfolder of its own
	 * (workspace kind "folder"), with no worktrees, team branch or merge, and the subfolders are
	 * copied into swarm-output/ at the end of the run.
	 */
	noGit?: boolean;
	/**
	 * The repository has no commits yet: worktrees branch from a snapshot of the working tree, and
	 * every editing member gets one (there is no shared checkout to land work from).
	 */
	snapshot?: boolean;
	/**
	 * What the user's checkout has that its last commit does not, when the plan was made: a few of the
	 * files. Worktrees branch from that commit, so the members in one start without them.
	 */
	uncommitted?: string;
	/**
	 * No agent coordinates the run, and the plan has no coordinator among its members. Its briefs are
	 * the user's, who starts it; the members share the work out among themselves; and it ends by itself
	 * once that is done and checked. The agent of the user's session is among its members then, with the
	 * role `session`. The run neither needs it nor waits for it.
	 */
	noCoordinator?: boolean;
	/** Whose session the run is started from, when Pi was opened as another agent than DEFAULT_AGENT. */
	session?: MemberId;
	/** What the user asked for, in their own words (request.ts), which the goal and the briefs only sum up. */
	request?: string;
}

/**
 * What a run tells an agent about itself, for the agent's own program to make its prompt of (teamwork.ts). A member's
 * reads it as it starts, from a file of the member's own in the run's folder, `facts/<id>`.
 */
export interface RunFacts extends SwarmPlan {
	runId: string;
	/** The top of the user's checkout, or their project folder. */
	root: string;
	/** The branch that the members land their commits on, in a git repository. */
	branch: string;
	/** Who checks the work now: the first verifier that runs, or whoever leads the run when it has none. */
	checker: MemberId;
	/** Who adjusts a request that was refused: those whose card lists the skill of writing specs (card.ts). */
	specWriters: MemberId[];
}

/** What it tells the agent of the user's session, in whose process it runs: also when that agent may end it, as things are now. */
export interface SessionFacts extends RunFacts {
	/** The rule for swarm_finish. */
	finish: string;
	/** What to do on the sign-off of the work. */
	finishNow: string;
}

export interface SwarmSnapshot {
	plan: SwarmPlan;
	phase: "planned" | "running" | "stalled" | "done" | "stopped";
	startedAt: number;
	now: number;
	members: MemberView[];
	posts: BoardEntry[];
	stall?: StallReport;
	/** Monitor's last check, for the tray. */
	monitorCheckedAt?: number;
}

export const fullModelId = (m: HostedModel): string => (m.pin ? `${m.model}:${m.pin}` : m.model);

export const totals = (members: readonly MemberView[]): Usage =>
	members.reduce((acc, m) => addUsage(acc, m.usage), ZERO_USAGE);
