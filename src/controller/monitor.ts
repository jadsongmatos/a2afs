// The rule-based monitor: no model calls. It looks at member activity and the board, retries
// missed wakes, and raises at most one alert per blocker. Recovery stays with the user.
import type { BoardEntry, MemberId, MemberState, StallAction, StallReport } from "../types.ts";

export interface MonitorRules {
	/** A working member that has not posted for this long, while others wait on it. */
	silentMs: number;
	/** This many identical failing tool calls in a row. */
	repeatedFailures: number;
	/** A mention unread for this long by a parked member gets its wake retried. */
	unreadMs: number;
	/**
	 * The longest wait for one answer of the model to begin that is put down to its API's queue, and
	 * not to the member. Pi gives up sooner (httpIdleTimeoutMs, 5 minutes by default) and asks again,
	 * except when the API keeps the connection busy with empty lines.
	 */
	modelWaitMs: number;
}

export const DEFAULT_RULES: MonitorRules = {
	silentMs: 5 * 60_000,
	repeatedFailures: 3,
	unreadMs: 60_000,
	modelWaitMs: 10 * 60_000,
};

/**
 * How long a member has waited for its model's answers to begin, since it last showed progress. The
 * API's queue can take minutes for each answer, and a member in it does not stall.
 */
export class ModelWait {
	private ended = 0;
	private askedAt: number | undefined;
	private readonly max: number;

	/** `max` is the longest wait counted for one answer: MonitorRules.modelWaitMs. */
	constructor(max = DEFAULT_RULES.modelWaitMs) {
		this.max = max;
	}

	/** A request goes to the model, or Pi waits to send a failed one again. */
	asked(now: number): void {
		this.askedAt ??= now;
	}

	/** Its answer began, or it failed, or the turn is over. */
	answered(now: number): void {
		this.ended = this.total(now);
		this.askedAt = undefined;
	}

	/** The member showed progress: count from here. */
	reset(now: number): void {
		this.ended = 0;
		if (this.askedAt !== undefined) this.askedAt = now;
	}

	/** The wait so far. */
	total(now: number): number {
		return this.ended + (this.askedAt === undefined ? 0 : Math.min(now - this.askedAt, this.max));
	}
}

export interface MemberActivity {
	id: MemberId;
	state: MemberState;
	/** Last board post, or turn start if it has not posted since. */
	lastProgressAt: number;
	/** Signatures of recent failed tool calls, newest last; cleared by a successful call. */
	failedCalls: string[];
	unread: number[];
	/** Its turn waits in swarmfs's queue for one of the turns at once (maxActiveTurns): the unread posts go with it. */
	queued?: boolean;
	/** How much of the time since lastProgressAt went by before its model began to answer (ModelWait). */
	modelWaitMs?: number;
}

export interface MonitorInput {
	now: number;
	members: MemberActivity[];
	posts: BoardEntry[];
	/** True once the coordinator reported completion. */
	done: boolean;
	/**
	 * Members (the coordinator included) whose turn the model's API cut short, waiting for the
	 * controller to resume it: their wait is not a stall, and their posts go with the resume.
	 */
	resuming?: MemberId[];
	/** The run has no coordinator to finish it: once everyone is parked, it ends or goes on by itself. */
	endsItself?: boolean;
	/** The coordinator is in a turn, and may be about to wake someone. */
	leadBusy?: boolean;
}

export interface MonitorFinding {
	/** Members whose wake should be retried (parked with old unread mentions). */
	rewake: MemberId[];
	stall?: Omit<StallReport, "alertSeq">;
	/** Stable key so the same blocker alerts only once. */
	key?: string;
}

const fmtMin = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))}m`;

/** Who is waiting on `member`: parked members whose last post mentions it. */
export function waitersFor(member: MemberId, input: MonitorInput): Record<MemberId, string> {
	const out: Record<MemberId, string> = {};
	for (const m of input.members) {
		if (m.id === member || m.state !== "waiting") continue;
		const last = [...input.posts].reverse().find((p) => p.from === m.id);
		if (last?.to.includes(member)) out[m.id] = `@${member} · "${last.text.split("\n")[0]!.slice(0, 40)}"`;
	}
	return out;
}

export function actionsFor(member: MemberId, unread: number[]): StallAction[] {
	const range = unread.length ? `#${unread[0]}${unread.length > 1 ? `–#${unread.at(-1)}` : ""}` : "";
	return [
		{
			key: "d",
			label: unread.length ? `Deliver ${range} now` : "Deliver unread posts",
			description: unread.length
				? `steer the ${unread.length} unread post${unread.length > 1 ? "s" : ""} into @${member}'s session`
				: "nothing unread right now",
		},
		{ key: "n", label: "Nudge", description: `post a reminder that mentions @${member}` },
		{ key: "c", label: "Compact its context", description: "summarise its history, keeping the brief" },
		{
			key: "k",
			label: "Kill & re-brief",
			description: "abort, start a fresh session from its brief + board; worktree kept",
		},
		{ key: "o", label: `Open @${member}`, description: "show its recent turns" },
	];
}

export function checkMonitor(input: MonitorInput, rules: MonitorRules = DEFAULT_RULES): MonitorFinding {
	const { now } = input;
	const ts = new Map(input.posts.map((p) => [p.seq, p.ts]));
	const resuming = new Set(input.resuming ?? []);
	const rewake = input.members
		.filter(
			(m) =>
				m.state === "waiting" &&
				!m.queued &&
				!resuming.has(m.id) &&
				m.unread.some((s) => now - (ts.get(s) ?? now) > rules.unreadMs),
		)
		.map((m) => m.id);
	if (input.done) return { rewake };

	for (const m of input.members) {
		if (m.state === "stopped" || m.state === "killed" || m.state === "rules" || resuming.has(m.id)) continue;
		const hit: string[] = [];
		const silent = now - m.lastProgressAt;
		const waited = m.modelWaitMs ?? 0;
		const waiting = waitersFor(m.id, input);
		const repeated =
			m.failedCalls.length >= rules.repeatedFailures &&
			m.failedCalls.slice(-rules.repeatedFailures).every((c) => c === m.failedCalls.at(-1));
		const busy = m.state === "working" || m.state === "tool";
		if (busy && silent - waited > rules.silentMs && Object.keys(waiting).length) {
			hit.push(`no post > ${fmtMin(rules.silentMs)}`);
		}
		if (repeated) hit.push(`same failing tool call ≥ ${rules.repeatedFailures}×`);
		const staleUnread = m.unread.filter((s) => now - (ts.get(s) ?? now) > rules.unreadMs * 2);
		if (m.state === "waiting" && !m.queued && staleUnread.length)
			hit.push(`mention unread > ${fmtMin(rules.unreadMs * 2)}`);
		if (!hit.length) continue;
		const names = Object.keys(waiting).map((w) => `@${w}`);
		const who = names.length
			? `${names.join(", ")} ${names.length > 1 ? "are" : "is"} waiting on @${m.id}, which `
			: `@${m.id} `;
		const summary =
			`${who}hasn't posted for ${fmtMin(silent)}` +
			(waited >= 60_000 ? ` (${fmtMin(waited)} of it waiting for its model to answer)` : "") +
			(repeated ? ` and repeated the same failing call (${m.failedCalls.at(-1)!.slice(0, 60)})` : "") +
			(m.unread.length ? ` and hasn't read #${m.unread.join(", #")}` : "") +
			".";
		return {
			rewake,
			key: `${m.id}:${hit.join("|")}`,
			stall: {
				member: m.id,
				detectedAt: now,
				silentForMs: silent,
				summary,
				rules: hit,
				waitingOn: waiting,
				unread: m.unread,
				actions: actionsFor(m.id, m.unread),
			},
		};
	}

	// Nobody can run: every member is parked with nothing unread, yet the coordinator hasn't reported done.
	// A turn waiting to resume will run.
	const live = input.members.filter((m) => m.state !== "stopped" && m.state !== "killed" && m.state !== "rules");
	const parked = (m: MemberActivity) => m.state === "waiting" && !m.queued && !m.unread.length;
	if (!input.endsItself && !input.leadBusy && !resuming.size && live.length && live.every(parked)) {
		// Measure from the last member post: the monitor's own alerts and system notices are not progress,
		// so they neither reset the idle clock nor change the blocker's key.
		const meaningful = [...input.posts]
			.reverse()
			.find((p) => p.from !== "monitor" && p.from !== "system" && p.kind !== "alert");
		const lastPost = meaningful?.ts ?? input.posts[0]?.ts ?? now;
		if (now - lastPost > rules.silentMs) {
			return {
				rewake,
				key: `idle:${meaningful?.seq ?? 0}`,
				stall: {
					member: "coordinator",
					detectedAt: now,
					silentForMs: now - lastPost,
					summary: `Every member is parked with nothing unread for ${fmtMin(now - lastPost)}, and the swarm hasn't reported completion.`,
					rules: ["no runnable member"],
					waitingOn: {},
					unread: [],
					actions: actionsFor("coordinator", []),
				},
			};
		}
	}
	return { rewake };
}
