import { describe, expect, it } from "vitest";
import {
	checkMonitor,
	DEFAULT_RULES,
	type MemberActivity,
	ModelWait,
	type MonitorInput,
} from "../src/controller/monitor.ts";
import type { BoardEntry } from "../src/types.ts";

const MIN = 60_000;
const NOW = 100 * MIN;

const post = (seq: number, from: string, to: string[], ts: number, text = "x"): BoardEntry => ({
	seq,
	ts,
	from,
	to,
	kind: "message",
	text,
});
const member = (id: string, over: Partial<MemberActivity> = {}): MemberActivity => ({
	id,
	state: "waiting",
	lastProgressAt: NOW,
	failedCalls: [],
	unread: [],
	...over,
});
const input = (members: MemberActivity[], posts: BoardEntry[] = [], done = false): MonitorInput => ({
	now: NOW,
	members,
	posts,
	done,
});

describe("checkMonitor", () => {
	it("is quiet while work progresses, including a slow successful tool", () => {
		const posts = [post(1, "verifier", ["worker-1"], NOW - 2 * MIN)];
		const f = checkMonitor(
			input([member("worker-1", { state: "tool", lastProgressAt: NOW - 4 * MIN }), member("verifier")], posts),
		);
		expect(f).toEqual({ rewake: [] });
	});

	it("flags a silent member that others are waiting on", () => {
		const posts = [post(1, "verifier", ["worker-1"], NOW - 7 * MIN, "please fix")];
		const f = checkMonitor(
			input([member("worker-1", { state: "working", lastProgressAt: NOW - 6 * MIN }), member("verifier")], posts),
		);
		expect(f.stall?.member).toBe("worker-1");
		expect(f.stall?.rules).toEqual(["no post > 5m"]);
		expect(Object.keys(f.stall?.waitingOn ?? {})).toEqual(["verifier"]);
		expect(f.stall?.summary).toMatch(/@verifier is waiting on @worker-1/);
		expect(f.stall?.actions.map((a) => a.key)).toEqual(["d", "n", "c", "k", "o"]);
	});

	it("flags repeated identical failing tool calls", () => {
		const f = checkMonitor(input([member("worker-2", { state: "working", failedCalls: ["bash", "bash", "bash"] })]));
		expect(f.stall?.rules).toEqual([`same failing tool call ≥ ${DEFAULT_RULES.repeatedFailures}×`]);
		expect(checkMonitor(input([member("worker-2", { failedCalls: ["bash", "edit", "bash"] })])).stall).toBeUndefined();
	});

	it("retries the wake of a parked member with an old unread mention, then alerts", () => {
		const posts = [post(1, "coordinator", ["worker-1"], NOW - 90_000)];
		const first = checkMonitor(input([member("worker-1", { unread: [1] })], posts));
		expect(first.rewake).toEqual(["worker-1"]);
		expect(first.stall).toBeUndefined();
		const later = [post(1, "coordinator", ["worker-1"], NOW - 3 * MIN)];
		const second = checkMonitor(input([member("worker-1", { unread: [1] })], later));
		expect(second.stall?.rules).toEqual(["mention unread > 2m"]);
	});

	it("alerts when every member is parked with nothing unread and the swarm isn't done", () => {
		const posts = [post(1, "worker-1", [], NOW - 6 * MIN)];
		const f = checkMonitor(input([member("worker-1"), member("verifier")], posts));
		expect(f.stall?.rules).toEqual(["no runnable member"]);
		expect(f.key).toBe("idle:1");
		expect(checkMonitor(input([member("worker-1"), member("verifier")], posts, true)).stall).toBeUndefined();
	});

	it("does not say so while the coordinator is in a turn, which may wake them", () => {
		// It may wait there for its model for many minutes, with nothing to post.
		const idle = input([member("worker-1"), member("verifier")], [post(1, "worker-1", [], NOW - 16 * MIN)]);
		expect(checkMonitor(idle).stall?.rules).toEqual(["no runnable member"]);
		expect(checkMonitor({ ...idle, leadBusy: true })).toEqual({ rewake: [] });
	});

	it("keeps the idle key when the only new post is the monitor's own alert", () => {
		const posts = [post(1, "worker-1", [], NOW - 6 * MIN)];
		const before = checkMonitor(input([member("worker-1"), member("verifier")], posts));
		const alert: BoardEntry = { ...post(2, "monitor", [], NOW - MIN, "Stall: ..."), kind: "alert" };
		const after = checkMonitor(input([member("worker-1"), member("verifier")], [...posts, alert]));
		expect(after.key).toBe(before.key);
	});

	it("leaves alone a turn that waits to resume after a model API error, and the run with it", () => {
		// worker-1's failed turn resumes in a few minutes, and a mention waits for it meanwhile.
		const posts = [post(1, "coordinator", ["worker-1"], NOW - 3 * MIN)];
		const parked = [member("worker-1", { unread: [1] }), member("verifier")];
		expect(checkMonitor(input(parked, posts)).stall?.rules).toEqual(["mention unread > 2m"]);
		expect(checkMonitor({ ...input(parked, posts), resuming: ["worker-1"] })).toEqual({ rewake: [] });
		// Everyone parked with nothing unread is not idle while a turn (the coordinator's too) will resume.
		const quiet = [post(1, "worker-1", [], NOW - 6 * MIN)];
		const idle = input([member("worker-1"), member("verifier")], quiet);
		expect(checkMonitor(idle).stall?.rules).toEqual(["no runnable member"]);
		expect(checkMonitor({ ...idle, resuming: ["coordinator"] })).toEqual({ rewake: [] });
	});

	it("leaves alone a member whose turn waits in the queue of turns, and the run with it", () => {
		// Two others are at work, as many as maxActiveTurns: worker-1's turn starts when one of them ends.
		const posts = [post(1, "coordinator", ["worker-1"], NOW - 30 * MIN)];
		const queued = [member("worker-1", { unread: [1], queued: true }), member("verifier")];
		expect(checkMonitor(input(queued, posts))).toEqual({ rewake: [] });
		const quiet = [post(1, "worker-1", [], NOW - 6 * MIN)];
		expect(
			checkMonitor(input([member("worker-1", { queued: true }), member("verifier")], quiet)).stall,
		).toBeUndefined();
	});

	it("puts a slow answer of the model down to its API, and the rest of the silence to the member", () => {
		const posts = [post(1, "verifier", ["worker-1"], NOW - 20 * MIN, "please fix")];
		const at = (modelWaitMs: number, unread: number[] = []) =>
			checkMonitor(
				input(
					[
						member("worker-1", { state: "working", lastProgressAt: NOW - 15 * MIN, modelWaitMs, unread }),
						member("verifier"),
					],
					posts,
				),
			).stall;
		expect(at(11 * MIN)).toBeUndefined();
		expect(at(9 * MIN)?.rules).toEqual(["no post > 5m"]);
		expect(at(9 * MIN)?.summary).toBe(
			"@verifier is waiting on @worker-1, which hasn't posted for 15m (9m of it waiting for its model to answer).",
		);
		expect(at(9 * MIN, [1])?.summary).toMatch(/ \(9m of it waiting for its model to answer\) and hasn't read #1\.$/);
		expect(at(0)?.summary).toMatch(/hasn't posted for 15m\.$/);
	});

	it("gives the same key for the same blocker so it alerts once", () => {
		const m = member("worker-2", { state: "working", failedCalls: ["bash", "bash", "bash"] });
		expect(checkMonitor(input([m])).key).toBe(checkMonitor(input([m])).key);
	});
});

describe("ModelWait", () => {
	it("adds up the waits for each answer to begin, from the last progress on", () => {
		const w = new ModelWait(10 * MIN);
		expect(w.total(5 * MIN)).toBe(0);
		w.asked(0);
		expect(w.total(2 * MIN)).toBe(2 * MIN);
		// Pi asks again after a failed request: the wait goes on.
		w.asked(3 * MIN);
		w.answered(4 * MIN);
		// The answer's other pieces, and the tools it called, are not a wait.
		w.answered(6 * MIN);
		expect(w.total(9 * MIN)).toBe(4 * MIN);
		w.asked(9 * MIN);
		expect(w.total(10 * MIN)).toBe(5 * MIN);
		// A post, or a new turn, counts from there.
		w.reset(10 * MIN);
		expect(w.total(12 * MIN)).toBe(2 * MIN);
		w.answered(12 * MIN);
		w.reset(12 * MIN);
		expect(w.total(20 * MIN)).toBe(0);
	});

	it("stops counting one wait at its limit: an API that never answers is a stall", () => {
		const w = new ModelWait(10 * MIN);
		w.asked(0);
		expect(w.total(40 * MIN)).toBe(10 * MIN);
		w.answered(40 * MIN);
		w.asked(40 * MIN);
		expect(w.total(45 * MIN)).toBe(15 * MIN);
	});
});
