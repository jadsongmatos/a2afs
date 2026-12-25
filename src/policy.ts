// Product decisions, kept in one place so they are easy to change.
// Override any field in `~/.pi/agent/swarm.json` (personal) or `.pi/swarm.json` (project).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SwarmPolicy {
	/**
	 * Whether what the user asks for is a swarm's work without them saying so: while none runs, this
	 * session's agent plans one for any work on the project's files (always.ts). With false, only
	 * /swarm <goal> has one planned. Not in `pi -p`, where nobody can start it.
	 */
	always: boolean;
	/**
	 * Whether a run has a coordinator, your own session. With false, its members share the work out
	 * among themselves, and it ends by itself once that is done and checked. The plan's dialog can
	 * change it for one run.
	 */
	coordinator: boolean;
	/**
	 * Who merges verified branches. `user`: the coordinator proposes the merge and the
	 * user runs it. `coordinator`: the coordinator merges after the user approves.
	 */
	merge: "user" | "coordinator";
	/**
	 * How what the user says to one agent reaches it. `direct`: as a post of the user's own, typed as
	 * "@worker-1 …", or made from the board or a shell. `via-coordinator`: only the coordinator hears the
	 * user, and relays it.
	 */
	userPosts: "via-coordinator" | "direct";
	/** On a stall: show an alert plus a shortcut (`shortcut`), or open triage (`auto-open`). */
	stallTriage: "shortcut" | "auto-open";
	/** Most member turns in flight at once, coordinator included. Excess wakes queue. */
	maxActiveTurns: number;
	/** Stop dispatching new turns once the run's cost reaches this many USD. */
	budgetUsd?: number;
	/** Limits on members' posts, enforced by post_message, and which posts wake whom. */
	board: BoardRules;
	/** Wall-clock budget for a run. The time-warning section goes out `warnMinutes` before it ends. */
	timeLimitMinutes?: number;
	warnMinutes: number;
	/** After the final round, how long members get to land work before a timed run stops. */
	finalMinutes: number;
	/** When every member is parked and time is left, wake the coordinator, if there is one, with the keep-going section. */
	keepGoing: boolean;
	/**
	 * When the model's API fails a turn and Pi's own retries give up, resume the turn in the same
	 * session after each of these waits in turn, in seconds. Empty: never resume.
	 */
	resumeDelaysS: number[];
	/**
	 * End a turn whose model sends nothing for this many seconds in the middle of a reply, and resume
	 * it as after an API error. 0: never. Not for the wait before a reply starts, which is Pi's
	 * (httpIdleTimeoutMs), nor for a member that makes no progress, which is the monitor's.
	 */
	modelSilenceS: number;
	/**
	 * How many new agents the agents of one run may suggest to you. Each is made only if you say yes.
	 * 0: none, and they do not get the tool. You can add one yourself whatever this says.
	 */
	suggestAgents: number;
}

export type WakeOn = "mention" | "thread" | "channel";

export interface BoardRules {
	/** Longest post, in characters. */
	maxLen?: number;
	/** Shortest gap between two posts by the same member, in seconds. */
	minPostGapS?: number;
	/** Most posts per member in a run. */
	maxPosts?: number;
	/**
	 * Who a post wakes. `mention`: the members it @mentions. `thread`: also everyone in the thread
	 * of the post it replies to (`ref`). `channel`: every member.
	 */
	wake: WakeOn[];
}

export const DEFAULT_POLICY: Readonly<SwarmPolicy> = Object.freeze({
	always: true,
	coordinator: true,
	merge: "user",
	userPosts: "direct",
	stallTriage: "shortcut",
	maxActiveTurns: 2,
	board: Object.freeze({ wake: ["mention"] }) as BoardRules,
	warnMinutes: 10,
	finalMinutes: 3,
	keepGoing: false,
	resumeDelaysS: Object.freeze([30, 60, 120, 240]) as number[],
	// Some APIs send a tool call only once it is whole: at 45 tokens a second, a file of 30 KB in one
	// call is about 4 minutes of silence from a model that works.
	modelSilenceS: 240,
	suggestAgents: 3,
});

const WAKE_ON: readonly WakeOn[] = ["mention", "thread", "channel"];

function boardRules(base: BoardRules, raw: unknown, source: string, warn: (m: string) => void): BoardRules {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		warn(`${source}: board must be an object`);
		return base;
	}
	const out: BoardRules = { ...base };
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (k === "maxLen" || k === "maxPosts") {
			if (Number.isInteger(v) && (v as number) >= 1) out[k] = v as number;
			else warn(`${source}: board.${k} must be an integer ≥ 1`);
		} else if (k === "minPostGapS") {
			if (typeof v === "number" && v >= 0) out.minPostGapS = v;
			else warn(`${source}: board.minPostGapS must be a number ≥ 0`);
		} else if (k === "wake") {
			if (Array.isArray(v) && v.length && v.every((w) => WAKE_ON.includes(w))) out.wake = [...new Set(v as WakeOn[])];
			else warn(`${source}: board.wake must list some of ${WAKE_ON.join(", ")}`);
		} else warn(`${source}: unknown key board.${k}`);
	}
	return out;
}

const ENUMS: Partial<Record<keyof SwarmPolicy, readonly string[]>> = {
	merge: ["user", "coordinator"],
	userPosts: ["via-coordinator", "direct"],
	stallTriage: ["shortcut", "auto-open"],
};

/** Merge validated overrides into a policy. Unknown keys and bad values are reported, not applied. */
export function applyPolicy(base: SwarmPolicy, raw: unknown, source: string, warn: (m: string) => void): SwarmPolicy {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		warn(`${source}: expected a JSON object`);
		return base;
	}
	const out: SwarmPolicy = { ...base };
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const key = k as keyof SwarmPolicy;
		if (key in ENUMS) {
			if (typeof v === "string" && ENUMS[key]?.includes(v)) (out as unknown as Record<string, unknown>)[key] = v;
			else warn(`${source}: ${k} must be one of ${ENUMS[key]?.join(", ")}`);
		} else if (key === "maxActiveTurns") {
			if (Number.isInteger(v) && (v as number) >= 1) out.maxActiveTurns = v as number;
			else warn(`${source}: maxActiveTurns must be an integer ≥ 1`);
		} else if (key === "board") {
			out.board = boardRules(out.board, v, source, warn);
		} else if (key === "timeLimitMinutes" || key === "warnMinutes" || key === "finalMinutes") {
			if (typeof v === "number" && v > 0) out[key] = v;
			else warn(`${source}: ${k} must be a positive number`);
		} else if (key === "always" || key === "keepGoing" || key === "coordinator") {
			if (typeof v === "boolean") out[key] = v;
			else warn(`${source}: ${k} must be true or false`);
		} else if (key === "budgetUsd") {
			if (typeof v === "number" && v > 0) out.budgetUsd = v;
			else warn(`${source}: budgetUsd must be a positive number`);
		} else if (key === "resumeDelaysS") {
			if (Array.isArray(v) && v.every((s) => typeof s === "number" && Number.isFinite(s) && s >= 0))
				out.resumeDelaysS = [...(v as number[])];
			else warn(`${source}: resumeDelaysS must be a list of numbers ≥ 0 (seconds)`);
		} else if (key === "modelSilenceS") {
			if (typeof v === "number" && Number.isFinite(v) && v >= 0) out.modelSilenceS = v;
			else warn(`${source}: modelSilenceS must be a number ≥ 0 (seconds; 0 turns it off)`);
		} else if (key === "suggestAgents") {
			if (Number.isInteger(v) && (v as number) >= 0) out.suggestAgents = v as number;
			else warn(`${source}: suggestAgents must be an integer ≥ 0 (0 turns suggestions off)`);
		} else if (k !== "$schema") {
			warn(`${source}: unknown key ${k}`);
		}
	}
	return out;
}

export function loadPolicy(cwd: string, warn: (m: string) => void = () => {}, home = homedir()): SwarmPolicy {
	let policy: SwarmPolicy = { ...DEFAULT_POLICY, board: { ...DEFAULT_POLICY.board } };
	for (const file of [join(home, ".pi", "agent", "swarm.json"), join(cwd, ".pi", "swarm.json")]) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		try {
			policy = applyPolicy(policy, JSON.parse(text), file, warn);
		} catch (e) {
			warn(`${file}: ${(e as Error).message}`);
		}
	}
	return policy;
}
