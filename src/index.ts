// Pi /swarm extension: the coordinator side, loaded into the user's own Pi session.
// The session's model proposes a plan through swarm_plan for the work that the user asks for
// (always.ts), or for what `/swarm <goal>` says; on Start the controller spawns the members.
// `/swarm demo <scene>` drives the same screens from fixtures.
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionUIContext,
	InputEvent,
	InputEventResult,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	Box,
	type Component,
	Markdown,
	Text,
	type TUI,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	alwaysPrompt,
	commandRefusal,
	endsAsking,
	isTeamWork,
	MORE_WORK,
	RUN_ENDED,
	RUNS_WORK,
	runsGit,
	TEAM_WORK,
} from "./always.ts";
import { ASK_FIELDS, asked, given, userDraft } from "./asking.ts";
import { addressees } from "./board/mentions.ts";
import { placesUp } from "./board/outside.ts";
import type { BoardDraft } from "./board/store.ts";
import { cloneText } from "./clone.ts";
import { type ControllerOptions, SwarmController } from "./controller/controller.ts";
import { fewPaths, hasCommit, repoRoot, uncommitted } from "./controller/git.ts";
import type { Acceptance, ComputerAsk } from "./controller/introductions.ts";
import { shortError } from "./controller/resume.ts";
import { SilenceWatch } from "./controller/silence.ts";
import type { Suggestions } from "./controller/suggestions.ts";
import { SCENES, type Scene } from "./fixtures/gguf-peek.ts";
import { othersRefusal, parseBash } from "./guard.ts";
import { hasHome, loadMemory, loadSoul, type Memory, othersFiles, type Soul } from "./home.ts";
import { keyCommands } from "./keys/session.ts";
import { waiting } from "./mail/maildir.ts";
import { userMail } from "./mail/session.ts";
import { type Places, placesFor, reachable, type Sent, sendTyped, whichRuns } from "./mail/typed.ts";
import { formatEntry, formatPage, INTRODUCES, postedText, REMEMBER, WHOIS } from "./member.ts";
import { namesIn } from "./message.ts";
import { foldersOf } from "./mount.ts";
import { attrValue, formatNdb } from "./ndb.ts";
import { absolute, inside, shellPath } from "./paths.ts";
import {
	buildPlan,
	type GitState,
	hostedModelFrom,
	isSession,
	type PlanInput,
	planningPrompt,
	RESERVED,
	relativeBriefs,
	type SessionModel,
	sessionOf,
	startsWithout,
} from "./plan.ts";
import { DEFAULT_POLICY, loadPolicy, type SwarmPolicy } from "./policy.ts";
import { Programs, runsCommands } from "./programs.ts";
import { OtherProjects } from "./projects.ts";
import { agentDir, Registry } from "./registry.ts";
import { otherComputers } from "./remote/session.ts";
import { shorten, UserRequest, withBrief } from "./request.ts";
import { allRuns } from "./runs/session.ts";
import { sessionAgent } from "./session-agent.ts";
import { FixtureSource, type SwarmSource } from "./source.ts";
import { type AgentAsk, type Decision, SUGGEST, SUGGEST_PARAMETERS, suggestedText } from "./suggestion.ts";
import { oldScript, sessionPrompt, sessionWake } from "./teamwork.ts";
import { toolFile } from "./tool-file.ts";
import {
	ALL,
	addUsage,
	type BoardEntry,
	fromPiUsage,
	type MemberId,
	type PiUsage,
	type SessionFacts,
	type StallReport,
	type SwarmPlan,
	type SwarmSnapshot,
	sessionUsage,
	USER,
	type Usage,
	ZERO_USAGE,
} from "./types.ts";
import { BoardView } from "./ui/board.ts";
import { clip, defaultClock, type RenderKit } from "./ui/format.ts";
import { askComputer, computerLater } from "./ui/introduce.ts";
import { plainKit } from "./ui/plain.ts";
import { DO_HERE, EDIT_BRIEF, planChanges, planLines, startChoices } from "./ui/plan.ts";
import { print } from "./ui/print.ts";
import { ADD_USAGE, addArgs, askLater, askUser, suggestionsText } from "./ui/suggest.ts";
import { statusText, trayLines } from "./ui/tray.ts";
import { TriageView } from "./ui/triage.ts";

const WIDGET = "swarm-tray";
const STATUS = "swarm";
/** The footer's reminder of a suggested agent that waits for the user's answer. */
const SUGGESTED = "swarm-suggested";
/** What this session's agent has on a run's board, as any agent there. */
const BOARD_TOOLS = ["post_message", "read_board", "whois"];
/** What it has as the coordinator besides. */
const COORDINATOR_TOOLS = ["swarm_finish", "remember"];

export const SUBCOMMANDS: readonly { name: string; description: string }[] = [
	{ name: "board", description: "Open the swarm board (alt+s)" },
	{ name: "status", description: "Show members, tokens and cost" },
	{ name: "runs", description: "Read every run on this host, the agents of other computers and the finished runs" },
	{ name: "agents", description: "List the agents this host knows: /swarm agents [<attr>=<value>]" },
	{ name: "mail", description: "Show what agents wrote to you, also in runs that are over" },
	{ name: "hosts", description: "Show this computer's key, and the other computers whose agents it may use" },
	{ name: "revoke", description: "Believe a key no more: /swarm revoke [<agent, computer or key>]" },
	{ name: "new-key", description: "Give an agent a new key: /swarm new-key <agent>" },
	{ name: "clone", description: "Make an agent as another is: /swarm clone <agent> [<new name>]" },
	{ name: "mount", description: "Mount the swarm's files, to read and post from a shell: /swarm mount [~/swarm]" },
	{ name: "unmount", description: "Take the mounted folder away" },
	{ name: "triage", description: "Open stall triage (alt+t)" },
	{ name: "stop", description: "Stop the swarm, or one member: /swarm stop @worker-1" },
	{ name: "add-agent", description: "Add an agent to the run: /swarm add-agent <id> <worker|verifier> <brief>" },
	{ name: "suggestions", description: "Answer a suggested agent, or take none: /swarm suggestions [on|off]" },
	{ name: "plan", description: "Start a saved plan for approval: /swarm plan <file.json>" },
	{ name: "demo", description: `Load a fixture scene: ${SCENES.join(", ")}` },
];

export function kitFor(theme: Theme): RenderKit {
	return {
		theme,
		markdown: (text, width, indent) => [...new Markdown(text, indent, 0, getMarkdownTheme()).render(width)],
		clock: defaultClock,
	};
}

interface PlanDetails {
	plan: SwarmPlan;
	/** Identifies this card. Plan ids repeat across runs, so started state is keyed by card. */
	cardId: string;
	/** Set on swarm_plan's final result: the plan was started, the user cancelled it, or had this session do the work. */
	outcome?: "started" | "cancelled" | "here";
}

/** How a run ended. `checkout` says whether the user's checkout changed while it ran. */
interface Ended {
	totals: Usage;
	outcome: string;
	summary?: string;
	checkout?: { root: string; changes: string[] };
	output?: { dir: string; whole?: MemberId; error?: string };
}

/** Where a run that has ended left its work, for the coordinator to tell the user. */
const leftIn = ({ output }: Ended): string =>
	output
		? `The members' files are in ${output.dir}, a folder for each${output.whole ? `; ${output.whole}/ there has all of the work together` : ""}. Tell the user where.${output.error ? ` Not all of them: ${output.error}.` : ""}`
		: "Branches are kept for the merge.";

/** A warning for the user when their checkout changed during the run, or "". */
export const checkoutWarning = (r: Ended): string =>
	r.checkout?.changes.length
		? `Your checkout at ${r.checkout.root} changed during the run: ${r.checkout.changes.join("; ")}. Check it with git status before you merge.`
		: "";

/**
 * Whether what is typed before the cursor may name a file in one of `folders`: from any word on, since
 * a quoted path may have spaces. Decided from the text alone.
 */
export function namesFileIn(folders: string[], typed: string, cwd: string): boolean {
	for (let i = 0; i < typed.length; i++) {
		if (i > 0 && !/[\s"'=@]/.test(typed[i - 1]!)) continue;
		let path: string;
		try {
			path = absolute(typed.slice(i), cwd);
		} catch {
			// No path of this computer, such as a file:// URL of another one.
			continue;
		}
		if (folders.some((f) => inside(f, path))) return true;
	}
	return false;
}

/** What the extension needs from a running swarm. SwarmController implements it; tests fake it. */
export interface LiveSwarm extends SwarmSource {
	readonly runId: string;
	/** The user's socket for the shell (docs/shell.md), once the run serves it. */
	readonly userSocket?: string;
	/** Mounts the run's files, as the user, in a folder (mount.ts); throws, with the reason, when it cannot. */
	mount?(folder: string): Promise<void>;
	/** Where they are mounted, while they are. */
	readonly mounted?: string;
	unmount?(): Promise<void>;
	/** New agents for this run, suggested by its agents or asked for by the user. */
	readonly suggestions?: Suggestions;
	/** The file that says what this session's agent sees of its teammates' work (ns.ts). */
	readonly ns?: string;
	/** The branch that the members land their commits on, when they work on commits. */
	readonly teamBranch?: string;
	/** Why a path, or what a git command shows, is work that a teammate has not opened to this session's agent. */
	closed?(): { work(abs: string): string | undefined; commits(words: readonly string[]): string | undefined };
	/** Looks now at which keys the user has revoked (controller/revoked.ts). */
	readonly revoked?: { look(): void };
	/** Which run of an agent outside this one the user writes to, by its address. */
	writeTo?(id: MemberId, addr: string): void;
	/** The names here for what members write from other runs of theirs, as in ana-in-docs, and whether each is up. */
	secondNames?(): ReadonlyMap<MemberId, boolean>;
	/** Whether the user posts in this run without the coordinator; takeUserPosts lets them from now on. */
	readonly takesUserPosts?: boolean;
	takeUserPosts?(): void;
	snapshot(): SwarmSnapshot;
	start(): Promise<void>;
	stop(): Promise<Ended>;
	/**
	 * Ends the run, or refuses (a timed run before its time warning, with no blocker given). `userAsked`: the user has
	 * asked for something in this turn.
	 */
	finish(
		summary: string,
		blocker?: string,
		userAsked?: boolean,
	): Promise<Ended | { refused: string; endTurn?: boolean }>;
	/** Milliseconds left in a timed run; undefined without a time limit. */
	timeLeftMs?(): number | undefined;
	stopMember(id: MemberId): Promise<string>;
	post(draft: {
		to?: string[];
		text: string;
		kind?: "message" | "result" | "reject" | "brief";
		ref?: number;
		introduces?: string;
		whole?: boolean;
		due?: number;
		review?: string;
		share?: string;
	}): BoardEntry;
	/**
	 * A post as it can be made: with the signed card of the agent that it introduces, if it does, which that
	 * agent's own run gives. Throws when it asks for a review that would not count, or shares what it may not.
	 */
	withCard?<T extends BoardDraft>(draft: T): Promise<T>;
	/**
	 * After a post by this session's agent, or an attempt the board refused (`failed`): a note for it
	 * and whether its turn ends (it has posted many times this turn with no reply, has no posts left,
	 * or the run cannot go on and has ended). Undefined to go on.
	 */
	afterSessionPost?(failed?: string): Promise<{ note: string; endTurn: boolean } | undefined>;
	read(since: number | undefined, limit?: number): { entries: BoardEntry[]; last: number };
	postAsUser(text: string, to?: string[]): BoardEntry;
	deliver(id: MemberId): Promise<string>;
	nudge(id: MemberId): string;
	compact(id: MemberId): Promise<string>;
	replace(id: MemberId): Promise<string>;
	recent(id: MemberId): string[];
	/**
	 * This session's turn started or settled; `failed` is the model API error a settled turn ended
	 * with, which Pi's own retries did not get past, or the silence of its model that swarmfs ended it
	 * for (silence.ts): the swarm resumes that turn later, with its posts.
	 */
	setSessionBusy(busy: boolean, failed?: string): void;
	/** Whether the turn it is in is one of the run's: in a run without a coordinator, what the user starts here is not. */
	readonly sessionAtWork?: boolean;
	recordSessionUsage(delta: Usage): void;
	/** What the author of a post is to know about it: that it waits in someone's mailbox. */
	noteOn?(seq: number): string | undefined;
	/** The whois of this session's agent: who a name on the board is, from the run and its contacts, and who has a skill. */
	whois?(name: string): string;
	whoCan?(skill: string): string;
	/** What the run tells this session's agent about itself, as things are now. What it makes of that is its own (teamwork.ts). */
	facts(): SessionFacts;
}

export type SwarmFactory = (
	opts: Pick<
		ControllerOptions,
		| "cwd"
		| "plan"
		| "policy"
		| "onSessionPosts"
		| "onAlert"
		| "onUserPost"
		| "onNotice"
		| "userThere"
		| "onSuggestion"
		| "onIntroduction"
		| "onEnd"
		| "sessionUsage"
	>,
) => LiveSwarm;

export type PiLaunch = { command: string; args: string[] };

const JS_SCRIPT = /\.(c|m)?js$/;

/** True when `file` starts with a shebang that runs Node (`#!/usr/bin/env node`, `#!/opt/bin/node`). */
function hasNodeShebang(file: string): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const head = Buffer.alloc(256);
		const n = readSync(fd, head, 0, head.length, 0);
		const line = head.subarray(0, n).toString("utf8").split("\n", 1)[0] ?? "";
		return /^#!.*\bnode(\s|$)/.test(line);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * How to run the Pi script at `path` with this runtime. Symlinks are resolved first: a global npm
 * install runs Pi through `bin/pi -> .../dist/bundle/cli.js`, so the path Pi sees in argv[1] has no
 * `.js`. A Node script (by extension or shebang) runs under `execPath`; any other existing file is
 * executed directly (a wrapper script); undefined when `path` does not exist.
 */
export function scriptLaunch(path: string, execPath = process.execPath): PiLaunch | undefined {
	let real: string;
	try {
		real = realpathSync(path);
		if (!statSync(real).isFile()) return undefined;
	} catch {
		return undefined;
	}
	if (JS_SCRIPT.test(real) || hasNodeShebang(real)) return { command: execPath, args: [real] };
	return { command: path, args: [] };
}

/** True when the runtime is Node itself, so Pi must be a script it runs (not a compiled `pi` binary). */
function isNodeRuntime(execPath: string): boolean {
	return /^node(js)?\d*(\.exe)?$/i.test(basename(execPath));
}

/**
 * How to launch Pi for members: `SWARMFS_PI` when set, else the running Pi's own CLI script
 * (`argv[1]`) under its own runtime, else the runtime itself when it is a compiled Pi binary.
 * A bare `SWARMFS_PI` name (`pi`) is left for spawn to find on PATH, never in the cwd. Throws,
 * before any member is spawned, when the script cannot be found.
 */
export function piCommand(
	env: NodeJS.ProcessEnv = process.env,
	argv: readonly string[] = process.argv,
	execPath = process.execPath,
): PiLaunch {
	const fix = "Set SWARMFS_PI to Pi's cli.js or to a pi command on PATH, or reinstall Pi.";
	const override = env.SWARMFS_PI;
	if (override) {
		const isPath = JS_SCRIPT.test(override) || override.includes("/") || override.includes(sep);
		if (!isPath) return { command: override, args: [] };
		const launch = scriptLaunch(resolve(override), execPath);
		if (!launch) throw new Error(`SWARMFS_PI=${override} is not a file. ${fix}`);
		return launch;
	}
	const argv1 = argv[1];
	const launch = argv1 ? scriptLaunch(argv1, execPath) : undefined;
	if (launch) return launch;
	if (!isNodeRuntime(execPath)) return { command: execPath, args: [] };
	throw new Error(
		`Cannot find the Pi CLI to launch members: ${argv1 ? `${argv1} is not a file` : "Pi's script path is unknown"}. ${fix}`,
	);
}

export const defaultFactory: SwarmFactory = (opts) => {
	const c = new SwarmController({
		...opts,
		pi: piCommand(),
		memberExtension: fileURLToPath(new URL("./member.ts", import.meta.url)),
	});
	const reader = sessionOf(opts.plan);
	return Object.assign(c, {
		read: (since: number | undefined, limit?: number) =>
			c.board.readSync(since ?? c.board.cursors.get(reader) ?? 0, reader, limit),
		postAsUser: (text: string, to?: string[]) =>
			c.board.postSync("user", c.board.withAll(to ? { text, to, toOnly: true } : userDraft(text))),
	});
};

const text = (t: string) => [{ type: "text" as const, text: t }];

/** How a tool call refused after a swarm tool ended this session's turn begins. */
const TURN_OVER = "Not run: your turn is over.";
/** Why the session's agent may not write a file in the turn that plans a swarm. */
const PLAN_ONLY =
	"Refused: this turn only plans the swarm, and its members do the work, each in a workspace of its own. Call swarm_plan now.";

/**
 * Waits for members' posts this session's agent may make in one turn, while a swarm runs: read_board
 * calls that find nothing new, the coordinator's bash commands that sleep, and tries at the members' work
 * (RUNS_WORK in always.ts). Members' posts reach it only once its turn ends, so the last of these ends its turn.
 */
export const SESSION_WAITS_PER_TURN = 3;

/** Words before a command that leave it the command bash runs: keywords, wrappers, assignments. */
const BEFORE_COMMAND = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{"]);

/**
 * Commands that run the command after them, and their options that take a value (`env -u NAME`,
 * `exec -a NAME`, `time -o FILE`): skipped, with their options, to find the command run.
 */
const WRAPPERS: Record<string, Set<string>> = {
	command: new Set(),
	exec: new Set(["-a"]),
	nohup: new Set(),
	time: new Set(["-f", "-o", "--format", "--output"]),
	env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
};

/**
 * Whether a bash command runs `sleep` (`sleep 30`, `/bin/sleep "$DELAY"`, a loop with a sleep in it),
 * by the commands bash would run, not the text: `printf 'sleep 30'` does not sleep.
 */
export function isSleep(command: string): boolean {
	let commands: ReturnType<typeof parseBash>;
	try {
		commands = parseBash(command);
	} catch {
		return false;
	}
	return commands.some(({ words }) => {
		let wrapper: string | undefined;
		for (let i = 0; i < words.length; i++) {
			const w = words[i]!.text;
			if (BEFORE_COMMAND.has(w) || /^[A-Za-z_]\w*=/.test(w)) continue;
			if (wrapper && w.startsWith("-")) {
				// `command -v sleep`, `command -pV sleep`: only look the command up, never run it.
				if (wrapper === "command" && /^-[A-Za-z]*[vV]/.test(w)) return false;
				// An option of the wrapper; `--` ends them. One that takes a value skips that too.
				if (w === "--") wrapper = undefined;
				else if (WRAPPERS[wrapper]!.has(w)) i++;
				continue;
			}
			const name = basename(w);
			if (WRAPPERS[name]) {
				wrapper = name;
				continue;
			}
			return name === "sleep";
		}
		return false;
	});
}

export function createSwarmExtension(factory: SwarmFactory = defaultFactory) {
	return function swarmExtension(pi: ExtensionAPI): void {
		let policy: SwarmPolicy = { ...DEFAULT_POLICY };
		const fixture = new FixtureSource();
		let live: LiveSwarm | undefined;
		/**
		 * The coordinator's own SOUL.md (or its role's default) and memory.md (home.ts), read once when
		 * a swarm starts: in the system prompt of this session while the swarm runs, and no longer after.
		 */
		let coordinatorSelf: { soul?: Soul; memory?: Memory } | undefined;
		/** The agent of this session at any time: the folder's default agent, or the one that Pi was opened as. */
		const self = sessionAgent(pi);
		/** The other projects that it works in at the same time, as a member or as another session's coordinator. */
		const projects = new OtherProjects();
		/** What those go by: its names here, in the run that it coordinates too, and where it is. */
		const asHere = (ctx: ExtensionContext): Parameters<OtherProjects["section"]> => {
			const swarm = running();
			return [
				[...new Set([self.id, ...(swarm ? [sessionOf(swarm.snapshot().plan)] : [])])],
				{ ...(swarm ? { run: swarm.runId } : {}), folder: ctx.cwd },
			];
		};
		const startedCards = new Set<string>();
		let trayHidden = false;
		let trayTui: TUI | undefined;
		let uiCtx: ExtensionContext | undefined;
		// The activity of this session is tracked whether or not a swarm runs, because swarm_plan starts
		// the swarm in the middle of a turn.
		let sessionActive = false;
		let turnUsage: Usage = ZERO_USAGE;
		// This session's usage when its current turn started: a run started mid-turn counts
		// the turn from there.
		let turnBase: Usage = ZERO_USAGE;
		// The swarm that hears of this session's turns and usage: the running one, or one that ended during the
		// current turn (swarm_finish), so the finishing turn's cost still lands in its results.json.
		let usageTarget: LiveSwarm | undefined;
		// A turn that is to plan a swarm: the one that /swarm <goal> starts, which does nothing else (`only`),
		// or one that tried to do a swarm's work itself (always.ts). How the user asks for it again, whether
		// the model called swarm_plan, and whether it has been reminded once.
		let planning: { again: string; only: boolean; called: boolean; nudged: boolean } | undefined;
		// Whether the user chose to have the work done in this session, in the last plan's dialog.
		let here = false;
		// Whether this session's turn is for something the user asked its agent since the run started: only then
		// does it change the project beside the run, or in the turn that the run ends in (notNow).
		let userAsked = false;
		// What the user typed for the work that is planned next, which each member of its run gets too.
		const request = new UserRequest();
		// The model API error this session's last reply ended with, if any. A reply that ends well
		// after it (Pi's own retry got through) clears it; once the turn settles, the swarm is told.
		let replyError: string | undefined;
		// The text of that reply.
		let reply = "";
		// Set when a swarm tool has ended the current turn: why, for the calls refused after
		// it; and how many of the turn's model replies have ended since.
		let turnEnd: string | undefined;
		let repliesSinceTurnEnd = 0;
		// Waits for members' posts in the current turn (see SESSION_WAITS_PER_TURN).
		let waits = 0;
		// Why its last suggest_agent in this turn was refused.
		let refusedSuggestion: string | undefined;
		// The board's screen, while it is open.
		let board: Promise<void> | undefined;
		// The pages read_board returned in this turn, by position asked for (after, limit), with the last
		// post each held: the same position again with no newer post is a poll, not progress.
		const pagesThisTurn = new Map<string, number>();
		/**
		 * Count one wait in this session's turn. At the limit, its turn ends here (the same latch as
		 * the post limit's) and the note says why; below it, the note says to end the turn instead.
		 * `tried`: it did not wait, but tried what is the members' to do, and `what` says all it needs.
		 */
		const waited = (what: string, tried = false): { note: string; endTurn: boolean } => {
			waits++;
			const [how, why] = coordinating()
				? [
						"Do not poll the board or sleep to wait: members' posts to you wake you, but only once your turn ends.",
						": members' posts reach you only once your turn ends, so waiting cannot bring them sooner",
					]
				: [
						"Do not poll the board to wait: what is written to you there starts a new turn here, once this one ends.",
						"",
					];
			if (waits < SESSION_WAITS_PER_TURN)
				return { note: tried ? what : `${what} ${how} End your turn now.`, endTurn: false };
			const of = tried ? "calls in this turn that brought nothing" : "waits in this turn with nothing new";
			const note = `${what} That is ${waits} ${of}${why}. Your turn ends here.`;
			turnEnd ??= note;
			return { note, endTurn: true };
		};

		const source = (): SwarmSource => live ?? fixture;
		const snapshot = (): SwarmSnapshot | undefined => source().snapshot();
		const active = (): SwarmSnapshot | undefined => {
			const s = snapshot();
			return s && s.phase !== "planned" ? s : undefined;
		};
		const running = (): LiveSwarm | undefined => {
			const p = live?.snapshot().phase;
			return p === "running" || p === "stalled" ? live : undefined;
		};
		/**
		 * Whether work on the project's files is a swarm's now, though the user did not say so (always.ts).
		 * Not in a session that cannot plan one, such as that of `pi --tools read,write`.
		 */
		const always = (ctx: ExtensionContext): boolean =>
			policy.always && ctx.hasUI && !running() && pi.getActiveTools().includes("swarm_plan");
		/** How the user gets a swarm. */
		const howToStart = (): string =>
			policy.always ? "Say what you want done, and your session plans one" : "Start one with /swarm <goal>";
		const planTool = () => pi.setActiveTools([...new Set([...pi.getActiveTools(), "swarm_plan"])]);
		/** The running swarm, while this session coordinates it. */
		const coordinating = (): LiveSwarm | undefined => {
			const swarm = running();
			return swarm?.snapshot().plan.noCoordinator ? undefined : swarm;
		};

		// Keep the tray and footer status in step with whichever source is showing.
		const refresh = () => {
			const ctx = uiCtx;
			if (!ctx?.hasUI) return;
			const asked = running()?.suggestions?.question;
			ctx.ui.setStatus(SUGGESTED, asked && ctx.ui.theme.fg("warning", `${asked} /swarm suggestions`));
			const snap = active();
			if (!snap || snap.phase === "stopped" || snap.phase === "done") {
				ctx.ui.setWidget(WIDGET, undefined);
				ctx.ui.setStatus(STATUS, snap ? statusText(ctx.ui.theme, snap) : undefined);
				return;
			}
			ctx.ui.setStatus(STATUS, statusText(ctx.ui.theme, snap));
			trayTui?.requestRender();
		};
		fixture.subscribe(refresh);
		const subscribeAll = (fn: () => void) => {
			const a = fixture.subscribe(fn);
			const b = live?.subscribe(fn);
			return () => {
				a();
				b?.();
			};
		};

		const showTray = (ctx: ExtensionContext) => {
			const phase = snapshot()?.phase;
			if (trayHidden || phase === "stopped" || phase === "done") {
				ctx.ui.setWidget(WIDGET, undefined);
				return;
			}
			ctx.ui.setWidget(WIDGET, (tui, theme) => {
				trayTui = tui;
				return {
					render: (width: number) => {
						const snap = active();
						return snap ? trayLines(kitFor(theme), snap, policy, width) : [];
					},
					invalidate() {},
				};
			});
		};

		const requireSwarm = (ctx: ExtensionContext): SwarmSnapshot | undefined => {
			const snap = active();
			if (!snap)
				ctx.ui.notify(`No swarm is running. ${howToStart()}, or load a fixture with /swarm demo running.`, "info");
			return snap;
		};

		/**
		 * Why this session's agent does not write the project's files now, if it does not; and, with `git`, why it
		 * runs no git command that changes the user's checkout either. A try that `counts` is one of the turn's waits.
		 * After one that `plans`, it is to propose a swarm for the work, and is reminded of it.
		 */
		const notNow = (
			ctx: ExtensionContext,
		): { files: string; git?: (sub: string) => string; counts?: true; plans?: true } | undefined => {
			const swarm = running();
			if (swarm)
				return userAsked ? undefined : { files: RUNS_WORK, git: (sub) => runsGit(sub, swarm.teamBranch), counts: true };
			// What it wrote here while planning would be in no commit: the members start without it, and the team's
			// branch could not be merged over it.
			if (planning?.only && !planning.called) return { files: PLAN_ONLY };
			// A run ended in this turn.
			if (usageTarget) return userAsked ? undefined : { files: RUN_ENDED, git: () => RUN_ENDED, counts: true };
			return always(ctx) && !here ? { files: TEAM_WORK, plans: true } : undefined;
		};

		// A swarm tool ended this session's turn (its post limit, a repeated refusal, a run that cannot
		// go on). Pi ends a turn only when every result of a tool batch asks to, so from then on every
		// tool call in this turn is refused and asks too. The swarm tools run one at a time, which makes
		// their whole batch sequential: the calls after the one that ended the turn are refused at once.
		// While it coordinates a swarm, a bash command that sleeps is a wait for members' posts: it is
		// refused, and counts toward the turn's waits.
		const programs = new Programs();
		pi.on("tool_call", (event, ctx) => {
			if (runsCommands(event.toolName)) programs.watch(ctx.sessionManager.getSessionId());
			if (turnEnd) return { block: true, reason: `${TURN_OVER} ${turnEnd}`, terminate: true };
			const command = event.toolName === "bash" ? (event.input as { command?: unknown }).command : undefined;
			// This session's agent reads no other agent's own files (home.ts), with a swarm or without one.
			// And which other computers are accepted is the user's to say, and no agent's. In a swarm, it sees
			// no more of its teammates' work than they have opened to it (ns.ts).
			const swarm = running();
			const hold = (w: { note: string; endTurn: boolean }) => ({
				block: true,
				reason: w.note,
				...(w.endTurn ? { terminate: true } : {}),
			});
			const rule = notNow(ctx);
			// The user may have asked for this very command, such as to delete a folder: it is no work for a swarm
			// until the agent has been told to plan one.
			if (typeof command === "string" && rule && !(rule.plans && !planning)) {
				const why = commandRefusal(command, ctx.cwd, rule.files, rule.git);
				if (why) return rule.counts ? hold(waited(why, true)) : { block: true, reason: why };
			}
			const closed = swarm?.closed?.();
			const ownFolder = self.folder();
			const secret = othersFiles(self.names(), {
				...(ownFolder ? { defaultHome: ownFolder } : {}),
				...(swarm ? { sessions: { root: join(ctx.cwd, swarm.snapshot().plan.boardPath, "sessions") } } : {}),
				...(swarm?.userSocket ? { userSocket: swarm.userSocket } : {}),
			});
			const others = (abs: string) => secret(abs) ?? closed?.work(abs);
			const file = toolFile(event.toolName, (event.input as { path?: unknown }).path, ctx.cwd, others);
			const why =
				typeof command === "string"
					? othersRefusal(command, ctx.cwd, others, process.env, closed?.commits)
					: file?.refused;
			if (why) return { block: true, reason: why.startsWith("Refused: ") ? why : `Refused: ${why}` };
			const writes = rule && (event.toolName === "write" || event.toolName === "edit");
			// The turn of /swarm <goal> writes nothing at all.
			if (writes && (rule.files === PLAN_ONLY || (file && isTeamWork(file.abs, ctx.cwd)))) {
				if (rule.counts) return hold(waited(rule.files, true));
				if (rule.plans) planning ??= { again: "Ask for it again", only: false, called: false, nudged: false };
				return { block: true, reason: rule.files };
			}
			if (typeof command !== "string" || !isSleep(command) || !coordinating()) return undefined;
			return hold(waited("Not run: sleeping does not bring members' posts sooner."));
		});
		// Pi refuses a call with malformed arguments before tool_call sees it, and that result never
		// asks to end the turn. So once a reply after the one that ended the turn still has calls that
		// were not refused here, the turn is aborted: it ends either way.
		pi.on("turn_end", (event, ctx) => {
			if (!turnEnd) return;
			repliesSinceTurnEnd++;
			const results = event.toolResults;
			const refused = results.every((r) => r.content.some((c) => c.type === "text" && c.text.startsWith(TURN_OVER)));
			if (repliesSinceTurnEnd >= 2 && results.length && !refused) abortKeepingQueue(ctx);
		});

		// Input the user queued while this session worked, which an abort took out of Pi's queue:
		// sent again once the aborted turn has settled.
		let requeue: string | undefined;
		/**
		 * Abort this session's turn without losing what the user queued meanwhile. In Pi's terminal UI,
		 * an extension's abort moves queued steering and follow-up messages back into the editor, ahead
		 * of anything typed there (joined by blank lines), and they are no longer sent by themselves. So
		 * take them back out, leave the editor as the user had it, and send them once the turn settles.
		 * When they cannot be told apart from the typed text, they stay in the editor and the user is told.
		 */
		const abortKeepingQueue = (ctx: ExtensionContext) => {
			const queued = ctx.mode === "tui" && ctx.hasPendingMessages();
			const typed = queued ? ctx.ui.getEditorText() : "";
			ctx.abort();
			if (!queued) return;
			const now = ctx.ui.getEditorText();
			if (now === typed) return;
			const restored = !typed.trim() ? now : now.endsWith(`\n\n${typed}`) ? now.slice(0, -typed.length - 2) : undefined;
			if (restored === undefined) {
				ctx.ui.notify(
					"swarmfs ended this turn, and your queued message was moved back to the editor: press Enter to send it.",
					"warning",
				);
				return;
			}
			ctx.ui.setEditorText(typed);
			requeue = requeue ? `${requeue}\n\n${restored}` : restored;
		};

		// While a swarm runs, a turn of the run's here whose model goes silent in the middle of a reply is
		// ended too, and the swarm resumes it as after an API error (see agent_settled).
		const silence = new SilenceWatch(
			() => policy.modelSilenceS,
			() => {
				if (!uiCtx || !(running()?.sessionAtWork ?? coordinating())) return false;
				abortKeepingQueue(uiCtx);
				return true;
			},
		);
		pi.on("message_update", (event) => {
			if (usageTarget) silence.see(event);
		});

		pi.on("session_start", async (event, ctx) => {
			uiCtx = ctx;
			planning = undefined;
			here = false;
			request.clear();
			policy = loadPolicy(ctx.cwd, (m) => ctx.hasUI && ctx.ui.notify(`swarm policy: ${m}`, "warning"));
			void computers.start(ctx);
			mail.start(ctx);
			if (ctx.hasUI) completeNames(ctx);
			if (policy.always && ctx.hasUI) planTool();
			// Who this session is may be a question for the user, so it comes last.
			await self.start(ctx, event.reason);
		});
		// What the user types to an agent, its name first, goes to that agent and not to this session's
		// model. Everything else is this session's, as in any Pi session (mail/typed.ts).
		const toAgents = async (event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult | undefined> => {
			await self.opened;
			if (self.refused) {
				// `pi -p --agent nobody "…"`: it was meant for an agent that this session is not.
				process.stderr.write(`Nothing was asked: ${self.refused}.\n`);
				process.exitCode = 1;
				return { action: "handled" };
			}
			mail.typed();
			const swarm = running();
			if (swarm && !swarm.takesUserPosts) return;
			const agents = agentNames();
			const named = addressees(event.text, (id) => id === ALL || id === self.id || agents.has(id));
			// What names this session's own agent alone is its own, as what names none.
			if (named.every((id) => id === self.id)) return;
			// In a run, @all is everyone there, and its board knows them, this session's agent too. Without one, it
			// is every agent that the user can write to, and this session has the text as it was typed.
			const own = !swarm && (named.includes(ALL) || named.includes(self.id));
			const to = swarm
				? named.map((id) => (id === self.id ? sessionOf(swarm.snapshot().plan) : id))
				: named.includes(ALL)
					? [...agents.keys()]
					: named.filter((id) => id !== self.id);
			if (!to.length) return;
			const { notes, failed } = await sendToAgents(event.text, to, ctx, named.includes(ALL));
			if (event.images?.length) notes.push("Its images were not sent: a post is text.");
			const note = notes.join("\n");
			if (!ctx.hasUI) {
				// `echo '@worker-1 …' | pi -p`: what became of it is the answer, or the reason it failed.
				if (failed.length) {
					process.stderr.write(`${note}\n`);
					process.exitCode = 1;
				} else if (ctx.mode === "print") await print(`${note}\n`);
			} else if (failed.length === to.length) {
				ctx.ui.notify(note, "error");
				// What was typed is still to be sent: it goes back where it can be changed.
				if (!own && !ctx.ui.getEditorText().trim()) ctx.ui.setEditorText(event.text);
			} else mail.sent(named, event.text.trim(), note);
			return own ? undefined : { action: "handled" };
		};
		pi.on("input", async (event, ctx) => {
			if (event.source === "extension") return;
			const sent = await toAgents(event, ctx);
			if (!sent) {
				userAsked = true;
				request.typed(event.text);
			}
			return sent;
		});
		// When Pi closes, nothing else keeps running: neither the swarm, nor what this session's own agent
		// left in the background (programs.ts).
		pi.on("session_shutdown", async (event) => {
			trayTui = undefined;
			uiCtx = undefined;
			mail.stop();
			silence.settled(false);
			const left = event.reason === "quit" ? programs.end() : undefined;
			await runs.close();
			if (running()) await live?.stop();
			await computers.stop();
			await left;
		});

		// The turns of this session that are the run's count toward its turn limit, and their cost toward its budget.
		pi.on("agent_start", (_event, ctx) => {
			self.began();
			sessionActive = true;
			turnEnd = undefined;
			repliesSinceTurnEnd = 0;
			waits = 0;
			refusedSuggestion = undefined;
			pagesThisTurn.clear();
			turnUsage = ZERO_USAGE;
			turnBase = sessionUsage(ctx.sessionManager.getEntries());
			// A run that ended while this session was idle (its time limit, say) takes nothing from
			// this turn: only a turn in flight when a run ends still counts toward it.
			if (!running()) usageTarget = undefined;
			usageTarget?.setSessionBusy(true);
		});
		pi.on("message_end", (event) => {
			silence.see(event);
			const msg = (
				event as {
					message?: {
						role?: string;
						content?: { type: string; text?: string }[];
						usage?: PiUsage;
						stopReason?: string;
						errorMessage?: string;
					};
				}
			).message;
			if (msg?.role === "assistant") {
				replyError = msg.stopReason === "error" ? (msg.errorMessage ?? "model error") : undefined;
				reply = (msg.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
			}
			if (msg?.role !== "assistant" || !msg.usage) return;
			const delta = fromPiUsage(msg.usage);
			turnUsage = addUsage(turnUsage, delta);
			usageTarget?.recordSessionUsage(delta);
		});
		// Compaction is charged too (its usage is in the session, which results.json reads).
		pi.on("session_compact", (event) => {
			const delta = fromPiUsage((event.compactionEntry as { usage?: PiUsage }).usage);
			turnUsage = addUsage(turnUsage, delta);
			usageTarget?.recordSessionUsage(delta);
		});
		pi.on("agent_settled", (event, ctx) => {
			sessionActive = false;
			userAsked = false;
			turnEnd = undefined;
			repliesSinceTurnEnd = 0;
			// What the user asked for is still to be answered after a turn that failed or was stopped, and after one
			// that was to plan it and neither did nor asked them anything.
			const unplanned = planning && !planning.called && !endsAsking(reply);
			if (!(event as { aborted?: boolean }).aborted && !replyError && !unplanned) request.answered(reply);
			if (planning) {
				const p = planning;
				const itsTurn = !p.only && !replyError && endsAsking(reply);
				if (p.called || itsTurn || (event as { aborted?: boolean }).aborted) planning = undefined;
				else if (!p.nudged) {
					p.nudged = true;
					pi.sendUserMessage(
						"You have not called swarm_plan, so no swarm exists yet and nothing is running. Do not describe a plan in text: call the swarm_plan tool now, once, with the id, the goal and every member.",
					);
				} else {
					planning = undefined;
					(ctx as ExtensionContext | undefined)?.ui?.notify(
						replyError
							? `The model's API failed (${shortError(replyError)}) before the model proposed a plan, so no swarm was started. ${p.again} once it answers.`
							: `The model did not propose a plan (no swarm_plan call), so no swarm was started. ${p.again}, or try a stronger model.`,
						"warning",
					);
				}
			}
			// The turn's entries are all in the session now: refresh a finished run's results.
			usageTarget?.recordSessionUsage(ZERO_USAGE);
			// A turn the user aborted is not resumed; one that swarmfs ended because its model went silent is.
			const aborted = Boolean((event as { aborted?: boolean }).aborted);
			const failed = silence.settled(aborted) ?? (aborted ? undefined : replyError);
			replyError = undefined;
			usageTarget?.setSessionBusy(false, failed);
			if (!running()) usageTarget = undefined;
			// The user's queued input that swarmfs took back when it aborted the turn: it starts the next turn.
			if (requeue) {
				const t = requeue;
				requeue = undefined;
				(ctx as ExtensionContext | undefined)?.ui?.notify(
					"swarmfs ended that turn; your queued message is sent now.",
					"info",
				);
				userAsked = true;
				pi.sendUserMessage(t);
			}
		});

		// 7a: plan card, drawn as a tool-style box. Collapses to one line once started.
		pi.registerMessageRenderer<PlanDetails>("swarm-plan", (message, options, theme) => {
			const plan = message.details?.plan;
			if (!plan) return undefined;
			const cardId = message.details?.cardId ?? "";
			const started = startedCards.has(cardId);
			const box = new Box(1, 1, (s: string) => theme.bg(started ? "toolSuccessBg" : "toolPendingBg", s));
			box.addChild({
				render: (width: number) =>
					planLines(
						kitFor(theme),
						plan,
						policy,
						{ expanded: options.expanded, started: startedCards.has(cardId) },
						width,
					),
				invalidate() {},
			});
			return box;
		});

		/** The plan card as plain text, for the message or tool result the card is drawn from. */
		const cardText = (plan: SwarmPlan) =>
			planLines(plainKit, plan, policy, { expanded: true, started: false }, 200).join("\n");

		/**
		 * A command (/swarm demo plan, /swarm plan <file>) shows the card as a message. Pi appends a
		 * message at once outside an agent turn, but holds it back until a running tool call ends, so
		 * swarm_plan draws the card in its own tool row instead (see its renderResult).
		 */
		const sendCard = (plan: SwarmPlan, cardId: string) =>
			pi.sendMessage<PlanDetails>({
				customType: "swarm-plan",
				content: cardText(plan),
				display: true,
				details: { plan, cardId },
			});

		/**
		 * Show the plan card with `show` and loop on Start / edit / toggle / cancel. Returns the
		 * approved plan.
		 */
		const confirmPlan = async (
			initial: SwarmPlan,
			ctx: ExtensionContext,
			show: (plan: SwarmPlan, cardId: string) => void = sendCard,
			/** The user has this session do the work instead. Left out: that is no choice. */
			doHere?: () => void,
		): Promise<{ plan: SwarmPlan; cardId: string } | undefined> => {
			let plan = initial;
			for (;;) {
				const cardId = `${plan.id}-${randomUUID().slice(0, 8)}`;
				show(plan, cardId);
				// Agents the plan names that do not exist yet: Start makes them, so the user confirms them.
				const choices = startChoices(
					plan,
					plan.members.filter((m) => m.role !== "monitor" && m.role !== "session" && !hasHome(m.id)).map((m) => m.id),
					doHere !== undefined,
				);
				await uncovered();
				const choice = await ctx.ui.select(`Start swarm ${plan.id}?`, choices, { blockedKind: "permission" });
				if (choice === choices[0]) return { plan, cardId };
				if (choice === EDIT_BRIEF) {
					const editable = plan.members.filter((m) => m.role === "worker" || m.role === "verifier");
					const who = await ctx.ui.select(
						"Edit whose brief?",
						editable.map((m) => `@${m.id}`),
					);
					const target = editable.find((m) => `@${m.id}` === who);
					if (!target) continue;
					const brief = await ctx.ui.editor(`Brief for @${target.id}`, target.brief);
					if (brief?.trim()) {
						plan = {
							...plan,
							members: plan.members.map((m) => (m.id === target.id ? { ...m, brief: brief.trim() } : m)),
							...(plan.request ? { request: withBrief(plan.request, target.id, brief.trim()) } : {}),
						};
					}
					continue;
				}
				const changed = planChanges(plan).find(([words]) => words === choice);
				if (changed) {
					plan = changed[1];
					continue;
				}
				if (doHere && choice === DO_HERE) doHere();
				else ctx.ui.notify(`Swarm ${plan.id} cancelled`, "info");
				return undefined;
			}
		};

		// Fixture flow for /swarm demo plan.
		const runFixturePlan = async (ctx: ExtensionContext) => {
			const approved = await confirmPlan(fixture.setScene("plan").plan, ctx);
			if (!approved) {
				fixture.clear();
				return;
			}
			startedCards.add(approved.cardId);
			fixture.setScene("running", { plan: approved.plan });
			trayHidden = false;
			showTray(ctx);
			pi.sendMessage({
				customType: "swarm",
				content: `**Started ${approved.plan.id}** (fixture). Open the board with alt+s.`,
				display: true,
			});
		};

		// The controller decides whether a mention may start a turn here (turn limit and budget);
		// otherwise the posts join the session's current turn as follow-ups. A turn that resumes one
		// the model's API cut short starts with the controller's note (`resumed`), and may have no posts.
		const sendPosts = (entries: BoardEntry[], triggerTurn: boolean, resumed?: string) => {
			// The user may ask it on the board too, by its name there.
			if (entries.some((e) => e.from === USER)) userAsked = true;
			const left = live?.timeLeftMs?.();
			const clock = left === undefined ? "" : ` · about ${Math.round(left / 60_000)} minutes remain`;
			const posts = entries.length
				? [
						`Board posts for you (@${live ? sessionOf(live.snapshot().plan) : "coordinator"})${resumed ? ", that turn's again and any since" : ""}${clock}:`,
						entries.map((e) => formatEntry(e, live?.ns)).join("\n\n"),
						...(live ? [sessionWake(live.facts())] : []),
					]
				: [];
			pi.sendMessage(
				{
					customType: "swarm",
					content: [...(resumed ? [resumed] : []), ...posts].join("\n\n"),
					display: true,
				},
				triggerTurn ? { triggerTurn: true, deliverAs: "followUp" } : { deliverAs: "followUp" },
			);
		};
		// The controller hands posts over only between turns here, once a turn is admitted.
		const onMention = (entries: BoardEntry[], opts: { triggerTurn: boolean; resumed?: string }) =>
			sendPosts(entries, opts.triggerTurn, opts.resumed);
		/**
		 * A post for the user, in their session. It starts no turn, but this session's agent has it from the
		 * next one on, so the user can answer here; @user tells that agent whom it is for.
		 */
		const onUserPost = (entry: BoardEntry, folder?: string) => {
			pi.sendMessage({
				customType: "swarm",
				content: `**@${entry.from} → you (@user) · #${entry.seq} · ${defaultClock(entry.ts)}** ${entry.text}`,
				display: true,
			});
			mail.keep(entry, folder);
		};
		// The user's mailbox (mail/session.ts), and the agents they can write to.
		const mail = userMail(pi);
		/** The agents that the user can write to from this session, by name, and whether each is up. */
		const agentNames = (): Map<string, boolean> => {
			const swarm = running();
			const members = swarm?.snapshot().members ?? [];
			const here = members.filter((m) => !RESERVED.has(m.id)).map((m): [string, boolean] => [m.id, true]);
			const names = new Map([
				...reachable(Registry.forAgentDir(agentDir())),
				...(swarm?.secondNames?.() ?? []),
				...here,
			]);
			// What is for this session's own agent is typed here as it is.
			names.delete(self.id);
			return names;
		};
		/** The run that the user last said they write to, of each agent that was in several: its address. */
		const wroteTo = new Map<string, string>();
		/** Ask the user to which run of an agent's they write, of those in several and in none of this folder (mail/typed.ts). */
		const runsOf = (places: Places, ctx: ExtensionContext) =>
			whichRuns(places, wroteTo, ctx.hasUI ? (question, runs) => ctx.ui.select(question, runs) : undefined);
		/**
		 * The user writes, in this run, to agents that are not in it: each has it in its run in this folder, or
		 * in the one that the user says. Why it is not sent, in words, when they say none.
		 */
		const writeOutside = async (
			swarm: LiveSwarm,
			ids: string[],
			ctx: ExtensionContext,
		): Promise<string | undefined> => {
			const members = new Set<string>([ALL, ...swarm.snapshot().members.map((m) => m.id)]);
			const far = ids.filter((id) => !members.has(id));
			if (!far.length) return undefined;
			const at = await runsOf(placesFor(far, Registry.forAgentDir(agentDir()), ctx.cwd), ctx);
			if (typeof at === "string") return at;
			for (const [id, [a]] of at) swarm.writeTo?.(id, a!.addr);
			return undefined;
		};
		/** `everyone` is @all without a run: no run is asked for, since each one has it in all that it is in. */
		const sendToAgents = async (
			typed: string,
			to: string[],
			ctx: ExtensionContext,
			everyone = false,
		): Promise<Sent> => {
			const swarm = running();
			if (!swarm) {
				const registry = Registry.forAgentDir(agentDir());
				const up = everyone ? placesUp(registry) : await runsOf(placesFor(to, registry, ctx.cwd), ctx);
				if (typeof up === "string") return { notes: [up], failed: to };
				return sendTyped(typed, to, { registry, folder: ctx.cwd, up });
			}
			try {
				const why = await writeOutside(swarm, to, ctx);
				if (why) return { notes: [why], failed: to };
				const post = swarm.postAsUser(typed, to);
				const note = swarm.noteOn?.(post.seq);
				const all = to.includes(ALL) ? `, for ${post.to.map((id) => `@${id}`).join(", ")}` : "";
				return { notes: [`#${post.seq} on this run's board${all}.`, ...(note ? [note] : [])], failed: [] };
			} catch (err) {
				return { notes: [`Not sent: ${(err as Error).message}`], failed: to };
			}
		};
		// The agents of the other computers that the user accepts (remote/).
		const computers = otherComputers(pi, onUserPost);
		// Every run that the user can read, this Pi's own among them (runs/).
		const runs = allRuns(pi, kitFor);
		const keys = keyCommands(pi, () => live);
		/** The board and the runs cover the screen: a question behind them would take its keys unseen. */
		const uncovered = async () => {
			while (board || runs.open) await (board ?? runs.left());
		};
		const onAlert = (stall: StallReport, entry: BoardEntry) => {
			onUserPost(entry);
			if (policy.stallTriage === "auto-open")
				void uncovered().then(() => (uiCtx?.hasUI ? openTriage(uiCtx) : undefined));
			void stall;
		};

		/** The user's screen, for a question that opens by itself, once nothing covers it. */
		const screen = async (signal: AbortSignal) => {
			await uncovered();
			return signal.aborted ? undefined : uiCtx?.ui;
		};
		/** Whether the user is typing. A question does not take those keys either: `later` says where it is. */
		const typing = (ui: ExtensionUIContext, later: string): boolean => {
			if (!ui.getEditorText().trim()) return false;
			ui.notify(later, "info");
			return true;
		};
		/** Ask the user about a new agent for the run. An agent's suggestion opens this by itself. */
		const onSuggestion = async (ask: AgentAsk, signal: AbortSignal): Promise<Decision | undefined> => {
			const ui = await screen(signal);
			if (!ui || (ask.by && typing(ui, askLater(ask)))) return undefined;
			return askUser(ui, ask, signal);
		};
		/** Ask the user about the computer of an agent that was introduced, which they have not accepted. */
		const onIntroduction = async (ask: ComputerAsk, signal: AbortSignal): Promise<Acceptance | undefined> => {
			const ui = await screen(signal);
			if (!ui || typing(ui, computerLater(ask))) return undefined;
			return askComputer(ui, ask, signal);
		};

		/** The plan with absolute paths into the repository rewritten as repo-relative ones. */
		const repoRelative = async (plan: SwarmPlan, ctx: ExtensionContext): Promise<SwarmPlan> => {
			const r = relativeBriefs(plan, (await repoRoot(ctx.cwd)) ?? ctx.cwd);
			if (r.changed.length)
				ctx.ui.notify(
					`Rewrote absolute paths as repo-relative ones in the briefs of @${r.changed.join(", @")}: each member works in its own checkout.`,
					"info",
				);
			return r.plan;
		};

		/**
		 * Whether members can work in git worktrees here (the folder is in a git repository; elsewhere
		 * each member works in a subfolder of its own), and whether the repository has no commits yet,
		 * so worktrees branch from a snapshot of the working tree. Otherwise they branch from the last
		 * commit: `uncommitted` is what they will not have. The project's .pi/ is not said, as Pi's and
		 * swarmfs's own, nor an AGENTS.md of its top that is in no commit: members read that one there.
		 */
		const gitState = async (cwd: string): Promise<GitState> => {
			const root = await repoRoot(cwd);
			if (!root) return { git: false };
			if (!(await hasCommit(root))) return { git: true, snapshot: true };
			const left = (await uncommitted(root).catch(() => []))
				.filter((f) => !f.path.startsWith(".pi/") && !(f.untracked && f.path === "AGENTS.md"))
				.map((f) => f.path);
			return { git: true, ...(left.length ? { uncommitted: fewPaths(left) } : {}) };
		};

		/**
		 * The run ended by itself, with no call of this session's: say how, for the user and, from its next
		 * turn on, for this session's agent.
		 */
		const onEnd = (r: Ended) => {
			const how = r.outcome === "done" ? "is done" : "has stopped";
			pi.sendMessage({
				customType: "swarm",
				content: `**The swarm ${how}** · $${r.totals.costUsd.toFixed(3)}\n\n${r.summary ?? ""}`.trim(),
				display: true,
			});
			const moved = checkoutWarning(r);
			if (moved) uiCtx?.ui.notify(moved, "warning");
		};

		/** Start a confirmed plan. Returns what this session's agent is told of it. */
		const startLive = async (plan: SwarmPlan, cardId: string, ctx: ExtensionContext): Promise<string> => {
			const coordinated = !plan.noCoordinator;
			const runBase = sessionActive ? turnBase : sessionUsage(ctx.sessionManager.getEntries());
			const swarm = factory({
				cwd: ctx.cwd,
				plan,
				policy: { ...policy, coordinator: coordinated },
				onSessionPosts: onMention,
				onAlert,
				onUserPost: (e) => onUserPost(e, ctx.cwd),
				onNotice: (m) => uiCtx?.hasUI && uiCtx.ui.notify(m, "warning"),
				userThere: ctx.hasUI,
				...(ctx.hasUI ? { onSuggestion, onIntroduction } : {}),
				onEnd,
				...(coordinated
					? { sessionUsage: () => addUsage(sessionUsage(ctx.sessionManager.getEntries()), runBase, -1) }
					: {}),
			});
			fixture.clear();
			live = swarm;
			// What the user asked for in this turn is the run's work now.
			userAsked = false;
			swarm.subscribe(refresh);
			// Reserve the coordinator's slot before members start, and charge the planning turn so far.
			usageTarget = swarm;
			swarm.setSessionBusy(sessionActive);
			swarm.recordSessionUsage(turnUsage);
			await swarm.start();
			request.clear();
			coordinatorSelf = undefined;
			try {
				if (coordinated)
					coordinatorSelf = { soul: loadSoul("coordinator", "coordinator"), memory: loadMemory("coordinator") };
			} catch {
				// It coordinates without them.
			}
			startedCards.add(cardId);
			const suggest = swarm.suggestions?.on ? ["suggest_agent"] : [];
			const had = pi.getActiveTools();
			const tools = coordinated
				? [...had, ...BOARD_TOOLS, ...COORDINATOR_TOOLS, ...suggest]
				: [...had.filter((t) => t !== "swarm_finish"), ...BOARD_TOOLS, ...suggest];
			pi.setActiveTools([...new Set(tools)]);
			trayHidden = false;
			if (ctx.hasUI) showTray(ctx);
			refresh();
			const snap = swarm.snapshot();
			const briefs = snap.posts.filter((p) => p.kind === "brief").map((p) => p.seq);
			const lack = startsWithout(plan);
			const lacking = lack
				? [`The members started from the last commit, so they do not have what is not committed here: ${lack}.`]
				: [];
			const script = oldScript(ctx.cwd);
			if (script) ctx.ui.notify(script, "warning");
			const prompt = sessionPrompt(swarm.facts());
			if (!coordinated)
				return [
					prompt,
					"\n\n",
					`Started swarm ${plan.id} (${swarm.runId}) without a coordinator. Its briefs are the user's, #${briefs[0]}–#${briefs.at(-1)} on the board, ${snap.plan.boardPath}.`,
					"The members share out the work among themselves, and the run ends by itself once it is done and checked.",
					`You are @${sessionOf(plan)} on their board: read_board shows it, post_message writes there, and what they write to you starts a turn here. What they write to the user and how the run ends show here too.`,
					`The user writes to an agent by its name, such as @${plan.members.find((m) => !isSession(m))!.id}.`,
					...(policy.always ? [MORE_WORK] : []),
					...lacking,
				].join(" ");
			return [
				prompt,
				"\n\n",
				`Started swarm ${plan.id} (${swarm.runId}). Briefs are posted as #${briefs[0]}–#${briefs.at(-1)}; the board is ${snap.plan.boardPath}.`,
				"Members are starting now. Nothing has landed or been verified yet, so the run is not done. Reply in one line and end your turn; members' posts will wake you.",
				...lacking,
				"Members will @mention you on the board, and their posts arrive here as messages. Use post_message to relay the user's instructions (mention the member) and read_board to catch up.",
				`Propose the merge${policy.merge === "user" ? " for the user to run" : ""} in swarm_finish's summary. Do not edit the members' files yourself.`,
			].join(" ");
		};

		// ── Coordinator tools ─────────────────────────────────────────────────

		pi.registerTool({
			name: "swarm_plan",
			label: "Swarm plan",
			description:
				"Propose a swarm for the work the user asks for. The user reviews the plan and starts it; members then work in parallel and hand off on a shared board.",
			promptSnippet: "Propose a swarm plan for the user to approve",
			promptGuidelines: ["Use swarm_plan for work that the user wants a swarm for; call it once with every member."],
			defaultActive: false,
			parameters: Type.Object({
				id: Type.String({ description: "Short kebab-case name, e.g. gguf-peek" }),
				goal: Type.String({ description: "The goal, in one or two sentences" }),
				members: Type.Array(
					Type.Object({
						id: Type.String({
							description:
								"e.g. worker-1, verifier, or the name of an agent that the user or AGENTS.md wants for the work. An id is an agent: one that exists keeps its SOUL.md and memory.md from run to run, and a new id makes a new agent, which the user confirms by starting the plan",
						}),
						role: Type.Union([Type.Literal("worker"), Type.Literal("verifier")]),
						brief: Type.String({
							description:
								"Owner, files (by path relative to the repository root, never absolute), success criteria, who to @mention when done",
						}),
						// Not "shared", the user's own checkout: that is theirs to choose, in the plan's dialog or a plan file.
						workspace: Type.Optional(
							Type.Union([Type.Literal("worktree"), Type.Literal("readonly")], {
								description: "worktree (default for workers) or readonly (default for the verifier)",
							}),
						),
					}),
				),
			}),
			async execute(_id, params, _signal, onUpdate, ctx) {
				if (running()) throw new Error("A swarm is already running. Stop it with /swarm stop first.");
				if (!ctx.hasUI) throw new Error("swarm_plan needs the interactive UI so the user can approve the plan");
				if (planning) planning.called = true;
				here = false;
				if (!ctx.model) throw new Error("No model is selected");
				const plan = await repoRelative(
					buildPlan(params as PlanInput, hostedModelFrom(ctx.model as unknown as SessionModel), {
						...(await gitState(ctx.cwd)),
						coordinator: policy.coordinator,
						...self.forPlan(),
						request: request.text,
					}),
					ctx,
				);
				// The card goes out as a partial result, which Pi draws in this tool's row right away, while
				// the Start prompt waits for the user.
				let shown: PlanDetails | undefined;
				const approved = await confirmPlan(
					plan,
					ctx,
					(p, cardId) => {
						shown = { plan: p, cardId };
						onUpdate?.({ content: text(cardText(p)), details: shown });
					},
					() => {
						here = true;
						request.clear();
					},
				);
				if (!approved && here)
					return {
						content: text(
							"The user wants this work done in this session, without a swarm. Do it yourself now, in this folder.",
						),
						details: shown && { ...shown, outcome: "here" },
					};
				if (!approved) {
					request.declined();
					return {
						content: text("The user cancelled the swarm plan. Ask what to change."),
						details: shown && { ...shown, outcome: "cancelled" },
						terminate: true,
					};
				}
				try {
					let started = await startLive(approved.plan, approved.cardId, ctx);
					if (approved.plan.noCoordinator)
						started += " Reply in one line and end your turn. Read the board when the user asks how it goes.";
					return { content: text(started), details: { ...approved, outcome: "started" } };
				} catch (err) {
					live = undefined;
					usageTarget = undefined;
					refresh();
					throw new Error(`The swarm did not start: ${(err as Error).message}`);
				}
			},
			// Until the plan card arrives (or after an error), the row is the tool name and the plan id.
			renderCall: (args, theme, context) => ({
				render: (width: number) =>
					context.state.card
						? []
						: [clip(theme.fg("toolTitle", theme.bold("swarm_plan ")) + theme.fg("accent", args.id ?? ""), width)],
				invalidate() {},
			}),
			// The plan card: expanded while the user decides, one line once started (ctrl+o expands it).
			renderResult: (result, options, theme, context): Component => {
				const d = result.details as PlanDetails | undefined;
				context.state.card = d?.plan !== undefined;
				if (!d?.plan) {
					const out = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
					return new Text(theme.fg(context.isError ? "error" : "toolOutput", out), 0, 0);
				}
				const started = d.outcome === "started";
				return {
					render: (width: number) => [
						...planLines(kitFor(theme), d.plan, policy, { expanded: options.expanded || !started, started }, width),
						...(d.outcome === "cancelled" ? ["", theme.fg("muted", "Cancelled")] : []),
						...(d.outcome === "here" ? ["", theme.fg("muted", "Done in this session, without a swarm")] : []),
					],
					invalidate() {},
				};
			},
		});

		const needLive = (): LiveSwarm => {
			const s = running();
			if (!s) throw new Error("No swarm is running");
			return s;
		};

		pi.registerTool({
			name: "post_message",
			label: "Post to board",
			description:
				"Post to the swarm board as yourself: as @coordinator, in a run that you coordinate. @mention the members who should act on it, or @user to answer a post the user made on the board. To write to any other agent of this computer, name it in `to`: a post that only speaks of it stays on this board. One that is in no run now has the post in its mailbox when it next joins one.",
			promptGuidelines: ["Use post_message to relay the user's swarm instructions to members, @mentioning them."],
			defaultActive: false,
			parameters: Type.Object({
				text: Type.String(),
				to: Type.Optional(Type.Array(Type.String())),
				kind: Type.Optional(
					Type.Union([Type.Literal("message"), Type.Literal("result"), Type.Literal("reject"), Type.Literal("brief")], {
						description:
							"brief to ask the agent named in `to` for work: a corrected brief that answers its refusal (set ref to it), or one for an agent outside this run; reject to refuse a badly specified request in ref",
					}),
				),
				ref: Type.Optional(Type.Number({ description: "Post number this replies to, or refuses" })),
				introduces: Type.Optional(Type.String({ description: INTRODUCES })),
				...ASK_FIELDS,
			}),
			executionMode: "sequential",
			async execute(_id, params) {
				const swarm = needLive();
				let said: string;
				let failed: string | undefined;
				try {
					const { text, to, ref, introduces } = params;
					const draft = {
						text,
						...(to ? { to: to.flatMap(namesIn) } : {}),
						...(ref ? { ref } : {}),
						...(given(introduces) ? { introduces } : {}),
						...asked(params),
					};
					const entry = swarm.post(swarm.withCard ? await swarm.withCard(draft) : draft);
					const note = swarm.noteOn?.(entry.seq);
					said = postedText(entry, draft.kind);
					if (note) said += `\n\n${note}`;
				} catch (err) {
					failed = (err as Error).message;
					said = failed;
				}
				// A refused post counts too: retrying cannot go on past the post limit or the budget.
				const after = await swarm.afterSessionPost?.(failed);
				if (!after) {
					if (failed) throw new Error(failed);
					return { content: text(said), details: {} };
				}
				refresh();
				if (after.endTurn) turnEnd ??= after.note.split("\n")[0];
				return {
					content: text(`${said}\n\n${after.note}`),
					details: {},
					...(failed ? { isError: true } : {}),
					...(after.endTurn ? { terminate: true } : {}),
				};
			},
		});

		pi.on("before_agent_start", async (event, ctx) => {
			if (event.messageType === "user") request.prompt(event.prompt);
			const options = event.systemPromptOptions;
			options.sections = { ...options.sections, ...self.sections(running() ? coordinatorSelf : undefined) };
			if (always(ctx)) {
				const git = (await repoRoot(ctx.cwd)) !== undefined;
				options.sections.swarm = alwaysPrompt({ git, coordinator: policy.coordinator, ...self.forPlan(), here });
			}
			// Last, since it is what changes: a model then has the rest of the prompt in its cache.
			const elsewhere = await projects.section(...asHere(ctx));
			if (elsewhere) options.sections.projects = elsewhere;
			const content = self.mail(running() !== undefined);
			if (content) return { message: { customType: "swarm-mail", content, display: true } };
		});

		pi.registerTool({
			name: "remember",
			label: "Remember",
			description: REMEMBER.description,
			promptSnippet: REMEMBER.snippet,
			defaultActive: false,
			parameters: Type.Object({ note: Type.String({ description: REMEMBER.note }) }),
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `Kept in your memory.md: ${self.remember(params.note)}` }],
					details: {},
				};
			},
		});

		pi.registerTool({
			name: "whois",
			label: "Who is",
			description: WHOIS.description,
			promptSnippet: WHOIS.snippet,
			promptGuidelines: [...WHOIS.guidelines],
			defaultActive: false,
			parameters: Type.Object({
				name: Type.Optional(Type.String({ description: WHOIS.name })),
				skill: Type.Optional(Type.String({ description: WHOIS.skill })),
			}),
			async execute(_id, params, _signal, _update, ctx) {
				const swarm = needLive();
				const [name, skill] = [given(params.name), given(params.skill)];
				if (skill && swarm.whoCan) return { content: text(swarm.whoCan(skill)), details: {} };
				if (!name) throw new Error(WHOIS.neither);
				if (!swarm.whois) throw new Error("This run cannot say who a name is.");
				const me = sessionOf(swarm.snapshot().plan);
				const elsewhere =
					name.trim().replace(/^@/, "") === me
						? await projects.standing(me, { run: swarm.runId, folder: ctx.cwd })
						: undefined;
				return { content: text([swarm.whois(name), ...(elsewhere ? [elsewhere] : [])].join("\n\n")), details: {} };
			},
		});

		pi.registerTool({
			name: "suggest_agent",
			label: "Suggest an agent",
			description: SUGGEST.description,
			promptSnippet: SUGGEST.snippet,
			promptGuidelines: [...SUGGEST.guidelines],
			defaultActive: false,
			parameters: SUGGEST_PARAMETERS,
			executionMode: "sequential",
			async execute(_id, params) {
				const swarm = needLive();
				const { suggestions } = swarm;
				if (!suggestions) throw new Error("This run takes no new agents.");
				try {
					suggestions.suggest(sessionOf(swarm.snapshot().plan), params);
				} catch (err) {
					const why = `Refused: ${(err as Error).message}.`;
					const again = why === refusedSuggestion;
					refusedSuggestion = why;
					if (!again) throw new Error(why);
					// The same answer twice in one turn: a third try would not change it.
					turnEnd ??= why;
					return { content: text(`${why} Your turn ends here.`), details: {}, isError: true, terminate: true };
				}
				return { content: text(suggestedText(params.id)), details: {} };
			},
		});

		pi.registerTool({
			name: "read_board",
			label: "Read board",
			description: "Read swarm board posts after a post number (default: after your last read).",
			defaultActive: false,
			parameters: Type.Object({ after: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
			executionMode: "sequential",
			async execute(_id, params, _signal, _update, ctx) {
				const page = needLive().read(params.after, params.limit);
				// Every page is returned whole. It is a wait when it is empty, or when this turn already read
				// the same position and nothing newer has been posted since: polling. Paging through
				// history, read before or not, moves forward and is not. The last wait in a turn ends it.
				const at = `${params.after ?? "next"}:${params.limit ?? ""}`;
				const last = page.entries.at(-1)?.seq ?? 0;
				const polled = pagesThisTurn.has(at) && pagesThisTurn.get(at)! >= last;
				pagesThisTurn.set(at, last);
				const news = await projects.news(...asHere(ctx));
				const shown = [formatPage(page, live?.ns), ...(news ? [news] : [])].join("\n\n");
				if (page.entries.length && !polled) return { content: text(shown), details: {} };
				const w = waited(
					page.entries.length
						? `${shown}\n\nYou read this same page earlier in this turn, and nothing has been posted since.`
						: shown,
				);
				return { content: text(w.note), details: {}, ...(w.endTurn ? { terminate: true } : {}) };
			},
		});

		pi.registerTool({
			name: "swarm_finish",
			label: "Finish swarm",
			description:
				"End the swarm once members have landed their work and the verifier has signed off: stops members, removes clean worktrees (branches stay) and writes results.json. It is refused while that is not so (and in a timed run until the time warning), unless blocker names what stops all useful work. Call it once.",
			defaultActive: false,
			parameters: Type.Object({
				summary: Type.String({ description: "What was done and which branches to merge" }),
				blocker: Type.Optional(
					Type.String({
						description:
							"Only to finish before the work is done (or before a timed run's warning): the blocker that stops all useful work. An answer that the user has not given yet is none: tell them what you need and end your turn. Left out otherwise",
					}),
				),
			}),
			executionMode: "sequential",
			async execute(_id, params) {
				const r = await needLive().finish(params.summary, params.blocker, userAsked);
				if ("refused" in r) {
					refresh();
					if (r.endTurn) turnEnd ??= r.refused.split("\n")[0];
					return { content: text(r.refused), details: {}, ...(r.endTurn ? { terminate: true } : {}) };
				}
				refresh();
				const moved = checkoutWarning(r);
				if (moved) uiCtx?.ui.notify(moved, "warning");
				return {
					content: text(
						`Swarm finished (${r.outcome}). Cost $${r.totals.costUsd.toFixed(3)}. ${leftIn(r)}${moved ? ` ${moved}` : ""}`,
					),
					details: {},
				};
			},
		});

		// ── Screens ───────────────────────────────────────────────────────────

		const openMember = (id: MemberId) => {
			const lines = live?.recent(id) ?? [];
			pi.appendEntry("swarm-open", { member: id, texts: lines });
		};
		pi.registerEntryRenderer<{ member: string; texts: string[] }>("swarm-open", (entry, _o, theme) => ({
			render: (width: number) => {
				const d = entry.data;
				if (!d) return [];
				const body = d.texts.length ? d.texts.join("\n\n---\n\n") : "_No assistant text yet._";
				return [
					theme.fg("accent", theme.bold(`@${d.member} · recent turns`)),
					...kitFor(theme).markdown(body, width, 1),
				];
			},
			invalidate() {},
		}));

		const openBoard = (ctx: ExtensionContext): Promise<void> => {
			const open = boardScreen(ctx).finally(() => {
				if (board === open) board = undefined;
			});
			board = open;
			return open;
		};
		const boardScreen = async (ctx: ExtensionContext) => {
			const snap = requireSwarm(ctx);
			if (!snap) return;
			const view = new BoardView(snap, live?.takesUserPosts ? { ...policy, userPosts: "direct" } : policy);
			const action = await ctx.ui.custom<ReturnType<BoardView["handleInput"]>>(
				(tui, theme, _kb, done) => {
					const unsubscribe = subscribeAll(() => {
						const s = active();
						if (s) view.update(s);
						tui.requestRender();
					});
					return {
						render: (width: number) => view.render(kitFor(theme), width, tui.terminal.rows),
						handleInput: (data: string) => {
							const result = view.handleInput(data);
							if (result) {
								unsubscribe();
								done(result);
							}
							tui.requestRender();
						},
						invalidate() {},
					};
				},
				{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } },
			);
			if (!action || action.type === "close") return;
			const swarm = running();
			if (action.type === "post") {
				const msg = await ctx.ui.input(
					"Post to the board as you",
					"@worker-1 …, @all …, or brief: @worker-1 … for work",
				);
				if (!msg?.trim()) return;
				if (swarm) {
					const names = agentNames();
					const why = await writeOutside(
						swarm,
						addressees(msg, (id) => names.has(id)),
						ctx,
					);
					if (why) return ctx.ui.notify(why, "warning");
					const { seq } = swarm.postAsUser(msg);
					ctx.ui.notify([`Posted #${seq}`, swarm.noteOn?.(seq)].filter(Boolean).join(". "), "info");
				} else ctx.ui.notify("Fixture mode: nothing is posted.", "info");
				return;
			}
			if (!swarm) {
				ctx.ui.notify(`Fixture mode: would ${action.type} @${action.member}.`, "info");
				return;
			}
			if (action.type === "open") openMember(action.member);
			else ctx.ui.notify(swarm.nudge(action.member), "info");
		};

		const openTriage = async (ctx: ExtensionContext) => {
			const snap = requireSwarm(ctx);
			if (!snap) return;
			if (!snap.stall) {
				ctx.ui.notify("No stall right now. The monitor will alert you if one appears.", "info");
				return;
			}
			const view = new TriageView(snap);
			const result = await ctx.ui.custom<ReturnType<TriageView["handleInput"]>>((tui, theme, _kb, done) => ({
				render: (width: number) => view.render(kitFor(theme), width),
				handleInput: (data: string) => {
					const r = view.handleInput(data);
					if (r) done(r);
					tui.requestRender();
				},
				invalidate() {},
			}));
			if (!result || result.type === "later") return;
			if (result.type === "board") return openBoard(ctx);
			const swarm = running();
			const member = snap.stall.member;
			if (!swarm) {
				ctx.ui.notify(`Fixture mode: would run "${result.action.label}" (${result.action.description}).`, "info");
				return;
			}
			try {
				const key = result.action.key;
				if (key === "o") return openMember(member);
				const msg =
					key === "d"
						? await swarm.deliver(member)
						: key === "n"
							? swarm.nudge(member)
							: key === "c"
								? await swarm.compact(member)
								: key === "k"
									? await swarm.replace(member)
									: `Unknown action ${key}`;
				ctx.ui.notify(msg, "info");
			} catch (err) {
				ctx.ui.notify(`${result.action.label} failed: ${(err as Error).message}`, "error");
			}
		};

		const showStatus = (ctx: ExtensionContext) => {
			const snap = requireSwarm(ctx);
			if (!snap) return;
			pi.appendEntry("swarm-status", { at: snap.now });
		};
		pi.registerEntryRenderer("swarm-status", (_entry, _options, theme) => ({
			render: (width: number) => {
				const snap = active();
				return snap ? trayLines(kitFor(theme), snap, policy, width) : [theme.fg("muted", "no swarm running")];
			},
			invalidate() {},
		}));

		// The agents in the host's registry (registry.ts): those up in running swarms, then the persistent
		// ones, as the registry's own ndb text; with a pair, only the agents that have it.
		const listAgents = (query: string, ctx: ExtensionContext) => {
			const registry = Registry.forAgentDir(agentDir());
			const pair = /^([^=\s]+)(?:=|\s+)(\S+)$/.exec(query);
			if (query && !pair) {
				ctx.ui.notify("Usage: /swarm agents [<attr>=<value>], such as /swarm agents skill=verifier", "info");
				return;
			}
			try {
				const entries = pair
					? registry
							.search(pair[1]!, pair[2]!)
							.map((m) => m.entry)
							.filter((e) => attrValue(e, "agent") !== undefined)
					: registry.entries();
				const text = entries.length ? formatNdb(entries) : "";
				const away = pair ? [] : [...reachable(registry)].filter(([, up]) => !up).map(([id]) => id);
				pi.appendEntry("swarm-agents", {
					root: registry.root,
					query: pair ? `${pair[1]}=${pair[2]}` : "",
					text,
					away: away.map((id) => {
						const n = waiting(id).length;
						return `@${id}${n ? ` (${n} in its mailbox)` : ""}`;
					}),
				});
			} catch (err) {
				ctx.ui.notify(`Could not read the registry ${registry.root}: ${(err as Error).message}`, "warning");
			}
		};
		type Listed = { root: string; query: string; text: string; away?: string[] };
		pi.registerEntryRenderer<Listed>("swarm-agents", (entry, _o, theme) => ({
			render: (width: number) => {
				const d = entry.data;
				if (!d) return [];
				const title = theme.fg("accent", theme.bold(`agents${d.query ? ` with ${d.query}` : ""} · ${d.root}`));
				const wrap = (l: string) => (l ? wrapTextWithAnsi(l, Math.max(1, width)) : [""]);
				const none = d.query ? "no agent has it" : "no agent is up, and none is kept in local";
				const lines = d.text.trimEnd().replaceAll("\t", "    ").split("\n");
				const away = d.away?.length ? wrap(`not up, and you can write to them: ${d.away.join(", ")}`) : [];
				return [
					title,
					...(d.text ? lines.flatMap(wrap) : [theme.fg("muted", none)]),
					...away.map((l) => theme.fg("muted", l)),
				];
			},
			invalidate() {},
		}));

		/**
		 * What Pi completes after an @: the agents the user can write to, where a text begins with one, and
		 * then the files, as ever. Pi completes a file name with synchronous calls on its folder. In the
		 * mounted folder, whose files Pi itself serves, that would be a wait without an end (mount.ts), so no
		 * names are completed there.
		 */
		const completeNames = (ctx: ExtensionContext) =>
			ctx.ui.addAutocompleteProvider((current: AutocompleteProvider) => {
				const mounted = (lines: string[], line: number, col: number) => {
					const socket = running()?.userSocket;
					const folders = socket ? foldersOf(socket) : [];
					return folders.length > 0 && namesFileIn(folders, (lines[line] ?? "").slice(0, col), ctx.cwd);
				};
				return {
					...(current.triggerCharacters ? { triggerCharacters: current.triggerCharacters } : {}),
					getSuggestions: async (lines, line, col, options) => {
						const files = mounted(lines, line, col) ? null : await current.getSuggestions(lines, line, col, options);
						const typed =
							line === 0 ? /^\s*(?:@[\w-]+[,:;]?\s+)*(@[\w-]*)$/.exec((lines[0] ?? "").slice(0, col))?.[1] : undefined;
						if (!typed) return files;
						const names = [...agentNames()].map(([id, up]) => [
							id,
							up ? "agent" : "agent, not up: it goes to its mailbox",
						]);
						if (names.length) names.push([ALL, running() ? "everyone in this run" : "every agent"]);
						const agents = names
							.filter(([id]) => `@${id}`.startsWith(typed.toLowerCase()))
							.map(([id, description]) => ({ value: `@${id}`, label: `@${id}`, description }));
						if (!agents.length) return files;
						return { prefix: typed, items: [...agents, ...(files?.prefix === typed ? files.items : [])] };
					},
					applyCompletion: (...args) => current.applyCompletion(...args),
					shouldTriggerFileCompletion: (lines, line, col) =>
						!mounted(lines, line, col) && (current.shouldTriggerFileCompletion?.(lines, line, col) ?? true),
				};
			});

		/** The swarm whose files /swarm mount and unmount act on, or undefined once the user is told why there is none. */
		const mountable = (ctx: ExtensionContext): LiveSwarm | undefined => {
			const swarm = running();
			if (!swarm?.mount) ctx.ui.notify(`No swarm is running, so there are no files to mount. ${howToStart()}.`, "info");
			return swarm?.mount ? swarm : undefined;
		};

		/** /swarm mount: the run's files as a folder, for a shell. `where` is ~/swarm unless given. */
		const mountFiles = async (where: string, ctx: ExtensionContext) => {
			const swarm = mountable(ctx);
			if (!swarm) return;
			if (swarm.mounted) {
				ctx.ui.notify(
					`The swarm's files are at ${shellPath(swarm.mounted)} already. /swarm unmount takes them away.`,
					"info",
				);
				return;
			}
			// Up to 1.10, Pi's editor leaves the @ before a folder that it has completed.
			const named = where.replace(/^(["'])(.*)\1$/, "$2").replace(/^@/, "");
			const folder = absolute(named || "~/swarm", ctx.cwd);
			try {
				await swarm.mount!(folder);
			} catch (err) {
				ctx.ui.notify(`Could not mount the swarm's files: ${(err as Error).message}`, "warning");
				return;
			}
			if (
				!swarm.takesUserPosts &&
				ctx.hasUI &&
				(await ctx.ui.confirm(
					"Post to the agents yourself?",
					"This swarm takes your words through the coordinator (the setting userPosts). To post from the folder, and from /swarm board, it has to take them from you too. This is for this run only.",
				))
			)
				swarm.takeUserPosts?.();
			const at = shellPath(folder);
			const { members, plan } = swarm.snapshot();
			const agent = members.find((m) => !isSession(m))?.id ?? sessionOf(plan);
			// Each command has a line of its own, to copy whole. After a quoted folder, a shell joins the rest.
			const lines = swarm.takesUserPosts
				? [
						`The swarm's files are at ${at}. To write to an agent, as you:`,
						`  echo 'use only the standard library' > ${at}/agents/${agent}/post`,
						"What became of that post:",
						`  cat ${at}/agents/${agent}/post`,
					]
				: [
						`The swarm's files are at ${at}, for you to read. What @${agent} is doing:`,
						`  cat ${at}/agents/${agent}/status`,
					];
			lines.push(
				"The next post for you. It waits for one, and Ctrl-C does not stop it:",
				`  cat ${at}/inbox`,
				"/swarm unmount takes the folder away, and so does the end of the run.",
			);
			if (!swarm.takesUserPosts)
				lines.push(
					"To post from there too, set userPosts to direct (docs/agents.md), or unmount them, mount them again and accept.",
				);
			ctx.ui.notify(lines.join("\n"), "info");
		};

		const unmountFiles = async (ctx: ExtensionContext) => {
			const swarm = mountable(ctx);
			if (!swarm) return;
			const folder = swarm.mounted;
			if (!folder) {
				ctx.ui.notify("The swarm's files are not mounted. /swarm mount does it.", "info");
				return;
			}
			await swarm.unmount?.();
			ctx.ui.notify(`The swarm's files are no longer at ${shellPath(folder)}.`, "info");
		};

		/** The running swarm's new agents, or undefined once the user is told that there is none. */
		const joinable = (ctx: ExtensionContext): Suggestions | undefined => {
			const s = running()?.suggestions;
			if (!s) ctx.ui.notify(`No swarm is running, so there is none to add an agent to. ${howToStart()}.`, "info");
			return s;
		};

		/**
		 * /swarm clone: a new agent, with what another has (clone.ts). Without a screen it makes none: `pi -p` is a
		 * command that any program can run, an agent's too, and only the user makes an agent.
		 */
		const clone = (words: string[], ctx: ExtensionContext) => {
			if (!ctx.hasUI) {
				process.stderr.write("/swarm clone needs Pi's screen, so that it is you who makes the agent: none was made.\n");
				process.exitCode = 1;
				return;
			}
			const { text, type } = cloneText(words, ctx.cwd);
			ctx.ui.notify(text, type);
		};

		/** /swarm add-agent: the user's own request, with the same question and start as an agent's suggestion. */
		const addAgent = async (rest: string, ctx: ExtensionContext) => {
			const suggestions = joinable(ctx);
			if (!suggestions) return;
			const asked = addArgs(rest);
			if (!asked) return ctx.ui.notify(ADD_USAGE, "info");
			try {
				await suggestions.add(asked);
			} catch (err) {
				ctx.ui.notify(`Could not add @${asked.id}: ${(err as Error).message}`, "warning");
			}
		};

		/** /swarm suggestions: the one that waits for an answer; `on` and `off` say whether the agents may make any. */
		const showSuggestions = async (arg: string, ctx: ExtensionContext) => {
			const suggestions = joinable(ctx);
			if (!suggestions) return;
			if (arg) suggestions.set(arg === "on");
			else if (await suggestions.review()) return;
			ctx.ui.notify(suggestionsText(suggestions), "info");
		};

		const loadScene = async (scene: Scene, ctx: ExtensionContext) => {
			if (running()) {
				ctx.ui.notify("A swarm is running; stop it before loading a demo scene.", "warning");
				return;
			}
			live = undefined;
			if (scene === "plan") return runFixturePlan(ctx);
			const snap = fixture.setScene(scene);
			trayHidden = false;
			showTray(ctx);
			if (scene === "board") return openBoard(ctx);
			if (scene === "stall" && snap.stall) {
				const stall = snap.stall;
				pi.sendMessage({
					customType: "swarm",
					content: `**@monitor → you · #${stall.alertSeq} · ${defaultClock(stall.detectedAt)}** ${snap.posts.find((p) => p.seq === stall.alertSeq)?.text ?? ""} Rules hit: ${stall.rules.join(", ")}. Press alt+t or run /swarm triage.`,
					display: true,
				});
				if (policy.stallTriage === "auto-open") await openTriage(ctx);
			}
		};

		const stop = async (arg: string, ctx: ExtensionContext) => {
			const snap = requireSwarm(ctx);
			if (!snap) return;
			const member = arg.replace(/^@/, "").trim();
			const swarm = running();
			if (!swarm) {
				if (member) {
					if (!fixture.stop(member)) ctx.ui.notify(`No stoppable member @${member}`, "warning");
					else ctx.ui.notify(`Stopped @${member} (fixture)`, "info");
					return;
				}
				fixture.stop();
				ctx.ui.setWidget(WIDGET, undefined);
				ctx.ui.notify(`Stopped ${snap.plan.id} (fixture). The board and worktrees are kept.`, "info");
				return;
			}
			if (member) {
				ctx.ui.notify(await swarm.stopMember(member), "info");
				return;
			}
			const r = await swarm.stop();
			if (!sessionActive) usageTarget = undefined;
			ctx.ui.setWidget(WIDGET, undefined);
			refresh();
			ctx.ui.notify(
				`Stopped ${snap.plan.id} · $${r.totals.costUsd.toFixed(3)}. The board, branches and any dirty worktrees are kept.`,
				"info",
			);
			const moved = checkoutWarning(r);
			if (moved) ctx.ui.notify(moved, "warning");
		};

		const plan = async (goal: string, ctx: ExtensionContext) => {
			if (running()) {
				ctx.ui.notify("A swarm is already running. Open it with /swarm board, or stop it with /swarm stop.", "warning");
				return;
			}
			if (!ctx.model) {
				ctx.ui.notify("Pick a model first (for example --provider llamacpp --model qwen3.5-9b).", "warning");
				return;
			}
			const { git } = await gitState(ctx.cwd);
			planTool();
			here = false;
			request.typed(goal, false);
			planning = { again: `Run /swarm ${goal} again`, only: true, called: false, nudged: false };
			pi.sendUserMessage(planningPrompt(goal, { git, coordinator: policy.coordinator, ...self.forPlan() }));
		};

		/**
		 * Start a saved plan ({id, goal, members}, e.g. an earlier run's plan.json) on the session's
		 * model, after the usual approval. The coordinator then gets its prompt and the start notice. A run
		 * saved without one starts without one, and the notice starts no turn.
		 */
		const planFromFile = async (file: string, ctx: ExtensionContext) => {
			if (running()) {
				ctx.ui.notify("A swarm is already running. Stop it with /swarm stop first.", "warning");
				return;
			}
			if (!ctx.model) {
				ctx.ui.notify("Pick a model first (for example --provider llamacpp --model qwen3.5-9b).", "warning");
				return;
			}
			let input: PlanInput;
			let { coordinator } = policy;
			let words: string | undefined;
			try {
				const raw = JSON.parse(readFileSync(resolve(ctx.cwd, file), "utf8")) as PlanInput & {
					noCoordinator?: unknown;
					request?: unknown;
				};
				if (raw.noCoordinator === true) coordinator = false;
				if (typeof raw.request === "string") words = shorten(raw.request.trim());
				input = {
					id: raw.id,
					goal: raw.goal,
					members: raw.members
						.filter((m) => m.role === "worker" || m.role === "verifier")
						.map((m) => {
							const kind = (m.workspace as { kind?: string } | string | undefined) ?? undefined;
							const ws = typeof kind === "string" ? kind : kind?.kind;
							return {
								id: m.id,
								role: m.role,
								brief: m.brief,
								...(ws === "worktree" || ws === "shared" || ws === "readonly" ? { workspace: ws } : {}),
							};
						}),
				};
			} catch (err) {
				ctx.ui.notify(`Could not read plan ${file}: ${(err as Error).message}`, "warning");
				return;
			}
			const approved = await confirmPlan(
				await repoRelative(
					buildPlan(input, hostedModelFrom(ctx.model as unknown as SessionModel), {
						...(await gitState(ctx.cwd)),
						coordinator,
						...self.forPlan(),
						request: words,
					}),
					ctx,
				),
				ctx,
			);
			if (!approved) return;
			try {
				const started = await startLive(approved.plan, approved.cardId, ctx);
				if (approved.plan.noCoordinator) pi.sendMessage({ customType: "swarm", content: started, display: true });
				else pi.sendUserMessage(started);
			} catch (err) {
				live = undefined;
				usageTarget = undefined;
				refresh();
				ctx.ui.notify(`The swarm did not start: ${(err as Error).message}`, "warning");
			}
		};

		pi.registerCommand("swarm", {
			description:
				"Plan and start a swarm: /swarm <goal> · board · status · runs · agents · mail · hosts · revoke [<agent>] · new-key <agent> · clone <agent> [<new name>] · mount [folder] · triage · stop [@member] · add-agent <id> <role> <brief> · suggestions · demo <scene>",
			getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
				const [sub, rest] = prefix.split(/\s+/, 2);
				if (sub === "demo" && rest !== undefined) {
					return SCENES.filter((s) => s.startsWith(rest)).map((s) => ({ value: `demo ${s}`, label: s }));
				}
				// A subcommand typed in full gets no menu: Pi's Enter applies an argument completion instead of
				// submitting, so an open menu would make `/swarm board` take two Enters.
				if (SUBCOMMANDS.some((c) => c.name === prefix)) return null;
				const items = SUBCOMMANDS.filter((c) => c.name.startsWith(prefix)).map((c) => ({
					value: c.name,
					label: c.name,
					description: c.description,
				}));
				return items.length ? items : null;
			},
			handler: async (args, ctx) => {
				uiCtx = ctx;
				await self.opened;
				const [sub = "", ...restParts] = args.trim().split(/\s+/);
				const rest = restParts.join(" ");
				switch (sub) {
					case "":
						if (active()) return showStatus(ctx);
						ctx.ui.notify(
							"Usage: /swarm <goal> · board · status · runs · agents · mail · hosts · revoke [<agent>] · new-key <agent> · clone <agent> [<new name>] · mount [folder] · unmount · triage · stop [@member] · add-agent <id> <role> <brief> · suggestions [on|off] · demo <scene>",
							"info",
						);
						return;
					case "board":
						return openBoard(ctx);
					case "status":
						return showStatus(ctx);
					case "agents":
						return listAgents(rest, ctx);
					case "mail":
						return rest ? plan(args.trim(), ctx) : mail.show(ctx);
					case "hosts":
						return rest ? plan(args.trim(), ctx) : computers.show(ctx);
					case "revoke":
						return restParts.length > 1 ? plan(args.trim(), ctx) : keys.revoke(rest, ctx);
					case "new-key":
						return restParts.length > 1 ? plan(args.trim(), ctx) : keys.newKey(rest, ctx);
					case "clone":
						return restParts.length > 2 ? plan(args.trim(), ctx) : clone(restParts, ctx);
					case "runs":
						return rest ? plan(args.trim(), ctx) : runs.show(ctx);
					case "mount": {
						// The folder as typed: its spaces are its own. Several words that are no path are a goal.
						const where = args.trim().slice(sub.length).trim();
						return restParts.length > 1 && !/^[~/."']/.test(where) ? plan(args.trim(), ctx) : mountFiles(where, ctx);
					}
					case "unmount":
						return rest ? plan(args.trim(), ctx) : unmountFiles(ctx);
					case "triage":
						return openTriage(ctx);
					case "stop":
						return stop(rest, ctx);
					case "add-agent":
						return addAgent(args.trim().slice(sub.length).trim(), ctx);
					case "suggestions":
						return /^(on|off)?$/.test(rest) ? showSuggestions(rest, ctx) : plan(args.trim(), ctx);
					case "plan":
						if (!rest) {
							ctx.ui.notify(
								"Usage: /swarm plan <file> starts a saved plan, such as an earlier run's plan.json. To plan a new swarm, run /swarm <goal>.",
								"info",
							);
							return;
						}
						return planFromFile(rest, ctx);
					case "demo": {
						const scene = (rest || "running") as Scene;
						if (!SCENES.includes(scene)) {
							ctx.ui.notify(`Unknown scene "${rest}". Pick one of: ${SCENES.join(", ")}`, "warning");
							return;
						}
						return loadScene(scene, ctx);
					}
					default:
						return plan(args.trim(), ctx);
				}
			},
		});

		pi.registerShortcut("alt+s", { description: "Open the swarm board", handler: async (ctx) => openBoard(ctx) });
		pi.registerShortcut("alt+t", { description: "Open swarm stall triage", handler: async (ctx) => openTriage(ctx) });
		pi.registerShortcut("alt+w", {
			description: "Hide or show the swarm tray",
			handler: async (ctx) => {
				if (!active()) return;
				trayHidden = !trayHidden;
				showTray(ctx);
			},
		});
	};
}

export default createSwarmExtension();
