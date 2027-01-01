// The agent that the user's own Pi session is: the one that answers what they type without naming an
// agent. It is the default agent of the folder that Pi is open in (default-agent.ts), unless they open Pi
// as another agent of this computer:
//
//	pi --agent worker-1
//
// That session is worker-1, as a member of a run is: it has worker-1's SOUL.md, memory.md, mailbox and key
// (home.ts), in whatever folder Pi is open. The default agent's files in that folder are then another
// agent's. An agent that does not exist yet is made only once the user says so.
//
// Whichever it is, it coordinates the runs that it starts, as @coordinator, or takes part in them under its
// own name, in those without a coordinator (plan.ts sessionOf).
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isAgentId } from "./a2a.ts";
import { copyTemplate, type DefaultAgent, defaultAgent } from "./default-agent.ts";
import {
	hasHome,
	homeOf,
	homesHere,
	loadMemory,
	loadSoul,
	type Memory,
	makeHome,
	memorySection,
	remember,
	rememberIn,
	SOUL_FILE,
	type Soul,
	soulSection,
} from "./home.ts";
import { makeKey } from "./identity.ts";
import { isAgent, mailFor } from "./mail/maildir.ts";
import { shellPath } from "./paths.ts";
import { RESERVED } from "./plan.ts";
import { agentDir, Registry } from "./registry.ts";
import { Names } from "./remote/names.ts";
import { DEFAULT_AGENT, type MemberId } from "./types.ts";

/** The flag that opens Pi as another agent. */
export const AGENT_FLAG = "agent";
const STATUS = "swarm-agent";
const COORDINATOR = "coordinator";

/** Who the session is, and what it has of its own. */
export interface Self extends DefaultAgent {
	id: MemberId;
}

/** What an agent other than the folder's own has, from its folder (home.ts). */
export function agentHere(id: MemberId, env: NodeJS.ProcessEnv = process.env): Self {
	// Its role's default SOUL.md is about work in a team, which a session of the user's is not.
	const soul = loadSoul(id, "worker", env);
	const memory = loadMemory(id, env);
	return { id, home: homeOf(id, env), ...(soul.own ? { soul: soul.text } : {}), ...(memory ? { memory } : {}) };
}

/** Why Pi cannot be opened as `id`, or undefined when it can, if need be once the agent is made. */
export function notToBe(id: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (!isAgentId(id))
		return `${JSON.stringify(id)} is no agent's name, which has only lowercase letters, digits and inner hyphens`;
	if (id === COORDINATOR || id === DEFAULT_AGENT) return undefined;
	if (RESERVED.has(id)) return `@${id} is a name that swarmfs uses itself, and no agent's`;
	if (hasHome(id, env)) return undefined;
	const far = Names.forHost(Registry.forAgentDir(agentDir(env)), env).holder(id);
	return far && `@${id} is an agent of another computer, ${far.sys}: open Pi there, with --agent ${far.agent}`;
}

/** Who the session's agent is, and that it is the user's own session, before its SOUL.md. */
function whoYouAre({ id, home, soul }: Self): string {
	const path = join(home, SOUL_FILE);
	const here = "what the user types without naming an agent is for you";
	if (id === DEFAULT_AGENT)
		return `This is your SOUL.md, at ${path}. You are the default agent of this folder: ${here}. This file is yours alone: no other agent reads it.\n\n${soul}`;
	const you = `You are @${id}, and this is the user's own Pi session, which they opened as you: ${here}.`;
	return soul
		? `This is your SOUL.md, at ${path}. ${you} This file is yours alone: no other agent reads it.\n\n${soul}`
		: `${you} You have no SOUL.md yet. It would be at ${path}, say who you are and what your duty is, and be yours alone.`;
}

/**
 * What the session's agent has in its system prompt: what it is itself and, while it coordinates a swarm,
 * what it is as that swarm's @coordinator.
 */
export function selfSections(
	self: Self | undefined,
	coordinator?: { soul?: Soul; memory?: Memory },
): { soul?: string; memory?: string } {
	const souls: string[] = [];
	const itself = self?.id === COORDINATOR;
	if (self && (self.soul || self.id !== DEFAULT_AGENT)) souls.push(whoYouAre(self));
	if (coordinator?.soul && !(itself && self.soul)) {
		if (souls.length)
			souls.push(
				itself
					? "A swarm runs now, and you coordinate it."
					: "A swarm runs now, and you are its @coordinator as well. While it runs, this comes first.",
			);
		souls.push(soulSection(coordinator.soul));
	}
	const memories: string[] = [];
	if (self?.memory)
		memories.push(
			memorySection(self.memory, self.id === DEFAULT_AGENT ? "sessions in this folder" : "runs and sessions"),
		);
	if (coordinator?.memory && !itself && (coordinator.memory.text || !memories.length)) {
		if (memories.length) memories.push("You have notes from coordinating swarms, in any project, as well.");
		memories.push(memorySection(coordinator.memory));
	}
	return {
		...(souls.length ? { soul: souls.join("\n\n") } : {}),
		...(memories.length ? { memory: memories.join("\n\n") } : {}),
	};
}

export function sessionAgent(
	pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools" | "registerFlag" | "getFlag">,
	env: NodeJS.ProcessEnv = process.env,
) {
	pi.registerFlag(AGENT_FLAG, {
		type: "string",
		description: "Open the session as this agent, with its own SOUL.md, memory and mailbox, such as worker-1",
	});
	let id: MemberId = DEFAULT_AGENT;
	let self: Self | undefined;
	/** The folder that Pi is open in, which is the project of what the session notes. */
	let project: string | undefined;
	let refused: string | undefined;
	let mail: ReturnType<typeof mailFor>;

	/** What the user gets to see in a folder: the template of its default agent, where it lacks that. */
	const template = (ctx: ExtensionContext) => {
		// `pi -p` runs in a folder and is not opened in it: a script leaves no files behind.
		if (!ctx.hasUI) return;
		try {
			const made = copyTemplate(ctx.cwd, env);
			if (made.length) ctx.ui.notify(`Copied the default agent's template to this folder: ${made.join(", ")}`, "info");
		} catch (err) {
			warn(ctx, "Could not copy the default agent's template to this folder", err);
		}
	};
	const warn = (ctx: ExtensionContext, what: string, err: unknown) =>
		ctx.hasUI && ctx.ui.notify(`${what}: ${(err as Error).message}`, "warning");

	/** Whether `name` is an agent here: one that is not is made, if the user says so. */
	const made = async (name: string, ctx: ExtensionContext, opening: boolean): Promise<boolean> => {
		if (hasHome(name, env)) return true;
		const here = homesHere(env)
			.filter((x) => isAgent(x, env))
			.map((x) => `@${x}`)
			.join(", ");
		const none = `there is no agent @${name} on this computer yet${here ? `, which has ${here}` : ""}`;
		if (!ctx.hasUI) {
			refused = `${none}. Open Pi with its screen to make it: pi --${AGENT_FLAG} ${name}`;
			return false;
		}
		// The answer holds for this Pi: a new or resumed session in it does not ask again.
		if (!opening) return false;
		const yes = `Yes, make @${name}`;
		const said = await ctx.ui.select(
			`T${none.slice(1)}. Make it?`,
			[yes, "No, open Pi as the default agent of this folder"],
			{ blockedKind: "permission" },
		);
		if (said !== yes) return false;
		const home = makeHome(name, env);
		ctx.ui.notify(`Made @${name}. Say who it is in ${shellPath(join(home, SOUL_FILE))}.`, "info");
		return true;
	};

	/** The agent that the flag names, if the session can be that one, or else the default agent. */
	const flagged = async (flag: string, ctx: ExtensionContext, opening: boolean): Promise<MemberId> => {
		const name = flag.trim().replace(/^@/, "").toLowerCase();
		const why = notToBe(name, env);
		if (why) {
			if (!ctx.hasUI) refused = why;
			else ctx.ui.notify(`This session is the default agent's: ${why}.`, "error");
			return DEFAULT_AGENT;
		}
		return name === DEFAULT_AGENT || (await made(name, ctx, opening)) ? name : DEFAULT_AGENT;
	};

	const open = async (ctx: ExtensionContext, reason: string): Promise<void> => {
		id = DEFAULT_AGENT;
		self = undefined;
		project = ctx.cwd;
		refused = undefined;
		mail = undefined;
		// What a folder tells its agents counts only where the user trusts it, as with Pi's own settings in it.
		const trusted = ctx.isProjectTrusted();
		if (trusted) template(ctx);
		const flag = pi.getFlag(AGENT_FLAG);
		try {
			if (typeof flag === "string") id = await flagged(flag, ctx, reason === "startup");
			if (id !== DEFAULT_AGENT) self = agentHere(id, env);
		} catch (err) {
			id = DEFAULT_AGENT;
			if (!ctx.hasUI) refused = (err as Error).message;
			else warn(ctx, "This session is the default agent's", err);
		}
		if (id === DEFAULT_AGENT && trusted)
			try {
				const own = defaultAgent(ctx.cwd);
				self = own && { id, ...own };
			} catch (err) {
				warn(ctx, "This folder's default agent has no SOUL.md and memory.md in this session", err);
			}
		if (ctx.hasUI && self)
			try {
				// Any agent has a folder on this host, with its key at least.
				makeKey(id, env);
			} catch {
				// A run says so, once this agent takes part in one.
			}
		if (ctx.hasUI) ctx.ui.setStatus(STATUS, id === DEFAULT_AGENT ? undefined : ctx.ui.theme.fg("accent", `@${id}`));
		if (self?.memory) pi.setActiveTools([...new Set([...pi.getActiveTools(), "remember"])]);
	};
	let opened: Promise<void> = Promise.resolve();

	return {
		/**
		 * The user has opened Pi in a folder: copy what it lacks, and find out who this session is. That may
		 * be a question for them. In RPC mode Pi takes the answer only once session_start is over, so there
		 * the question is left open, and what comes in waits for the answer (opened).
		 */
		async start(ctx: ExtensionContext, reason = "startup"): Promise<void> {
			opened = open(ctx, reason);
			if (ctx.mode !== "rpc") await opened;
		},
		/** Settles once it is known who this session is. */
		get opened(): Promise<void> {
			return opened;
		},
		/** Its name: DEFAULT_AGENT, or that of the agent Pi was opened as. */
		get id(): MemberId {
			return id;
		},
		/** Why nothing that comes in here goes to a model: this is not the agent that it was meant for. */
		get refused(): string | undefined {
			return refused;
		},
		/** Its name in the plans that this session makes, where that is not the default agent's (SwarmPlan.session). */
		forPlan: (): { session?: MemberId } => (id === DEFAULT_AGENT || id === COORDINATOR ? {} : { session: id }),
		/** The names whose folders are this session's own. */
		names: (): MemberId[] => [...new Set([id, COORDINATOR])],
		/** Its folder in the project, where it is the default agent there. */
		folder: (): string | undefined => (id === DEFAULT_AGENT ? self?.home : undefined),
		sections: (coordinator?: { soul?: Soul; memory?: Memory }) => selfSections(self, coordinator),
		/** Keep a note: in its own memory.md or, where it has none, in the coordinator's. The default agent's is the project's. */
		remember: (note: string): string =>
			self?.memory
				? rememberIn(self.home, note, id === DEFAULT_AGENT ? undefined : project)
				: remember(COORDINATOR, note, project, env),
		/** What waits in its mailbox, for the turn that starts. The default agent has none: what is for it is typed here. */
		mail(onBoard: boolean): string | undefined {
			try {
				mail = id === DEFAULT_AGENT ? undefined : mailFor(id, env, { onBoard });
			} catch {
				// It looks again at its next turn.
				mail = undefined;
			}
			return mail?.text;
		},
		/** The turn is going: it has its mail. */
		began(): void {
			mail?.taken();
			mail = undefined;
		},
	};
}
