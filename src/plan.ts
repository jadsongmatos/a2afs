// Turning the coordinator's swarm_plan call into a SwarmPlan bound to the session's model.
import { ALL, DEFAULT_AGENT, type HostedModel, type MemberId, type PlanMember, type SwarmPlan, USER } from "./types.ts";

/** The parts of Pi's model object the swarm needs. */
export interface SessionModel {
	id: string;
	provider: string;
	contextWindow?: number;
	maxTokens?: number;
	cost?: { input?: number; output?: number };
}

/** What is asked of one member, before it has an entry in a plan. */
export interface MemberInput {
	id: string;
	role: "worker" | "verifier";
	brief: string;
	workspace?: "worktree" | "shared" | "readonly";
}

export interface PlanInput {
	id: string;
	goal: string;
	members: MemberInput[];
}

const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** The session's model as the swarm sees it. An HF router id like `org/model:provider` splits into model and pin. */
export function hostedModelFrom(m: SessionModel): HostedModel {
	const i = m.id.lastIndexOf(":");
	const suffix = i > 0 ? m.id.slice(i + 1) : "";
	const pinned = m.provider === "huggingface" && suffix && !THINKING.has(suffix) && !suffix.includes("/");
	return {
		provider: m.provider,
		model: pinned ? m.id.slice(0, i) : m.id,
		...(pinned ? { pin: suffix } : {}),
		route: m.provider === "huggingface" ? "HF router" : m.provider,
		contextWindow: m.contextWindow ?? 0,
		maxOutputTokens: m.maxTokens ?? 0,
		price: { input: m.cost?.input ?? 0, output: m.cost?.output ?? 0 },
	};
}

export const slug = (s: string): string =>
	s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 32)
		.replace(/-+$/, "") || "swarm";

/** Rough planning estimate: ~60k input and ~8k output tokens per member over a run, at uncached rates. */
export function estimateCost(model: HostedModel, members: number): number {
	return (members * (60_000 * model.price.input + 8_000 * model.price.output)) / 1e6;
}

/**
 * Where a run's members can work: whether in a git repository, whether that has no commits yet, and what
 * the user's checkout has that its last commit does not.
 */
export interface GitState {
	git?: boolean;
	snapshot?: boolean;
	uncommitted?: string;
}

/**
 * The board's authors that are no members of a plan's, each with a key of its own (identity.ts). Two are the
 * agent of the user's own session: the coordinator, and default, the agent of the folder that Pi is open in
 * (default-agent.ts).
 */
export const AUTHORS: ReadonlySet<string> = new Set(["coordinator", DEFAULT_AGENT, "monitor", USER, "system"]);

/**
 * Names no member may have: those authors'; none, who reads the run's files without a key; main, the last
 * part of the team branch's name; and all, which is everyone.
 */
export const RESERVED: ReadonlySet<string> = new Set([...AUTHORS, "none", "main", ALL]);

/**
 * A member's entry in a plan, from what is asked of it, for the members a run starts with and for one
 * that joins it later. `team` are the members the plan has already. With git false (the folder is not
 * in a git repository) it gets a subfolder of its own, whatever was asked for: worktrees need a
 * repository. With snapshot (a repository with no commits) a shared member gets a worktree: the
 * user's checkout has no history to land work on. `session` is the agent of the user's session
 * (SwarmPlan.session), which has its own part in the run and is no member beside.
 */
export function planMember(
	input: MemberInput,
	team: readonly PlanMember[],
	opts: GitState & { session?: MemberId } = {},
): PlanMember {
	if (!/[a-z0-9]/i.test(input.id)) throw new Error("A member's id needs letters or digits, such as docs-writer");
	const id = slug(input.id);
	if (RESERVED.has(id)) throw new Error(`@${id} is a name swarmfs uses itself: give the member another id`);
	if (id === opts.session) throw new Error(`@${id} is the agent of the user's own session: give the member another id`);
	if (team.some((m) => m.id === id)) throw new Error(`@${id} is taken: give the member an id of its own`);
	const brief = input.brief.trim();
	if (!brief) throw new Error(`@${id} needs a brief: what it is to do, and what done looks like`);
	const asked = input.workspace ?? (input.role === "verifier" ? "readonly" : "worktree");
	const kind = opts.git === false ? "folder" : opts.snapshot && asked === "shared" ? "worktree" : asked;
	return {
		id,
		role: input.role,
		workspace: kind === "worktree" ? { kind, branch: `swarm/${id}` } : { kind },
		brief,
	};
}

/**
 * Who gives out a plan's work and gets its sign-off: the coordinator or, in a run without one, the
 * user who starts it.
 */
export const leadOf = (plan: Pick<SwarmPlan, "noCoordinator">): MemberId => (plan.noCoordinator ? USER : "coordinator");

/** The coordinator's own entry in a plan: the session that the run is started from. */
const coordinatorEntry = (git: boolean): PlanMember => ({
	id: "coordinator",
	role: "coordinator",
	workspace: { kind: "session" },
	brief: git
		? "Relays the user's instructions, answers questions and proposes the merge when @verifier signs off."
		: "Relays the user's instructions, answers questions and finishes the run when @verifier signs off.",
});

/** The entry of the session's agent in a plan that has no coordinator. */
const sessionEntry = (id: MemberId): PlanMember => ({
	id,
	role: "session",
	workspace: { kind: "session" },
	brief: "Answers the user in their own Pi session, and the team when it is asked. It has no part of the team's work.",
});

/** Whether an entry of a plan is the user's own session, and no process of its own. */
export const isSession = (m: Pick<PlanMember, "role">): boolean => m.role === "coordinator" || m.role === "session";

/** The agent that the user's session is in a run of this plan. */
export const sessionOf = (plan: Pick<SwarmPlan, "noCoordinator" | "session">): MemberId =>
	plan.noCoordinator ? (plan.session ?? DEFAULT_AGENT) : "coordinator";

/**
 * Bind a swarm_plan call to the session's model (see planMember for where each member works). With
 * `coordinator` false, no agent coordinates the run (withoutCoordinator). `session` is the agent that Pi
 * was opened as, if not the folder's own. `request` is what the user asked for, in their own words: never
 * the call's to say.
 */
export function buildPlan(
	input: PlanInput,
	model: HostedModel,
	opts: GitState & { coordinator?: boolean; session?: MemberId; request?: string | undefined } = {},
): SwarmPlan {
	const git = opts.git ?? true;
	const id = slug(input.id || input.goal);
	const members: PlanMember[] = [coordinatorEntry(git)];
	for (const m of input.members) members.push(planMember(m, members, opts));
	if (!members.some((m) => m.role === "worker")) throw new Error("A swarm needs at least one worker");
	members.push({
		id: "monitor",
		role: "monitor",
		workspace: { kind: "none" },
		brief: "Rule-based checks for stalls and missed wakes; no model calls.",
	});
	const plan: SwarmPlan = {
		id,
		goal: input.goal.trim(),
		model,
		members,
		boardPath: `.pi/swarms/${id}-…/`,
		estimatedCostUsd: estimateCost(model, withModel(members)),
		...(git ? {} : { noGit: true }),
		...(git && opts.snapshot ? { snapshot: true } : {}),
		...(git && opts.uncommitted ? { uncommitted: opts.uncommitted } : {}),
		...(opts.session && opts.session !== DEFAULT_AGENT ? { session: opts.session } : {}),
		...(opts.request ? { request: opts.request } : {}),
	};
	return opts.coordinator === false ? withoutCoordinator(plan) : plan;
}

/** What a plan's members start without of the user's checkout: those in worktrees have its last commit. */
export const startsWithout = (plan: SwarmPlan): string | undefined =>
	plan.members.some((m) => m.workspace.kind === "worktree") ? plan.uncommitted : undefined;

/** How many of a plan's members run a model for it. The session's agent does so only when it is asked something. */
const withModel = (members: readonly PlanMember[]): number =>
	members.filter((m) => m.role !== "monitor" && m.role !== "session").length;

/** A plan with these members, and what it costs with them. */
const having = (plan: SwarmPlan, members: PlanMember[]): SwarmPlan => ({
	...plan,
	members,
	...(plan.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: estimateCost(plan.model, withModel(members)) }),
});

/**
 * The same plan with no coordinator (SwarmPlan.noCoordinator): the session it is started from takes part
 * in it as the agent it is. Its briefs are the user's then, so one that says to report to @coordinator
 * says @user.
 */
export function withoutCoordinator(plan: SwarmPlan): SwarmPlan {
	const members = plan.members
		.filter((m) => !isSession(m))
		.map((m) => ({ ...m, brief: m.brief.replace(/@coordinator\b/g, `@${USER}`) }));
	const own = sessionEntry(sessionOf({ ...plan, noCoordinator: true }));
	return { ...having(plan, [own, ...members]), noCoordinator: true };
}

/** The same plan with the session it is started from as its coordinator. */
export function withCoordinator(plan: SwarmPlan): SwarmPlan {
	const { noCoordinator: _, ...rest } = plan;
	if (plan.members.some((m) => m.role === "coordinator")) return rest;
	return having(rest, [coordinatorEntry(!plan.noGit), ...plan.members.filter((m) => !isSession(m))]);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Rewrite absolute paths into the repository (root) in the briefs as repo-relative ones: each
 * member works in its own worktree, and an absolute path would send its writes into the user's
 * checkout instead. Those in the user's own words are rewritten too, for the same reason. Returns the plan
 * and the ids of the members whose briefs changed.
 */
export function relativeBriefs(plan: SwarmPlan, root: string): { plan: SwarmPlan; changed: string[] } {
	const changed: string[] = [];
	const members = plan.members.map((m) => {
		const brief = relativeBrief(m.brief, root);
		if (brief === m.brief) return m;
		changed.push(m.id);
		return { ...m, brief };
	});
	const request = plan.request && relativeBrief(plan.request, root);
	if (!changed.length && request === plan.request) return { plan, changed };
	return { plan: { ...plan, members, ...(request ? { request } : {}) }, changed };
}

/** One brief, with its paths under `root` relative, as relativeBriefs makes them. */
export function relativeBrief(brief: string, root: string): string {
	const base = root.replace(/\/+$/, "");
	if (!base) return brief;
	return brief
		.replace(new RegExp(`${escapeRe(base)}/+`, "g"), "")
		.replace(new RegExp(`${escapeRe(base)}(?![\\w./-])`, "g"), "the repository root");
}

/** A compact swarm_plan call for the planning prompt, so a small model sees the arguments' shape. */
const planExample = (git: boolean, lead: string, session?: MemberId): string => {
	// No member has the name of the session's own agent, not even here.
	const worker = session === "worker-1" ? "worker-2" : "worker-1";
	const verifier = session === "verifier" ? "checker" : "verifier";
	return JSON.stringify({
		id: "fix-parser",
		goal: "…",
		members: [
			{
				id: worker,
				role: "worker",
				brief: git
					? `Owns src/parser.py; done when tests/test_parser.py passes; then @mention @${verifier} with the SHA.`
					: `Owns parser.py in its folder; done when test_parser.py passes; then @mention @${verifier} with the files.`,
			},
			{
				id: verifier,
				role: "verifier",
				brief: git
					? `Runs the committed tests as they are on each handed-off commit, then runs the program on a real input for each requirement of the goal; signs off to @${lead} naming the SHA only if all pass.`
					: `Runs the workers' tests as they are on each handoff, then runs the program on a real input for each requirement of the goal; signs off to @${lead} naming the files only if all pass.`,
			},
		],
	});
};

/** What a plan depends on: whether the folder is in git, whether the run has a coordinator, and who this session is in it. */
export interface PlanningOptions {
	git?: boolean;
	coordinator?: boolean;
	session?: MemberId;
}

/** How two workers write to one file, for their briefs. A planner that only heard of a space took this folder for one. */
const inOneFile = (last: string): string[] => [
	"Two workers that must write to one file while they work do it in a space, a folder of the run that only",
	"they have: one offers it to the other in a post with share set to a name, and the other agrees in a post",
	`with the same share. Say in both briefs the name, who offers it, and who ${last} once it is done.`,
];

/** How this session's agent plans a swarm: the same whether the user asked for one, or only for the work (always.ts). */
export const howToPlan = (opts: PlanningOptions = {}): string[] => [
	"Use at most 3 read or ls calls first, just enough to split the work. Then your reply must be one swarm_plan",
	"tool call with a short id, the goal, and 2-4 members: workers that each own distinct files, and one verifier",
	"that runs the committed tests and checks each requirement of the goal on the real program. Each brief names the owner's files, what done looks like, and who to @mention when finished. Every file the goal asks for, one with the answer too, has an owner among the workers: the verifier delivers none.",
	"Where the user or AGENTS.md says which agent does the work, that agent is the member: its name is the id, and",
	"not worker-1.",
	"Leave out of the briefs what you think a result will be, unless the goal gives it: a wrong guess makes right work look faulty.",
	'A plan written as text does nothing: no swarm exists until swarm_plan returns "Started swarm".',
	"Nor can you write to another agent until then: post_message, the tool for it, comes with the swarm, so do not",
	"look for a way. When one has to be asked something before the work starts, also one that works in another",
	`project, plan the swarm first all the same. ${opts.coordinator === false ? "A member asks it on the board, as its brief says." : "You ask it on the board as soon as the swarm runs."} It`,
	"answers from where it works, so it is no member here for that. Say in the brief of each member that needs the",
	"answer that it waits for it.",
	`Example arguments: ${planExample(opts.git !== false, opts.coordinator === false ? USER : "coordinator", opts.session)}`,
	...(opts.session ? [`You are @${opts.session} yourself, in this session, so no member may have that id.`] : []),
	...(opts.coordinator === false
		? [
				"The run will have no coordinator: once it starts, nobody hands out more work, and it ends by itself",
				"when every member is done and the work is checked. So each brief must stand on its own: say whose",
				"part the member needs, who needs its part, and what to do when a part is late or wrong.",
			]
		: []),
	...(opts.git === false
		? [
				"This folder is not a git repository: each member will work in a subfolder of its own, with no",
				"branches or commits, and may read this folder but not write in it. No member sees another's files",
				"until that one sends it a copy, so say in the briefs who needs whose. Give each worker distinct",
				"outputs, named by their path in its own subfolder. At the end, the subfolders are copied into",
				"swarm-output/ here.",
				...inOneFile("saves the file in its own subfolder"),
			]
		: [
				"Name files by their path relative to the repository root (src/app.py), never by absolute path:",
				"each member works in its own checkout, so an absolute path would point outside it. What a member has",
				"landed on the team's branch is there for all, and the rest only for those it sends a copy. A worker",
				"can review another's work only once that one has sent it a copy, landed or not: say so in both briefs.",
				...inOneFile("lands the file"),
			]),
];

/** What /swarm <goal> asks of this session's agent. */
export const planningPrompt = (goal: string, opts: PlanningOptions = {}): string =>
	[`Plan a swarm for this goal: ${goal}`, "", ...howToPlan(opts), "Do not start editing yourself."].join("\n");
