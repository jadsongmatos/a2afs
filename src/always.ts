// The user need not ask for a swarm (SwarmPolicy.always). While none runs, this session's agent plans one
// for any work on the project's files, and does the rest itself: a question needs no team. The plan's
// dialog is still the user's: they start the swarm there, or have the work done in this session.
import { basename, sep } from "node:path";
import { changesRefusal } from "./guard.ts";
import { inProject, projectRoot } from "./paths.ts";
import { howToPlan, type PlanningOptions } from "./plan.ts";

/** Files of the project that only say how agents work in it: this session's to write, as those in .pi/ are. */
const FOR_AGENTS = new Set(["AGENTS.md", "AGENTS.override.md"]);

/** Whether a swarm's members would write this file, which a tool of this session names: it is one of the project's. */
export function isTeamWork(abs: string, cwd: string): boolean {
	const rel = inProject(abs, projectRoot(cwd));
	return rel !== undefined && !FOR_AGENTS.has(basename(rel)) && !rel.split(sep).includes(".pi");
}

/** Why this session's agent does not write such a file itself. */
export const TEAM_WORK =
	"Refused: a swarm does the work on this project's files, and the user starts it from your plan. Call swarm_plan now. They can also choose there that you do this work yourself.";

/**
 * Why it changes nothing in the project in the turn that a run ended in, unless the user asked it for something since the
 * run started. It is not told to plan: a small model wrote a member's file there, was told to plan a swarm for it, and
 * started the same one anew.
 */
export const RUN_ENDED =
	"Refused: the swarm has ended, and the user has asked you for nothing since it started, so change nothing in the project and plan no other swarm. What the members made is where the swarm left it: tell the user where, and end your turn.";

/**
 * Why it does not write one while a run goes, in a turn that the user did not ask it for anything in. In the
 * project's folder every member sees the file, and takes it for the project's own instead of asking for a copy.
 */
export const RUNS_WORK =
	"Refused: the swarm that is running does the work on this project's files, its members each in a workspace of their own. Do none of it here. Ask one of them with post_message, or end your turn now: their posts wake you. You write such a file yourself only when the user asks you to.";

/**
 * Why it runs no git command that changes the user's checkout in such a turn: a small model merged a worker's branch
 * into the user's while the run went. `team`: the branch that the members land their work on, if they do.
 */
export const runsGit = (sub: string, team?: string): string =>
	`Refused: git ${sub} changes the user's own checkout, and that is not yours to change while the swarm runs.${team ? ` What its members land is on \`${team}\`: look at it with git log or git show. The user takes it from there once the run has ended.` : ""} Run git ${sub} here only when the user asks you to.`;

/**
 * Why it does not run a bash command that by its own words changes the project: `files`, when it writes one of those
 * files, and what `git` says, by the name of a git command that changes the user's checkout, when that is refused too.
 */
export const commandRefusal = (
	command: string,
	cwd: string,
	files: string,
	git?: (sub: string) => string,
): string | undefined => changesRefusal(command, cwd, (abs) => (isTeamWork(abs, cwd) ? files : undefined), git);

/** Whether a reply ends with a question: then the turn is the user's, and a reminder to plan would be in its way. */
export const endsAsking = (reply: string): boolean => /\?[^\p{L}\p{N}]*$/u.test(reply);

/** What it is told of a run that no agent coordinates, on top of the run's own prompt: more work is that run's. */
export const MORE_WORK =
	"When the user asks for more work on the project's files while it goes, ask one of them for it: a post of kind brief makes it a task of the run.";

/** What it is told while no swarm runs. `here`: the user chose, in the last plan's dialog, to have the work done in this session. */
export const alwaysPrompt = (opts: PlanningOptions & { here?: boolean } = {}): string =>
	[
		"The user works with swarms: teams of agents that do the work, each in a workspace of its own. They do not have",
		"to ask for one. When they ask for work that makes or changes files of this project, however small, plan a",
		"swarm for it. They see the plan, and start it or have you do the work yourself. If you cannot tell what they",
		"want, ask them before you plan.",
		"What changes no file of the project is yours to do, with no swarm: answer questions, read, explain and review,",
		"run a command, use git. So are the files that only say how agents work here: AGENTS.md and those in .pi/.",
		"You can write to other agents only while a swarm runs. The user always can: they type @, its name and the text here.",
		...(opts.here
			? [
					"",
					"The user chose to have the last work done here, without a swarm. Go on with it yourself, and with what they",
					"ask of it later. Plan a swarm for other work.",
				]
			: []),
		"",
		"How to plan one:",
		...howToPlan(opts),
	].join("\n");
