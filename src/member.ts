// The extension each swarm member's Pi child loads (`pi --mode rpc -e src/member.ts`).
// It gives the member its board tools, each a few file operations on the run's file server
// (board/files.ts, over 9P): post_message, read_board, swarm_wait (a terminating call that parks
// the member) and whois, which says who a name on the board is, from the run and the member's
// contacts (contacts.ts). It also puts the member's prompt together: from its own SOUL.md and memory.md
// (home.ts), the project's AGENTS.md, and how it works in a team (teamwork.ts), with what the run tells it.
import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ASK_FIELDS, asked, askedWords, given, nextText, skillText } from "./asking.ts";
import { BoardFiles, userSocketOf } from "./board/files.ts";
import type { BoardPage } from "./board/store.ts";
import { asNow, type Contact, keepIntroduced, loadContacts, meetTeam, registryCards, whoisText } from "./contacts.ts";
import { copyNow } from "./copy.ts";
import { bashRefusal } from "./guard.ts";
import {
	homeOf,
	loadMemory,
	loadSoul,
	type Memory,
	memorySection,
	othersFiles,
	remember,
	type Soul,
	soulSection,
} from "./home.ts";
import { signerOf } from "./identity.ts";
import { thisComputer } from "./introduction.ts";
import { mailFor } from "./mail/maildir.ts";
import { namesIn, shownText } from "./message.ts";
import { closedCommits, closedWork, openedWords, readNs, shortWhat, spacesIn } from "./ns.ts";
import { inProject, inside, landsAt, ownCopy } from "./paths.ts";
import { commandsPrinted } from "./printed.ts";
import { Programs, runsCommands } from "./programs.ts";
import { OtherProjects } from "./projects.ts";
import { commandsRan } from "./ran.ts";
import { agentDir, Registry } from "./registry.ts";
import { repeats } from "./repeats.ts";
import { SUGGEST, SUGGEST_PARAMETERS, suggestedText, suggestionText } from "./suggestion.ts";
import { teamPrompt, wakeText } from "./teamwork.ts";
import { type ToolFile, toolFile } from "./tool-file.ts";
import type { BoardEntry, MemberRole, RunFacts } from "./types.ts";

export const ENV = {
	/** The dial string of the run's file server (unix!/path). */
	addr: "SWARMFS_ADDR",
	member: "SWARMFS_MEMBER",
	/** The run's id, for the member's contacts (contacts.ts). */
	run: "SWARMFS_RUN",
	/** The member's role, for its default soul when it has no SOUL.md of its own. */
	role: "SWARMFS_ROLE",
	/** The member's own Pi session folder; its teammates' are next to it. */
	session: "SWARMFS_SESSION",
	/** The file with what the run tells the member about itself (types.ts RunFacts). */
	facts: "SWARMFS_FACTS",
	/** The member's private scratch folder, the one place besides its workspace it may write. */
	scratch: "SWARMFS_SCRATCH",
	/** The run's branch namespace (`swarm/<run-id>/`), for a member with a worktree of its own. */
	refs: "SWARMFS_REFS",
	/** The member's own branch (unset for a read-only member, whose checkout stays detached). */
	own: "SWARMFS_OWN_BRANCH",
	/** The run's team branch. */
	team: "SWARMFS_TEAM_BRANCH",
	/** The file that lists every member's own branch, one per line, which grows when an agent joins: only its owner may move it. */
	branches: "SWARMFS_BRANCHES",
	/** The top of the user's checkout or project folder: the member's workspace has its own copy of those files. */
	project: "SWARMFS_PROJECT",
	/** The file that says what its teammates have opened to it of their work (ns.ts). */
	ns: "SWARMFS_NS",
	/** What it can send copies of (copy.ts): "commit", "files", or nothing for one that has no work of its own. */
	copies: "SWARMFS_COPIES",
	/** "1" when the run's agents may suggest new ones to the user. */
	suggest: "SWARMFS_SUGGEST",
	/** In a git repository, how it says where its last command ran: see Reports in ran.ts. */
	reportHead: "SWARMFS_REPORT_HEAD",
	/** Outside git, the folder whose files it says that of: "1" for a verifier's own, else a path (ran.ts). */
	reportFolder: "SWARMFS_REPORT_FOLDER",
} as const;

/** The members' own branches now; undefined when the list cannot be read, and then every branch of the run is someone's. */
function readBranches(): string[] | undefined {
	const file = process.env[ENV.branches];
	try {
		return file ? readFileSync(file, "utf8").split("\n").filter(Boolean) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The context files a member reads: AGENTS.md, in either case, and AGENTS.override.md, which stands
 * in for the AGENTS.md of its folder. Pi would also take a CLAUDE.md where a folder has no AGENTS.md.
 */
export const AGENTS_FILES: ReadonlySet<string> = new Set(["AGENTS.md", "AGENTS.MD", "AGENTS.override.md"]);

/** Only the AGENTS.md files among Pi's context files, in the order Pi found them. */
export const onlyAgentsMd = <T extends { path: string }>(files: readonly T[]): T[] =>
	files.filter((f) => AGENTS_FILES.has(basename(f.path)));

/**
 * Context files as a member names them. One of the user's checkout, which Pi finds in the folders above the
 * member's workspace `cwd` when that has none, goes by its path from the top of the project: shown an
 * absolute path there, models write their work there too.
 */
export const asInWorkspace = <T extends { path: string }>(files: readonly T[], cwd: string, project?: string): T[] =>
	files.map((f) => {
		const path = inside(cwd, f.path) ? undefined : inProject(f.path, project);
		return path ? { ...f, path } : f;
	});

/** Whom a post is to, and apart from them those that a brief only tells of the work of others. */
const readersOf = (e: BoardEntry) => {
	const list = (ids: readonly string[]) => ids.map((id) => `@${id}`).join(", ");
	return {
		to: list(e.to.filter((id) => !e.told?.includes(id))),
		told: e.told?.length ? [`only told: ${list(e.told)}`] : [],
	};
};

/** A post, as an agent reads it: with its own namespace, the file `ns`, it says where what the post opens to it is. */
export const formatEntry = (e: BoardEntry, ns?: string): string => {
	const { to, told } = readersOf(e);
	const introduces = e.introduces ? [`introduces @${e.introduces}`] : [];
	const re = e.ref ? [`re #${e.ref}`] : [];
	const about = [...re, ...askedWords(e), ...openedWords(e, ns), ...introduces, ...told].join(", ");
	return `#${e.seq} @${e.from}${to && ` → ${to}`} [${e.kind}]${about && ` (${about})`}\n${shownText(e.text)}`;
};

/**
 * post_message's result, for a post that its author gave as a `kind`. Members know that a post counts only with this
 * text (teamwork.ts).
 */
export const postedText = (e: BoardEntry, kind: string = e.kind): string => {
	const { to, told } = readersOf(e);
	const why = e.ref
		? "they had this work before you, and a brief cannot give it back"
		: "they have their brief from the plan, and a second one would ask for the same work twice";
	const as = kind === "brief" && e.kind === "message" ? `, as a message: ${why}` : "";
	const copy = e.copy ? `, with a copy of your ${e.copy.startsWith("files") ? "files" : shortWhat(e.copy)}` : "";
	return `Posted #${e.seq}${to && ` to ${to}`}${told.length ? ` (${told[0]})` : ""}${copy}${as}.${nextText(e)}`;
};

export const formatPage = (page: BoardPage, ns?: string): string =>
	page.entries.length ? page.entries.map((e) => formatEntry(e, ns)).join("\n\n") : `No posts after #${page.last}.`;

const text = (t: string) => [{ type: "text" as const, text: t }];
const withNote = (t: string, note?: string) => (note ? `${t}\n\n${note}` : t);

/**
 * Why a member's write or edit to `file` (tool-file.ts) is refused, or undefined when it is allowed:
 * members change files only in their own workspace (cwd: a worktree, its own folder, or the checkout a
 * shared member works in), in its private scratch folder and in the spaces that it shares with
 * teammates (ns.ts). The check follows symbolic links, so a link inside the workspace cannot point a
 * write elsewhere, and refuses files with other hard links, which an in-place write would change too.
 * A brief that names an absolute path into the user's checkout would otherwise send a worker's writes there.
 *
 * Best-effort: this stops accidental writes outside a member's folder through write and edit.
 * bash has its own check (guard.ts), which reads commands rather than confining them, and a path
 * changed between this check and the write is not caught. It is a guardrail against model
 * mistakes, not a sandbox.
 */
export function outsideWorkspace(
	{ path, abs }: ToolFile,
	cwd: string,
	scratch?: string,
	home?: string,
	project?: string,
	spaces: readonly string[] = [],
): string | undefined {
	const target = landsAt(abs);
	const roots = [cwd, ...(scratch ? [scratch] : []), ...(home ? [home] : []), ...spaces].map((r) => landsAt(r) ?? r);
	if (target && roots.some((r) => inside(r, target))) {
		const st = lstatSync(target, { throwIfNoEntry: false });
		if (st?.isFile() && st.nlink > 1)
			return `${path} has other hard links, so writing it would change files outside your workspace too. Write a new file instead.`;
		return undefined;
	}
	const where = `your workspace (${cwd})${scratch ? ` or your scratch folder (${scratch})` : ""}${spaces.length ? ` or a space you share (${spaces.join(", ")})` : ""}`;
	const rule = "Write only there, and name files by their path relative to your workspace.";
	return `${path} is outside ${where}${target ? "" : ", or goes through a broken symbolic link"}. ${ownCopy(abs, cwd, project) ?? rule}`;
}

/** What post_message's `introduces` is for, for members and the coordinator. */
export const INTRODUCES =
	"An agent, such as tester, that this post introduces to those it is for: they learn who it is, and whois tells them later that you introduced it. It is not woken unless `to` names it.";

/** The whois tool's texts, for members and the coordinator. */
export const WHOIS = {
	description:
		"Look up who a name on the board is: what it does in this run, its key, and, from your contacts, whether you have worked with it before or who introduced it to you. The board checks every post against its author's key before you read it, so a name on the board is who it says, and you never check a signature yourself. With `skill` in place of a name, it lists the agents that can do something, in this run and outside it. With your own name, it says in which other projects you are at work now, and how you stand there.",
	snippet: "Look up who a name on the board is",
	guidelines: [
		"Use whois when you are not sure who a name on the board is, or whether it is the agent you worked with before.",
		"Use whois with your own name before you say in which projects you work now: your notes do not know.",
	],
	name: "The name, such as worker-1 or @user, or your own",
	neither: "Give a name to look up, or a skill.",
	skill: "In place of a name: a skill, such as worker, for the agents that have it, in this run and outside it",
} as const;

/** The host registry's cards for `name` (registry.ts), for a name that is not in the run. */
export const hostCards = (name: string): string[] => registryCards(Registry.forAgentDir(agentDir()), name);

/** The remember tool's description, for members and the coordinator. */
export const REMEMBER = {
	description:
		"Keep a note in your memory.md, for later: each run or session of yours starts with your notes. Keep only what will help you then, such as a lesson you learned, how the user likes work done, or a fact about a project you keep working on. The day is added to it and, where your notes go with you to other projects, the project you are in. Not how far the work is now: in a run, that goes on the board.",
	snippet: "Keep a note in your memory.md for later",
	note: "One note, in a sentence or two",
} as const;

export default function memberExtension(pi: ExtensionAPI): void {
	const addr = process.env[ENV.addr];
	const member = process.env[ENV.member];
	if (!addr || !member) return;
	// The member's key, read once by its own process: it authenticates the connection and signs each
	// post. No tool reads it (home.ts othersFiles), so the model never sees it.
	const board = new BoardFiles(addr, member, signerOf(member));
	// What its commands leave running in the background ends with the member (programs.ts).
	const programs = new Programs();
	pi.on("session_shutdown", async (event) => {
		board.close();
		if (event.reason === "quit") await programs.end();
	});
	// The member's own folder (home.ts): its SOUL.md, or its role's default, and its memory.md. Both
	// are read once, when the member starts, so its system prompt stays the same all run: a note it
	// keeps now is for its later runs. No other agent reads them, and this member reads no one else's.
	const home = homeOf(member);
	let soul: Soul | undefined;
	let memory: Memory | undefined;
	try {
		soul = loadSoul(member, (process.env[ENV.role] || "worker") as MemberRole);
		memory = loadMemory(member);
	} catch {
		// A role without a default soul, or a folder it cannot read: the member works without them.
	}
	// What it has of the run, and how it works with the team: from the run's facts, in its own words, which stay the
	// same all run too. Without the facts it does not start, since it would not know its work.
	const facts: RunFacts = JSON.parse(readFileSync(process.env[ENV.facts] ?? "", "utf8"));
	const teamwork = teamPrompt(facts, member, process.cwd());
	const session = process.env[ENV.session];
	const userSocket = userSocketOf(addr);
	const secret = othersFiles(member, {
		...(session ? { sessions: { root: dirname(session), own: session } } : {}),
		piSessions: true,
		...(userSocket ? { userSocket } : {}),
	});
	// Nor does it see a teammate's work until that teammate opens it (ns.ts): what is open is in a file of
	// the run's, read at each call, since a post may have opened more.
	const ns = process.env[ENV.ns];
	const team = process.env[ENV.team];
	const closed = ns ? closedWork(ns, team) : undefined;
	const others = (abs: string) => secret(abs) ?? closed?.(abs);
	const refs = process.env[ENV.refs];
	const own = process.env[ENV.own];
	const commits = (words: readonly string[]) =>
		ns && refs && team
			? closedCommits(words, {
					cwd: process.cwd(),
					refs,
					team,
					...(own ? { own } : {}),
					branches: readBranches() ?? [],
					ns: readNs(ns),
				})
			: undefined;
	const spaces = () => (ns ? spacesIn(ns) : []);
	// A member's instructions are AGENTS.md files only: the project's, as Pi finds them, and no
	// CLAUDE.md. Its soul and memory come after them, each in a section of its own.
	// The member's contacts (contacts.ts): when it starts work, its process adds the run's other
	// authors, and keeps the list as it was before, so whois can say whom it has worked with. An agent
	// may join the run later, so it looks for one it has not met each time it is woken.
	const runId = process.env[ENV.run] || addr;
	let before: Contact[] | undefined;
	let met = 0;
	const meet = async (): Promise<Contact[]> => {
		try {
			const people = await board.people();
			if (people.size > met) {
				const known = meetTeam(member, runId, people);
				before ??= known;
				met = people.size;
			}
		} catch {
			// It looks again the next time.
		}
		return before ?? loadContacts(member);
	};
	// What was written to the member while it was in no run (mail/maildir.ts) is given to it with the turn
	// that starts, and has been read once the turn is going.
	let mail: ReturnType<typeof mailFor>;
	pi.on("agent_start", () => {
		said.did();
		mail?.taken();
		mail = undefined;
	});
	// Its card, signed by it, for others to show who it is (introduction.ts): when it starts, and again at a
	// turn when something in it changed. One that is joining the run can do it only once it is a member.
	const sign = async () => {
		const at = thisComputer();
		if (at) await board.signCard(at);
	};
	pi.on("session_start", () => sign().catch(() => {}));
	/** The posts it has just read: whom they introduce to it goes in its contacts. */
	const learn = async (posts: BoardEntry[]) => {
		try {
			keepIntroduced(member, await board.introduced(posts));
		} catch {
			// It reads the board without them, as it works without its contacts.
		}
	};
	// It may be in the runs of other projects at the same time, each with a process of its own for it (projects.ts).
	const projects = new OtherProjects();
	/** Posts as it reads them in the middle of a turn: with what has changed in its other projects meanwhile. */
	const withNews = async (posts: string, note?: string) =>
		withNote(withNote(posts, note), await projects.news([member], { run: runId }));
	pi.on("before_agent_start", async (event) => {
		void meet();
		void sign().catch(() => {});
		const elsewhere = await projects.section([member], { run: runId });
		const options = event.systemPromptOptions;
		// All that is added to Pi's own prompt: a member has no APPEND_SYSTEM.md of the user's.
		options.appendSystemPrompt = teamwork;
		options.contextFiles = asInWorkspace(onlyAgentsMd(options.contextFiles), process.cwd(), process.env[ENV.project]);
		options.sections = {
			...options.sections,
			...(soul ? { soul: soulSection(soul) } : {}),
			...(memory ? { memory: memorySection(memory) } : {}),
			...(elsewhere ? { projects: elsewhere } : {}),
		};
		try {
			mail = mailFor(member);
		} catch {
			// It looks again at its next turn.
			mail = undefined;
		}
		return mail && { message: { customType: "swarm-mail", content: mail.text, display: true } };
	});
	// The run says which posts wake it, and the member what it does about them. What the run steers into a turn that is
	// going on is left as it is.
	pi.on("input", (event) =>
		event.source === "rpc" && !event.streamingBehavior
			? { action: "transform", text: `${event.text}\n\n${wakeText(facts)}` }
			: undefined,
	);
	// Where its bash commands ran goes with its posts (ran.ts): the controller credits a sign-off or a
	// review only to what the last one ran on. In git, a verifier's must be at the commit that its checkout
	// is at when it posts, with the team's files as that commit has them: one that was moved after the tests
	// ran (a wake, or swarm_wait handing over posts) was not tested, nor one that it mended. Without git, the
	// workers' files must have been there, unchanged, all through it.
	const ran = commandsRan({ head: process.env[ENV.reportHead], folder: process.env[ENV.reportFolder] });
	const said = repeats();
	const printed = commandsPrinted(process.env[ENV.role] === "verifier");
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "post_message") said.did();
		if (runsCommands(event.toolName)) programs.watch(ctx.sessionManager.getSessionId());
		const env = process.env;
		if (event.toolName === "bash") {
			const command = (event.input as { command?: unknown }).command;
			if (typeof command !== "string") return;
			const why = bashRefusal(command, {
				cwd: process.cwd(),
				scratch: env[ENV.scratch],
				refs: env[ENV.refs] || undefined,
				own: env[ENV.own] || undefined,
				team: env[ENV.team] || undefined,
				branches: readBranches(),
				home,
				project: env[ENV.project],
				others,
				commits,
				spaces: spaces(),
			});
			if (why) return { block: true, reason: why };
			ran.starts(event.toolCallId);
			return undefined;
		}
		const file = toolFile(event.toolName, (event.input as { path?: unknown }).path, process.cwd(), others);
		if (!file) return;
		if (file.refused) return { block: true, reason: `Refused: ${file.refused}` };
		if (event.toolName !== "write" && event.toolName !== "edit") return;
		const why = outsideWorkspace(file, process.cwd(), env[ENV.scratch], home, env[ENV.project], spaces());
		return why ? { block: true, reason: why } : undefined;
	});
	pi.on("tool_result", (event) => {
		if (event.toolName !== "bash") return;
		const command = String(event.input.command ?? "");
		ran.ended(event.toolCallId, command);
		printed.ended(command, event.content.map((c) => (c.type === "text" ? c.text : "")).join(""));
	});
	pi.registerTool({
		name: "post_message",
		label: "Post to board",
		description:
			"Post a message to the swarm board. Every member can read it; the members you @mention (in the text or in `to`) are woken to act on it. @user is the user: a post to them shows in their own session. To write to any other agent of this computer, name it in `to`: a post that only speaks of it stays on this board. One that is in no run now has the post in its mailbox when it next joins one.",
		promptSnippet: "Post a claim, result, handoff or question to the swarm board",
		promptGuidelines: [
			"Use post_message to claim work before starting it, and to hand off: say what you did, the commit SHA, and @mention who acts next.",
			"To refuse a badly specified request, post with kind reject and ref set to its post number: say what it lacks and recommend the fix.",
			"Post to @user to answer a post of theirs, or to ask what only they can decide.",
			"To tell a member about an agent it may not know, post to that member with `introduces` set to the agent's name.",
			"No teammate sees work that you have not landed. Set `copy` to true in a post to send those it is to a copy; to see a teammate's, ask them for one.",
			"Set `share` to a name to offer those the post is to a folder that you all use, or to agree to one that you were offered.",
			"Keep posts short; post new information only.",
		],
		parameters: Type.Object({
			text: Type.String({ description: "The message. @mention members who should act on it." }),
			to: Type.Optional(
				Type.Array(Type.String(), {
					description: "Whom to address, by id: members, e.g. verifier; user for the user; an agent outside this run",
				}),
			),
			kind: Type.Optional(
				Type.Union([Type.Literal("message"), Type.Literal("result"), Type.Literal("reject"), Type.Literal("brief")], {
					description:
						"result for finished work; reject to refuse the badly specified request in `ref`, saying what it lacks and recommending the fix; brief to ask the agents in `to` for work, such as a part of your task. Leave it out for all else: a claim, a question, an answer, a request for a copy",
				}),
			),
			ref: Type.Optional(
				Type.Number({
					description:
						"Post number this replies to, or refuses. For a brief, the post that gave you the task it is about: left out, your one open task",
				}),
			),
			introduces: Type.Optional(Type.String({ description: INTRODUCES })),
			copy: Type.Optional(
				Type.Boolean({
					description:
						"true sends a copy of your own work to those this post is to: in git your latest commit, else the files of your folder as they are now. No teammate sees your work before you send it one. To ask for a copy of theirs, leave this out and say so in the text",
				}),
			),
			...ASK_FIELDS,
		}),
		// One at a time with the member's other calls: a bash command in the same batch has ended
		// (and `ran` says where) before the post is made.
		executionMode: "sequential",
		async execute(_id, params) {
			said.check(params);
			const work = asked(params);
			printed.check({ text: params.text, ...work });
			const sent = params.copy
				? await copyNow(process.env[ENV.copies], process.cwd(), process.env[ENV.project])
				: undefined;
			const { entry, note } = await board.post({
				text: params.text,
				...(params.to ? { to: params.to.flatMap(namesIn) } : {}),
				...work,
				...(sent ? { copy: sent.copy } : {}),
				...(params.ref ? { ref: params.ref } : {}),
				...(given(params.introduces) ? { introduces: params.introduces } : {}),
				...ran.said(work.review),
			});
			said.sent(params, entry.seq);
			const notes = [sent?.note, note].filter(Boolean).join("\n\n");
			return { content: text(withNote(postedText(entry, work.kind), notes)), details: { seq: entry.seq } };
		},
	});

	pi.registerTool({
		name: "whois",
		label: "Who is",
		description: WHOIS.description,
		promptSnippet: WHOIS.snippet,
		promptGuidelines: [...WHOIS.guidelines],
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: WHOIS.name })),
			skill: Type.Optional(Type.String({ description: WHOIS.skill })),
		}),
		async execute(_id, params) {
			const skill = given(params.skill);
			if (skill) return { content: text(skillText(skill, await board.agents(), member)), details: {} };
			const name = (given(params.name) ?? "").replace(/^@/, "");
			if (!name) throw new Error(WHOIS.neither);
			const contacts = asNow(await meet());
			const here = await board.contact(name);
			const cards = here ? [] : hostCards(name);
			const known = here ? { text: here } : undefined;
			const answer = whoisText(name, known, contacts, cards, loadContacts(member), member);
			const elsewhere = name === member ? await projects.standing(member, { run: runId }) : undefined;
			return { content: text(withNote(answer, elsewhere)), details: {} };
		},
	});

	pi.registerTool({
		name: "remember",
		label: "Remember",
		description: REMEMBER.description,
		promptSnippet: REMEMBER.snippet,
		parameters: Type.Object({ note: Type.String({ description: REMEMBER.note }) }),
		async execute(_id, params) {
			return {
				content: text(`Kept in your memory.md: ${remember(member, params.note, process.env[ENV.project])}`),
				details: {},
			};
		},
	});

	if (process.env[ENV.suggest] === "1")
		pi.registerTool({
			name: "suggest_agent",
			label: "Suggest an agent",
			description: SUGGEST.description,
			promptSnippet: SUGGEST.snippet,
			promptGuidelines: [...SUGGEST.guidelines],
			parameters: SUGGEST_PARAMETERS,
			async execute(_id, params) {
				await board.suggest(suggestionText(params));
				return { content: text(suggestedText(params.id)), details: {} };
			},
		});

	pi.registerTool({
		name: "read_board",
		label: "Read board",
		description: "Read swarm board posts. Without `after`, reads everything since your last read.",
		promptSnippet: "Read new posts on the swarm board",
		promptGuidelines: ["Use read_board first whenever you are woken, before acting."],
		parameters: Type.Object({
			after: Type.Optional(Type.Number({ description: "Read posts after this number" })),
			limit: Type.Optional(Type.Number({ description: "At most this many posts (default 50)" })),
		}),
		async execute(_id, params) {
			const { page, note } = await board.read(params.after, params.limit);
			await learn(page.entries);
			return { content: text(await withNews(formatPage(page, ns), note)), details: { last: page.last } };
		},
	});

	pi.registerTool({
		name: "swarm_wait",
		label: "Wait for mentions",
		description:
			"Park until another member mentions you. Call swarm_wait alone, as your final tool call, when your work is landed and posted.",
		promptSnippet: "Park until you are mentioned on the swarm board",
		promptGuidelines: [
			"End every turn with swarm_wait as the only tool call once your work is posted; you will be woken when someone mentions you.",
		],
		parameters: Type.Object({
			reason: Type.Optional(Type.String({ description: "What you are waiting for" })),
		}),
		// Handing over posts may move a read-only member's checkout: never while another call of the
		// same batch runs in it. A sequential tool makes Pi run its whole batch one call at a time.
		executionMode: "sequential",
		async execute(_id, params) {
			const reply = await board.park(params.reason);
			await learn(reply.unread);
			if (!reply.parked) {
				// A mention landed while we were finishing: hand it over instead of parking.
				return {
					content: text(
						await withNews(
							`New posts for you, so you are not parked:\n\n${reply.unread.map((e) => formatEntry(e, ns)).join("\n\n")}`,
							reply.note,
						),
					),
					details: { parked: false },
				};
			}
			return { content: text("Parked. You will be woken when mentioned."), details: { parked: true }, terminate: true };
		},
	});
}
