// In which projects an agent works at the same time. Each run that it is in has a process of its own for it, with
// a conversation of its own, and none of them sees what the others do. So that the agent knows at least that they
// are there, its process looks at the start of each turn for its name among the runs that are up on this computer
// (registry.ts), and asks each what it is for, by its file `goal` (board/files.ts). The agent has them in its
// prompt, in a section of their own. That changes only when one of those runs starts or ends, and Pi tells the
// model then. A turn can be long, and its prompt stays as it was when it began: what the agent reads on the board
// in the middle of one comes with what has changed since. How the agent stands in each is for its whois to say,
// when it looks up its own name.
//
// A folder's default agent is that folder's alone, with the SOUL.md and notes that it has in there
// (default-agent.ts). It is in no other project, whatever default agents are up elsewhere.
import { isTaskState, isTerminal } from "./a2a.ts";
import { type AgentUp, placeName, placesUp } from "./board/outside.ts";
import { attrValue, parseNdb } from "./ndb.ts";
import { Client } from "./ninep/client.ts";
import { NONE } from "./ninep/server.ts";
import { agentDir, Registry } from "./registry.ts";
import { inLine, tasksOf } from "./runs/watch.ts";
import { DEFAULT_AGENT, type MemberId } from "./types.ts";

/** How long another run may take to answer, in milliseconds: a turn waits for it. */
const LIMIT_MS = 2_000;
/** The most of a goal that is told. */
const GOAL_MAX = 300;

/** Where an agent's process is itself: in a run, and in a folder when it is the user's session. */
interface Here {
	run?: string;
	folder?: string;
}

/** Another run that an agent is in. */
interface Other {
	/** The agent, by the name it has there. */
	id: MemberId;
	addr: string;
	/** The folder of its project, for the agent to read, and whether that is the one where it is here. */
	where: string;
	same: boolean;
}

/** What `job` reads in the run at `addr`, or undefined when that does not answer in time. */
async function asked<T>(addr: string, job: (c: Client) => Promise<T>): Promise<T | undefined> {
	const signal = AbortSignal.timeout(LIMIT_MS);
	let c: Client | undefined;
	const late = () => c?.close();
	signal.addEventListener("abort", late, { once: true });
	try {
		c = await Client.dial(addr, { uname: NONE, signal });
		return await job(c);
	} catch {
		return undefined;
	} finally {
		signal.removeEventListener("abort", late);
		c?.close();
	}
}

const goalIn = async (c: Client): Promise<string> => {
	const goal = inLine(await c.readText("goal"));
	return goal.length > GOAL_MAX ? `${goal.slice(0, GOAL_MAX).trimEnd()}…` : goal;
};

/** Which runs these are, to see whether one has come or gone. Their order is none: a run that gets a member more goes last. */
const named = (others: readonly Other[]): string =>
	others
		.map((o) => `${o.id} ${o.addr}`)
		.sort()
		.join("\n");

/** The other runs as the start of a sentence has them, and a line for each. */
const atWork = (others: readonly Other[], when: string, lines: readonly string[]): string => {
	const what = others.some((o) => o.same) ? "run" : "project";
	const which = others.length === 1 ? `another ${what}` : `other ${what}s`;
	return `You are at work in ${which} ${when}:\n\n${lines.map((l) => `- ${l}`).join("\n")}`;
};

/** What an agent is told when it is in no other run. */
const NOWHERE = "You are at work in no other project now.";

/** What an agent's process knows of the other runs that the agent is in. */
export class OtherProjects {
	/** What each run is for, by its address: asked once, since it stays the same. */
	private readonly goals = new Map<string, string>();
	/** Those that the agent was last told of. */
	private told = "";

	constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

	/** The runs on this computer, the one here left out, that an agent with one of these names is in. */
	private others(ids: readonly MemberId[], here: Here): Other[] {
		let up: Map<string, AgentUp[]>;
		try {
			up = placesUp(Registry.forAgentDir(agentDir(this.env)));
		} catch {
			return [];
		}
		return ids
			.filter((id) => id !== DEFAULT_AGENT)
			.flatMap((id) => {
				const all = (up.get(id) ?? []).filter((a) => !a.sys);
				const own = here.folder ?? all.find((a) => a.run === here.run)?.folder;
				return all
					.filter((a) => a.run !== here.run)
					.map((a) => ({
						id,
						addr: a.addr,
						where: placeName(a, all),
						same: a.folder !== undefined && a.folder === own,
					}));
			});
	}

	private async goalOf(addr: string): Promise<string | undefined> {
		const goal = this.goals.get(addr) ?? (await asked(addr, goalIn));
		if (goal !== undefined) this.goals.set(addr, goal);
		return goal;
	}

	/**
	 * The section of its prompt that says in which other projects the agent works now, or undefined when it works
	 * in none. `ids` are its names: the agent of a user's session is the coordinator too, while it coordinates.
	 */
	async section(ids: readonly MemberId[], here: Here): Promise<string | undefined> {
		const others = this.others(ids, here);
		this.told = named(others);
		if (!others.length) return undefined;
		const lines = await Promise.all(
			others.map(async ({ id, addr, where }) => {
				const goal = await this.goalOf(addr);
				return `${where}${ids.length > 1 ? `, as @${id}` : ""}${goal ? `: ${goal}` : ""}`;
			}),
		);
		const theirs =
			others.length === 1
				? "Another process of yours does that work, in a conversation of its own: you do not see here what it does, nor does it see what is said here."
				: "Other processes of yours do that work, each in a conversation of its own: you do not see here what they do, nor do they see what is said here.";
		const look = here.run
			? "Before you say how you get on there, look: whois with your own name says how you stand there now."
			: "You cannot see from here how you get on there. The user can, with /swarm runs.";
		return `${atWork(others, "at the same time as here", lines)}\n\n${theirs} Do only the work here that is asked for here. ${look}`;
	}

	/** What has changed since the agent was last told of its other projects, for what it reads in the middle of a turn, or undefined when nothing has. */
	async news(ids: readonly MemberId[], here: Here): Promise<string | undefined> {
		if (named(this.others(ids, here)) === this.told) return undefined;
		return `Your other projects have changed since this turn began. ${(await this.section(ids, here)) ?? NOWHERE}`;
	}

	/** How the agent `id` stands in its other runs now, for its whois of its own name. */
	async standing(id: MemberId, here: Here): Promise<string> {
		const others = this.others([id], here);
		if (!others.length) return NOWHERE;
		const lines = others.map(async ({ addr, where }) => {
			const said = await asked(addr, async (c) => {
				const [goal, status, ndb] = await Promise.all([
					goalIn(c),
					c.readText(`agents/${id}/status`),
					c.readText("tasks/ndb"),
				]);
				const now = (attr: string) => inLine(attrValue(parseNdb(status)[0] ?? [], attr) ?? "");
				const state = now("state") === "tool" ? "working" : now("state");
				const open = tasksOf(ndb).filter(
					(t) => t.agents.includes(id) && !(isTaskState(t.state) && isTerminal(t.state)),
				);
				const tasks = open.map((t) => `#${t.n} ${t.subject}`).join("; ");
				return `now ${state}${now("activity") ? ` (${now("activity")})` : ""}, with ${tasks ? `these tasks open: ${tasks}` : "no task open"}. The goal there: ${goal}`;
			});
			return `${where}: ${said ?? "that run does not answer now."}`;
		});
		const how = others.length === 1 ? "another process" : "other processes";
		return atWork(others, `too, in ${how} of yours`, await Promise.all(lines));
	}
}
