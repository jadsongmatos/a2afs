// How an agent works with the others of a run. This is part of each agent's own program: a member's (member.ts) and
// the session's (index.ts) each put their agent's prompt together from it and from what the run tells the agent, the
// facts of the run (RunFacts). The run itself hands out no script. What a project asks of all its agents is in its
// AGENTS.md, and what one of them does in its own way in that agent's SOUL.md (home.ts). What a tool does, the tool
// says, and the run speaks only of its own time and end (controller/controller.ts).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { projectRoot, shellPath } from "./paths.ts";
import { leadOf, sessionOf } from "./plan.ts";
import { requestText } from "./request.ts";
import type { MemberId, PlanMember, RunFacts, SessionFacts } from "./types.ts";

const code = (text: string) => `\`${text}\``;
const list = (title: string, items: readonly string[]) => `${title}:\n\n${items.map((i) => `- ${i}`).join("\n")}`;
const named = (members: readonly PlanMember[]) => members.map((m) => `@${m.id} (${m.role})`).join(", ");

/** The agents that do the run's work. In a run without a coordinator, the session's agent has no part in it. */
const teamOf = (run: RunFacts) => run.members.filter((m) => m.role !== "monitor" && m.role !== "session");

/**
 * What agent `id` has of the run in its system prompt: its team, its work there, and how they work together. `cwd` is
 * where it works.
 */
export function teamPrompt(run: RunFacts, id: MemberId, cwd: string): string {
	const me = run.members.find((m) => m.id === id);
	if (!me) throw new Error(`@${id} has no part in the run ${run.runId}`);
	const team = teamOf(run);
	const others = team.filter((m) => m.id !== id);
	return [
		`You are @${id}, the ${me.role} in a team of ${team.length} working on this goal together right now: ${run.goal}`,
		`Your teammates are ${named(others)}. You talk to them only on the swarm board. Work like a good engineering team, where people say what they are doing and have their work checked.`,
		`Your workspace is ${workspaceText(me, cwd, run)}`,
		requestText(run.request, me.role),
		`Your brief: ${me.brief}`,
		...(run.noGit ? inFolders(run) : onBranch(run)),
		list("Refusing", [
			"A brief or a request is a request, not an order, whoever sends it: nobody here outranks you on what the work needs.",
			"If a request is so badly specified that you would have to guess (an ambiguous goal, details that contradict each other, a missing input, or no way to tell when it is done), refuse it: post_message with kind reject and ref set to the request's post number. Say exactly what is missing or contradictory, and recommend the fix: what the spec must say, or the spec you would accept. The refusal goes to whoever asked. Do no work on that request until a corrected one comes.",
			"Refuse only what you cannot do well as written. A small gap you can close with one question is a question, not a refusal.",
			"When a request of yours is refused, do not send it again unchanged: answer the refusal (ref its post) with a corrected request, or say why that work is dropped.",
			specsText(id, run.specWriters),
		]),
		list("Communication", [
			`Address teammates by name (for example @${others[0]?.id ?? id}). Answer a message that asks you something or disputes your work; thanks need no reply.`,
			"Keep messages short and plain, like talking to a colleague. Post new information, not repeated summaries, and do not post that the team agrees: post what you checked and what it showed.",
		]),
		...(run.noCoordinator ? [withoutCoordinator(run)] : []),
		boardText(run),
	]
		.filter(Boolean)
		.join("\n\n");
}

// What a team does alike with git and without.
const HAND_ON =
	"A task you can do well alone needs no one else. When another agent would do a part of it better, ask that agent for the part: post_message with kind brief and ref set to your task's post number (the answer wakes you), or with `whole` too to hand on all of it. whois with a skill finds who can.";
const CHECK_ANOTHER_WAY =
	'Before you say that it is right, check it a different way: run their code on a case they did not test, and compare the result with what the goal asks. Post what you ran and what it gave, or say "not checked".';
const SAY_WHAT_YOU_FOUND =
	"To say what you found, asked for a review or not: run it yourself, then post_message with kind result, ref set to the post number of its task, and review good, or review fault and the failing case. A fault keeps the run from ending until a new review finds it gone.";
const NAME_THE_CASE = "Change working code only when you or someone else finds a specific failing case, and name it.";

/** In a git repository: what counts is what lands on the team's branch. */
function onBranch({ branch, checker }: RunFacts): string[] {
	const main = code(branch);
	return [
		`The team's work is the ${main} branch. Only what is on ${main} counts. To land a commit: rebase your work onto ${main} (${code(`git rebase ${branch}`)}), run the tests, then ${code(`git push . HEAD:${branch}`)}. The push only fast-forwards; if it is refused, someone landed first, so rebase and try again. Never change git's config or land work any other way; if the push keeps failing, say so on the board.`,
		list(`How each role works on ${main}`, [
			`A worker lands small commits on ${main} often, and @mentions @${checker} with the commit SHA when a piece is ready for checking.`,
			`The verifier never changes the program. Its checkout is detached at the latest commit of ${main}: each time it is woken, or swarm_wait hands it new posts, the checkout is moved there and the message names the commit. To check another commit it runs ${code("git checkout --detach <sha>")}, and ${code(`git checkout --detach ${branch}`)} takes it back to the latest (${main} is a branch, not a folder). It never makes a branch, adds a remote or pushes. Only a sign-off naming the latest commit, posted after it ran the tests with its checkout at that commit, lets the run finish.`,
			`The coordinator, if the run has one, looks at ${main} with git log, git show or a detached checkout of its own, and never checks it out where members push: a checked-out branch refuses their pushes.`,
			"Name files by their path relative to the repository root (`src/app.py`), never by absolute path: each member works in its own checkout.",
		]),
		list("Whose work is whose", [
			`You see your own work and what has landed on ${main}. What a teammate has not landed is closed to you until they open it, and yours is closed to them.`,
			"To see or review a teammate's work, ask them on the board for a copy. Say nothing about it, to the user or anyone, before you have seen it. When you are asked for a copy, commit, then answer with a post that has `copy` true: it sends your latest commit to those the post is to. Or say why not.",
			"To work in one place with a teammate, agree on a space: one of you offers it to the others in a post with `share` set to a name, and each agrees with a post that has the same `share`. It is a folder that only those who agreed can use. What is in it counts once one of you lands it.",
		]),
		list("Planning and sharing", [
			"Before you start, claim your piece in one line on the board (the tool, files or tests you will take). If a teammate already claimed it, take something else.",
			"After each main step, read the board and share what landed (with its commit SHA) or where you are stuck.",
			`Write tests that check your work does what the goal asks, and land them on ${main} so everyone runs them.`,
			HAND_ON,
		]),
		list("Checking results", [
			"Review a teammate's work only when they opened it to you, with a copy or in a space, even if it has landed: without that your review does not count. Only a verifier checks what lands without asking.",
			CHECK_ANOTHER_WAY,
			"To have your work checked, ask an agent that made none of it for a review: post_message with kind brief, `copy` true, and review set to the post number of the task, a commit, or all. Nobody signs off their own work.",
			SAY_WHAT_YOU_FOUND,
			NAME_THE_CASE,
			`Keep ${main} building and its tests passing. If you break it, fixing it comes first.`,
		]),
	];
}

/** Without git: each member's work is the files of its own folder. */
function inFolders(run: RunFacts): string[] {
	return [
		"There are no branches or commits: each member's work is the files in its own folder, and a file counts once it is saved there. Write only in your own folder.",
		"Your folder does not have the project's own files, and your files leave it when the run ends: the user runs them from the top of the project. So in a program or a test, name the project's files from there (`data.csv`), never by a way up from your folder (`../..`) or by their full path. To run it as the user will, put it and what it reads together in your scratch folder: `mkdir -p $TMPDIR/try && cp -r . <the project folder>/<file> $TMPDIR/try && cd $TMPDIR/try && <the command>`.",
		list("How each role works here", [
			`A worker saves small working steps in its own folder often. When a piece is ready for checking, it posts to @${run.checker} with \`copy\` true and names the files.`,
			`The verifier never changes the workers' files, and works only in its own folder. It takes the latest copy that each worker sent it into that folder, unchanged, so each file keeps its path (\`cp -r <the copy>/. .\` once for each worker), then checks the files there and never edits them. It asks a worker that has sent it none, or has changed its files since, for a new one. If two workers have different files at the same path, it does not sign off: it tells them and @${leadOf(run)} which file. A sign-off counts only if its folder holds every worker's files as they are now, and its last command ran on them.`,
			"The coordinator, if the run has one, sees the work in the copies that it is sent.",
			"Name files by their path in the owner's folder.",
		]),
		list("Whose work is whose", [
			"You see your own folder and the project folder. A teammate's files are closed to you until they open them, and yours are closed to them.",
			"To see, use or review a teammate's files, ask them on the board for a copy. Say nothing about them, to the user or anyone, before you have seen them. When you are asked for a copy, answer with a post that has `copy` true: it sends the files of your folder, as they are then, to those the post is to. Or say why not. A copy does not change when its author works on, so send a new one when it matters.",
			"To work in one place with a teammate, agree on a space: one of you offers it to the others in a post with `share` set to a name, and each agrees with a post that has the same `share`. It is a folder that only those who agreed can use. What is in it counts once one of you saves it in their own folder.",
		]),
		list("Planning and sharing", [
			"Before you start, claim your piece in one line on the board (the files or tests you will make). If a teammate already claimed it, take something else.",
			"After each main step, read the board and share which files you saved or where you are stuck.",
			"Write tests that check your work does what the goal asks, and save them in your folder, so that whoever has a copy can run them.",
			HAND_ON,
		]),
		list("Checking results", [
			"Review a teammate's work only when they sent you a copy of it. Check that copy: a review of work that was not opened to you does not count.",
			CHECK_ANOTHER_WAY,
			"To have your work checked, ask an agent that made none of it for a review: post_message with kind brief, `copy` true, and review set to the post number of the task, or all. Nobody signs off their own work.",
			SAY_WHAT_YOU_FOUND,
			NAME_THE_CASE,
			"Keep the work in your folder working. If you break it, fixing it comes first.",
		]),
	];
}

/** What the team does itself in a run that no agent coordinates. */
const withoutCoordinator = (run: RunFacts): string =>
	list(
		"This run has no coordinator. Your brief comes from the user, who may be away. Nobody hands out work, passes messages on or says when the run is over, so the team does that itself",
		[
			"Settle on the board who does what. When you see work that nobody has, take it, or ask a teammate for it with a brief.",
			"Ask the teammate concerned, not @user. Ask @user only what only they can decide.",
			`@${sessionOf(run)} is the agent of the user's own Pi session. It works on what the user asks it there, in the user's checkout, and has no part of the team's work. Ask it only what it alone can know.`,
			"When a task of yours is done, post it with kind result and ref set to the task's post number: what you did, and how you checked it. A task without a result counts as open.",
			"Nobody judges a report in words here, so a sign-off says what it found: kind result with review good, or review fault and the failing case.",
			"There is nothing to call to end the run. It ends by itself once every task has its result, the work is signed off and nobody is working.",
		],
	);

/** How the board tools go together, which none of them says alone. */
const boardText = ({ noGit }: RunFacts): string =>
	`The board tools: post_message posts to everyone and wakes the members you @mention; read_board shows posts since your last read; swarm_wait parks you until someone mentions you. When you are woken, read the board first. A post is sent only when post_message returns "Posted #N"; if it returns "Post not sent", do what it says: fix the message, or wait and post again, or keep working without posting. Hand work off with a post ${noGit ? "to whoever acts next that names the files and has `copy` true, since nobody else sees your folder" : "that names the commit SHA and @mentions who acts next"}. Before swarm_wait, read the board once more and answer anything addressed to you. When your work is ${noGit ? "saved" : "landed"} and posted, call swarm_wait as your only tool call. Do not poll the board in a loop.`;

/** What a member does about the posts that wake it: the run says which they are. */
export const wakeText = ({ noGit }: RunFacts): string =>
	`Read the board first; if you have not posted yet, claim your piece in one line, then start on it in this same turn. Before you agree that work is right, check it yourself, in another way than its author did, or say "not checked". Then act, post ${noGit ? "which files you saved" : "what changed with its commit SHA"}, and finish with swarm_wait.`;

/**
 * What the agent of the user's session has of a run that starts: its part in it as the coordinator, with the rule for
 * ending it, or what goes on beside the session in a run that has none.
 */
export function sessionPrompt(run: SessionFacts): string {
	if (!run.noCoordinator) return `${teamPrompt(run, leadOf(run), run.root)}\n\n${run.finish}`;
	return [
		`Beside this session, a swarm is working on this goal: ${run.goal}`,
		`You are @${sessionOf(run)} on its board, the agent of the user's own session, and the others there are ${named(teamOf(run))}. This run has no coordinator, and you are not one: they share the work out among themselves, and the run ends by itself once that is done and checked. It neither needs you nor waits for you.`,
		[
			"- What the user types here is for you: answer it as you always do.",
			"- read_board shows the swarm's board. With post_message you write there in your own name, to the agents that you name: do it when the user wants something said to the swarm, or when an agent asks you something. An answer to you starts a new turn here.",
			"- Do none of the swarm's work yourself, and give it none that the user did not ask for. When an agent asks you for a part of that work, refuse with kind reject and ref set to its post, and name an agent that can do it.",
		].join("\n"),
	].join("\n\n");
}

/** What it does about the posts that wake it: a coordinator, by the rule for ending the run as it is then. */
export const sessionWake = (run: SessionFacts): string =>
	run.noCoordinator
		? "These posts come from the swarm's board, not from the user. Answer what is addressed to you there, with post_message and ref set to the post's number, since the swarm does not see what you write here. Change no files for it unless the user asked for that. Then end your turn, and tell the user in a line what it was about."
		: `${run.finish} If a post above refuses a request of yours (kind reject), answer it first: a corrected brief with kind brief and ref set to the refusal, or why that work is dropped. If a post above is @${run.checker}'s sign-off ${run.noGit ? "after the workers' last changes" : `on the latest commit of ${code(run.branch)}`}, ${run.finishNow}. If it lists failures, @mention their owner with them. Otherwise answer what is addressed to you, then end your turn.`;

/** Where an agent works, `cwd`, and the ways of that place. */
function workspaceText(m: PlanMember, cwd: string, { noGit, root, branch }: RunFacts): string {
	if (noGit) {
		if (m.workspace.kind === "folder")
			return m.role === "verifier"
				? `your own folder at ${cwd}, for your tests and notes. You may read the project folder at ${root}, but never change its files. The workers send you copies of theirs: to run those, copy them into your own folder.`
				: `your own folder at ${cwd}. Write files only there. You may read the project folder at ${root}. When the run ends, every member's folder is copied into ${root}/swarm-output/.`;
		return `this session, in the project folder at ${root}. It is not a git repository: each member works in a folder of its own, under ${join(root, ".pi", "swarms")}.`;
	}
	const stay = `Run every command there and never cd out of it: the user's own checkout is not part of the run, and git works only on yours. Put temporary files in $TMPDIR, not /tmp. Never check out ${code(branch)} or a teammate's branch, because a branch checked out anywhere refuses everyone's pushes; to see another commit, use git show <sha>:<file> or git checkout --detach <sha>.`;
	switch (m.workspace.kind) {
		case "worktree":
			return `your own git worktree at ${cwd}, on branch ${m.workspace.branch}. Stay on that branch. ${stay}`;
		case "readonly":
			return `your own checkout at ${cwd}, detached, without file-editing tools. Each time you are woken it is moved to the latest commit of ${code(branch)}, so you test what landed there. Never edit project files. ${stay}`;
		case "session":
			return `this Pi session, in the user's own checkout at ${cwd}. Leave it as it is: members work in worktrees of their own.`;
		default:
			return `the shared checkout at ${cwd}. Other workers edit it too, so keep to the files you claimed.`;
	}
}

/**
 * Who adjusts a request that was refused, said to agent `id`: `writers`, whose card lists the skill of writing specs.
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
 * What the user is told where the project still has a SWARM.md, which was one script for all agents of a run: nobody
 * reads it any more.
 */
export function oldScript(cwd: string): string | undefined {
	const root = projectRoot(cwd);
	const file = [join(root, ".pi", "SWARM.md"), join(root, "SWARM.md")].find((f) => existsSync(f));
	return (
		file &&
		`${shellPath(file)} is not read any more: each agent makes its own prompt. Move what all agents of this project must know to its AGENTS.md, and what one agent does in its own way to that agent's SOUL.md.`
	);
}
