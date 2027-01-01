// The run's tasks as files (board/tasks.ts), over a board and a file server, with no Pi: a task per
// brief, its state, the reads that wait for it to change, its files and its JSON. How members stand
// and what they delivered are made up here; test/deliveries.test.ts has the real git and folders.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import type { Delivered, Delivery } from "../src/board/artifacts.ts";
import { type BoardHandler, swarmFiles } from "../src/board/files.ts";
import { type BoardDraft, LocalBoard } from "../src/board/store.ts";
import type { Share, Standing } from "../src/board/tasks.ts";
import { type Work, withTask, workOf } from "../src/board/work.ts";
import { postTemplate, Signer } from "../src/identity.ts";
import { attrValue, attrValues, parseNdb } from "../src/ndb.ts";
import { Client } from "../src/ninep/client.ts";
import { DMDIR, NOFID, ORDWR, OREAD, OWRITE } from "../src/ninep/fcall.ts";
import { Server } from "../src/ninep/server.ts";
import type { MemberView, PostKind } from "../src/types.ts";

const ROSTER = ["coordinator", "worker-1", "worker-2", "verifier"];
const START = Date.parse("2026-12-22T10:00:00Z");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WORKER: MemberView = {
	id: "worker-1",
	role: "worker",
	state: "waiting",
	activity: "parked",
	workspace: { kind: "none" },
	brief: "",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
	contextTokens: 0,
	readCursor: 0,
	wakes: 0,
	toolErrors: 0,
};

/** A made-up commit of `by`'s, with these files. */
const commit = (by: string, id: string, name: string, files: Record<string, string>, at = START): Delivered => {
	const bytes = (s: string) => ({
		read: async (offset: number, count: number) => Buffer.from(s).subarray(offset, offset + count),
		close: () => {},
	});
	return {
		id,
		name,
		by,
		at,
		body: () => bytes(`From ${id}\nSubject: ${name}\n`),
		files: Object.entries(files).map(([path, text]) => ({
			path,
			size: Buffer.byteLength(text),
			exec: path.endsWith(".sh"),
			open: () => bytes(text),
		})),
		left: [],
	};
};

/** A board served with its tasks, as the controller serves them. The clock moves one second per post. */
async function servedTasks(opts: { keys?: boolean; lead?: string } = {}) {
	let now = START;
	const signers = new Map([...ROSTER, "user", "system"].map((id) => [id, Signer.generate()]));
	const board = new LocalBoard(mkdtempSync(join(tmpdir(), "swarm-tasks-")), ROSTER, () => now);
	// The agents outside the run that this host knows, and the posts that did not reach them.
	const others = new Map([["tester", Signer.generate()]]);
	const missed = new Map<number, string>();
	const over = new Set<number>();
	const keyOf = (id: string) => others.get(id)?.pubkey;
	const nameOf = (key: string) => [...others].find(([, s]) => s.pubkey === key)?.[0];
	board.outside = { names: () => [...others.keys()], keyOf, nameOf, away: () => false };
	if (opts.keys !== false)
		board.keys = { pubkeyOf: (id) => signers.get(id)?.pubkey ?? keyOf(id), signer: (id) => signers.get(id) };
	const stand = new Map<string, Standing>(ROSTER.map((id) => [id, { told: 0, busy: false, activity: "parked" }]));
	const gave: Delivery = { artifacts: [], left: [] };
	const asked: Share[][] = [];
	const handle: BoardHandler = (member, req) => {
		if (req.op === "post") return { entry: board.postSync(member, req.draft) };
		if (req.op !== "read") throw new Error("no park here");
		const page = board.readSync(req.since ?? board.cursors.get(member) ?? 0, member, req.limit);
		stand.set(member, { ...stand.get(member)!, told: board.cursors.get(member)! });
		return { page };
	};
	const dir = mkdtempSync(join(tmpdir(), "swarm-tasks-files-"));
	const addr = `unix!${join(dir, "swarm")}`;
	const files = swarmFiles({
		board,
		handle,
		goal: "Build a CSV parser",
		views: () => [WORKER],
		card: () => undefined,
		...(opts.keys === false ? {} : { keys: () => [...signers].map(([id, s]) => [id, s.pubkey]) }),
		tasks: {
			run: "csv-1a2b",
			lead: opts.lead ?? "coordinator",
			now: () => now,
			standing: (id) => stand.get(id),
			outside: { keyOf, missedBy: (seq) => missed.get(seq), isOver: (seq) => over.has(seq) },
			delivered: async (shares) => {
				asked.push(shares);
				const mine = gave.artifacts.filter((a) =>
					shares.some((s) => s.id === a.by && (a.at ?? 0) > s.from && (a.at ?? 0) <= s.until),
				);
				return { artifacts: mine, left: gave.left };
			},
		},
	});
	const server = new Server({ owner: "swarm", attach: (u, a) => files.attach(u, a) });
	await server.announce(addr);
	const c = await Client.dial(addr, { uname: "user" });
	return {
		board,
		files,
		addr,
		c,
		gave,
		asked,
		post(from: string, draft: BoardDraft) {
			now += 1000;
			return board.postSync(from, draft);
		},
		brief: (to: string[], text: string, ref?: number) => {
			now += 1000;
			return board.postSync("coordinator", { to, kind: "brief", text, ...(ref ? { ref } : {}) }).seq;
		},
		/** A post of the agent outside the run, as it is recorded when another board hands it over. */
		fromTester(
			kind: PostKind,
			text: string,
			ref?: number,
			more: Work & { to?: string[]; on?: string[]; by?: string } = {},
		) {
			now += 1000;
			const { to = [], on = ["coordinator"], by = "tester", ...work } = more;
			const post = { kind, text, to, ...(ref ? { ref } : {}), created_at: now / 1000, ...work };
			const idOf = (seq: number) => board.entries.find((e) => e.seq === seq)?.nostr?.id;
			const key = (id: string) => signers.get(id)?.pubkey ?? id;
			return board.take(by, others.get(by)!.sign(postTemplate(post, key, idOf)), on);
		},
		others,
		keyOf: (id: string) => signers.get(id)?.pubkey ?? keyOf(id)!,
		/** Time goes by. */
		later(ms: number) {
			now += ms;
			return now;
		},
		/** What a task's status says under some names, in that order. */
		say: async (n: number, ...attrs: string[]) => {
			const e = parseNdb(await c.readText(`tasks/${n}/status`))[0]!;
			return attrs.map((a) => attrValues(e, a).join(" "));
		},
		/** The brief `seq` did not reach it, and the run says so on the board. */
		miss(seq: number, why: string) {
			missed.set(seq, why);
			board.postSync("system", { kind: "system", ref: seq, text: `#${seq} did not reach @tester: ${why}` });
		},
		/** The run in which it has the brief `seq` is over, or it is up there again. */
		end(seq: number, is = true) {
			over[is ? "add" : "delete"](seq);
			files.changed();
		},
		/** A member stands differently now, and the controller says so. */
		be(id: string, s: Partial<Standing>) {
			now += 1000;
			stand.set(id, { ...stand.get(id)!, ...s });
			files.changed();
		},
		read: (path: string) => c.readText(path),
		state: async (n: number) => attrValue(parseNdb(await c.readText(`tasks/${n}/status`))[0]!, "state"),
		why: async (n: number) => attrValue(parseNdb(await c.readText(`tasks/${n}/status`))[0]!, "why"),
		async close() {
			c.close();
			await files.end();
			await server.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

describe("tasks", () => {
	it("makes a task of each brief, for the members its To names and not those its text mentions", async () => {
		const s = await servedTasks();
		try {
			s.post("user", { text: "hello all" });
			s.brief(["worker-1"], "Write the parser, src/csv.py.\nTell @verifier when it is ready.");
			s.brief(["worker-2", "verifier"], "Agree on the test files");
			s.brief([], "@user wants notes from @worker-2, who is asked here only by name");
			s.brief(["user", "worker-1"], "Choose a license");
			// The user is no member, and takes no task.
			const forNoMember = [s.brief([], "For no one, and @user knows"), s.brief(["user"], "Tell us your budget")];
			const entries = parseNdb(await s.read("tasks/ndb"));
			expect(entries.map((e) => [attrValue(e, "task"), attrValues(e, "agent")])).toEqual([
				["2", ["worker-1"]],
				["3", ["worker-2", "verifier"]],
				["4", ["worker-2"]],
				["5", ["worker-1"]],
			]);
			for (const seq of forNoMember) {
				expect(s.board.entries.find((e) => e.seq === seq)!.to).toEqual(["user"]);
				await expect(s.read(`tasks/${seq}/status`)).rejects.toThrow("file does not exist");
			}
			expect(await s.read("tasks/2/status")).toBe(
				"task=2 agent=worker-1 from=coordinator state=submitted since=2026-12-22T10:00:02.000Z" +
					' subject="Write the parser, src/csv.py."\n',
			);
			expect(await s.read("tasks/2/in")).toBe("Write the parser, src/csv.py.\nTell @verifier when it is ready.\n");
			expect(await s.read("tasks/2/out")).toBe("");
			expect(await s.read("tasks/2/id")).toBe("csv-1a2b/2\n");
			expect(await s.read("tasks/2/context")).toBe("csv-1a2b\n");
			expect((await s.c.readdir("tasks")).map((d) => d.name)).toEqual(["ndb", "events", "2", "3", "4", "5"]);
			expect((await s.c.readdir("tasks/2")).map((d) => d.name)).toEqual([
				"status",
				"wait",
				"events",
				"in",
				"out",
				"id",
				"context",
				"json",
				"history",
				"artifacts",
			]);
			// Nothing here takes a write.
			for (const f of ["ndb", "events", "2/status", "2/wait", "2/json"])
				await expect(s.c.withOpen(`tasks/${f}`, OWRITE, async () => {})).rejects.toThrow("permission denied");
		} finally {
			await s.close();
		}
	});

	it("takes the first of To for a board with no keys, whose briefs do not say whom their author named", async () => {
		const s = await servedTasks({ keys: false });
		try {
			s.brief(["worker-1"], "Write the parser, then tell @verifier");
			expect(await s.read("tasks/1/status")).toMatch(/^task=1 agent=worker-1 from=/);
		} finally {
			await s.close();
		}
	});

	it("has the work asked of an agent outside the run, which stands as that agent's posts say", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["tester"], "Test the parser on your computer, as @worker-1 left it");
			expect(await s.read(`tasks/${n}/status`)).toMatch(/^task=1 agent=tester from=coordinator state=submitted /);
			s.fromTester("message", "Which Python?", n);
			expect(await s.state(n)).toBe("working");
			s.post("coordinator", { to: ["tester"], text: "3.13", ref: 2 });
			s.fromTester("result", "It passes on 3.13", n);
			expect(await s.state(n)).toBe("completed");
			expect(await s.read(`tasks/${n}/out`)).toBe("It passes on 3.13\n");
			expect((await s.c.readdir(`tasks/${n}/history`)).map((d) => d.name)).toEqual(["1", "2", "3", "4"]);
			// What it made is on its own side, and no member's work passes for it.
			const task = JSON.parse(await s.read(`tasks/${n}/json`));
			expect(task.metadata.left).toEqual([
				{ what: "@tester's work", why: "it works outside this run, whose files do not have it" },
			]);
			expect(s.asked.at(-1)).toEqual([]);

			// A brief that did not arrive has failed. A result with no Ref answers those that did.
			const [lost, asked] = [s.brief(["tester"], "And its speed"), s.brief(["tester"], "And its size")];
			s.miss(lost, "it is not up now");
			expect(await s.state(lost)).toBe("failed");
			expect(await s.why(lost)).toBe("the brief did not reach @tester: it is not up now");
			s.fromTester("result", "4 KB");
			expect(await Promise.all([n, lost, asked].map(s.state))).toEqual(["completed", "failed", "completed"]);

			// One for a member too goes on until both have answered; a refusal is one's last word as well.
			const both = s.brief(["worker-1", "tester"], "Agree on the test files");
			s.fromTester("reject", "Which files?", both);
			expect(await s.state(both)).toBe("working");
			s.post("worker-1", { kind: "result", text: "Agreed", ref: both });
			expect(await s.state(both)).toBe("rejected");
			expect(await s.why(both)).toBe("@worker-1: completed, @tester: rejected");

			// So does one fail whose run is over, until its result comes all the same.
			const left = s.brief(["tester"], "And its name");
			s.end(left);
			expect(await s.state(left)).toBe("failed");
			expect(await s.why(left)).toBe("the run that @tester had it in is over, and no result came");
			s.fromTester("result", "csv", left);
			expect(await s.state(left)).toBe("completed");

			// A member that waited for one goes on with its own.
			const whole = s.brief(["worker-1"], "Test it on three systems");
			s.be("worker-1", { told: whole });
			const part = s.post("worker-1", { to: ["tester"], kind: "brief", ref: whole, text: "Test it on yours" }).seq;
			expect([await s.state(part), await s.why(whole)]).toEqual([
				"submitted",
				`@worker-1 waits for @tester (task ${part})`,
			]);
			s.end(part);
			expect([await s.state(part), await s.state(whole)]).toEqual(["failed", "input-required"]);

			// The end of the run ends what it still has.
			const open = s.brief(["tester"], "One more");
			await s.files.end(true);
			expect(await s.why(open)).toBe("the run ended with no result from @tester");
			expect(s.asked.flat().map((share) => share.id)).not.toContain("tester");
		} finally {
			await s.close();
		}
	});

	it("of the session's agent waits for it to be told, since no prompt of the run's gave it one", async () => {
		const s = await servedTasks({ lead: "user" });
		try {
			// A member's first brief is in its prompt, so a post of its may answer that at once.
			const first = s.brief(["worker-1"], "Write the parser");
			s.post("worker-1", { kind: "result", text: "It reads quoted fields" });
			expect(await s.state(first)).toBe("completed");
			s.be("worker-2", { session: true });
			const asked = s.brief(["worker-2"], "Which rows are open?");
			s.post("worker-2", { kind: "result", text: "The run is on its way" });
			expect(await s.state(asked)).toBe("submitted");
			s.be("worker-2", { told: asked });
			s.post("worker-2", { kind: "result", text: "Rows 4 to 9" });
			expect(await s.state(asked)).toBe("completed");
		} finally {
			await s.close();
		}
	});

	it("goes from submitted to working, input-required and completed, as its member does", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1"], "Write the parser");
			expect(await s.state(n)).toBe("submitted");
			// Its turn starts: a member that starts a task has accepted it.
			s.be("worker-1", { told: n, busy: true });
			expect(await s.state(n)).toBe("working");
			const asks = s.post("worker-1", { text: "Which delimiter? @coordinator" });
			s.be("worker-1", { busy: false, activity: "parked · needs the delimiter" });
			expect(await s.state(n)).toBe("input-required");
			expect(await s.why(n)).toBe(
				"@worker-1's turn ended with no result and no refusal (parked · needs the delimiter): a post that names it wakes it",
			);
			s.post("coordinator", { text: "A comma, @worker-1", ref: asks.seq });
			s.be("worker-1", { told: 3, busy: true });
			s.post("worker-1", { to: ["coordinator"], kind: "result", text: "Landed the parser", ref: 3 });
			expect(await s.state(n)).toBe("completed");
			expect(await s.why(n)).toBeUndefined();
			expect(await s.read(`tasks/${n}/status`)).toContain(" post=4 ");
			expect(await s.read(`tasks/${n}/out`)).toBe("Landed the parser\n");
			// What its member does next does not open it again.
			s.be("worker-1", { busy: false, activity: "parked" });
			expect(await s.state(n)).toBe("completed");
			expect(await s.read(`tasks/${n}/events`)).toBe(
				[
					"post 1 coordinator brief",
					"state submitted",
					"state working",
					"post 2 worker-1 message",
					"state input-required",
					"post 3 coordinator message",
					"state working",
					"post 4 worker-1 result",
					"state completed",
					"",
				].join("\n"),
			);
		} finally {
			await s.close();
		}
	});

	it("is rejected by a refusal of its brief, and a corrected brief is a new task that names the old one", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1"], "Make it better");
			s.be("worker-1", { told: n, busy: true });
			// A refusal of some other request does not refuse the task.
			const ask = s.post("verifier", { text: "@worker-1 run my tests for me" });
			s.post("worker-1", { kind: "reject", text: "They are yours to run", ref: ask.seq });
			expect(await s.state(n)).toBe("working");
			const no = s.post("worker-1", { kind: "reject", text: "No criterion for better", ref: n });
			expect(await s.state(n)).toBe("rejected");
			expect(await s.read(`tasks/${n}/out`)).toBe("No criterion for better\n");
			const again = s.brief(["worker-1"], "Parse 1 MB in under a second", no.seq);
			expect(await s.state(n)).toBe("rejected");
			expect(await s.state(again)).toBe("submitted");
			expect(await s.read(`tasks/${again}/status`)).toContain(` ref=${no.seq} `);
			expect(JSON.parse(await s.read(`tasks/${again}/json`)).history[0].referenceTaskIds).toEqual([`csv-1a2b/${n}`]);
			// A result that refs the old task delivers that one, and leaves the new one open, though it knows both.
			s.be("worker-1", { told: again, busy: true });
			s.post("worker-1", { kind: "result", text: "Did it after all", ref: n });
			expect(await s.state(n)).toBe("completed");
			expect(await s.state(again)).toBe("working");
		} finally {
			await s.close();
		}
	});

	it("takes a result with no Ref for all its author knows it was asked, and a later one for the last", async () => {
		const s = await servedTasks();
		try {
			const first = s.brief(["worker-1"], "The parser");
			const second = s.brief(["worker-1"], "Its docs");
			s.be("worker-1", { told: second, busy: true });
			const third = s.brief(["worker-1"], "A benchmark");
			s.post("worker-1", { kind: "result", text: "Parser and docs are in" });
			expect([await s.state(first), await s.state(second), await s.state(third)]).toEqual([
				"completed",
				"completed",
				"submitted",
			]);
			s.be("worker-1", { told: third, busy: true });
			s.post("worker-1", { kind: "result", text: "The benchmark too" });
			s.post("worker-1", { kind: "result", text: "The benchmark again, faster" });
			expect(await s.read(`tasks/${second}/out`)).toBe("Parser and docs are in\n");
			expect(await s.read(`tasks/${third}/out`)).toBe("The benchmark again, faster\n");
		} finally {
			await s.close();
		}
	});

	it("finds a post's task by the post's number, and the post in its task's history", async () => {
		const s = await servedTasks();
		try {
			const a = s.brief(["worker-1"], "The parser");
			const b = s.brief(["verifier"], "Check it");
			const ready = s.post("worker-1", { text: "@verifier ready at abc1234" });
			const note = s.post("user", { text: "@verifier mind the quotes", ref: ready.seq });
			const seqs = async (n: number) => (await s.c.readdir(`tasks/${n}/history`)).map((d) => Number(d.name));
			expect(await seqs(a)).toEqual([a, ready.seq]);
			expect(await seqs(b)).toEqual([b, ready.seq, note.seq]);
			// The author's task first; one with none of its own finds the task of whom it wrote to.
			expect(await s.read(`tasks/${ready.seq}/id`)).toBe(`csv-1a2b/${a}\n`);
			expect(await s.read(`tasks/${note.seq}/id`)).toBe(`csv-1a2b/${b}\n`);
			expect((await s.c.readdir("tasks")).map((d) => d.name)).toEqual(["ndb", "events", String(a), String(b)]);
			// It is the board's own file: the same text, and the same qid.
			expect(await s.read(`tasks/${b}/history/${ready.seq}`)).toBe(await s.read(`board/${ready.seq}`));
			expect((await s.c.stat(`tasks/${b}/history/${ready.seq}`)).qid).toEqual(
				(await s.c.stat(`board/${ready.seq}`)).qid,
			);
			// A notice of the run's is no task's.
			const said = s.post("system", { kind: "system", text: "stopped @worker-2" });
			await expect(s.read(`tasks/${said.seq}/id`)).rejects.toThrow("file does not exist");
		} finally {
			await s.close();
		}
	});

	it("is canceled when the user stops its member and failed when its process ends for good, until it is back", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1"], "The parser");
			const also = s.brief(["worker-1"], "Its docs");
			s.be("worker-1", { told: also, busy: true });
			s.be("worker-1", { busy: false, over: "exited", activity: "process ended (SIGKILL), not started again" });
			expect(await s.state(n)).toBe("failed");
			expect(await s.why(n)).toBe(
				"@worker-1's process ended (SIGKILL), not started again: a post that names it gives it one more try",
			);
			// The fresh session reads the board from its start, but the member has long had both tasks.
			s.be("worker-1", { told: 0, busy: true, over: undefined, activity: "starting" });
			expect([await s.state(n), await s.state(also)]).toEqual(["working", "working"]);
			s.be("worker-1", { busy: false, over: "stopped", activity: "stopped by you" });
			expect(await s.state(n)).toBe("canceled");
			expect(await s.why(n)).toBe("the user stopped @worker-1");
			s.post("worker-1", { kind: "result", text: "Both were in already" });
			expect([await s.state(n), await s.state(also)]).toEqual(["completed", "completed"]);
		} finally {
			await s.close();
		}
	});

	it("goes on while one of its members does, and ends in the worst of their ends", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1", "worker-2"], "Agree on the format");
			s.be("worker-1", { told: n, busy: true });
			expect([await s.state(n), await s.why(n)]).toEqual(["working", "@worker-1: working, @worker-2: submitted"]);
			s.post("worker-1", { kind: "result", text: "JSON lines" });
			expect([await s.state(n), await s.why(n)]).toEqual(["working", "@worker-1: completed, @worker-2: submitted"]);
			s.be("worker-2", { told: n });
			expect(await s.state(n)).toBe("input-required");
			s.post("worker-2", { kind: "reject", text: "Not mine to say", ref: n });
			expect([await s.state(n), await s.why(n)]).toEqual(["rejected", "@worker-1: completed, @worker-2: rejected"]);
			s.post("worker-2", { kind: "result", text: "Fine, JSON lines", ref: n });
			expect(await s.state(n)).toBe("completed");
		} finally {
			await s.close();
		}
	});

	it("ends with the run: completed if the run was finished with work of its member's, else canceled", async () => {
		for (const finished of [true, false]) {
			const s = await servedTasks();
			try {
				const n = s.brief(["worker-1"], "The parser");
				const idle = s.brief(["worker-2"], "The docs");
				const dead = s.brief(["verifier"], "Check it");
				s.be("worker-1", { told: dead, busy: true });
				s.be("verifier", { told: dead, over: "exited", activity: "exited (1)" });
				s.gave.artifacts.push(commit("worker-1", "a".repeat(40), "Add the parser", { "csv.py": "x" }));
				// While it is shut down, its members' processes end, and that changes no task.
				s.files.closing();
				s.be("worker-1", { busy: false, activity: "stopped" });
				expect(await s.state(n)).toBe("working");
				const waits = [n, idle].map((x) => s.read(`tasks/${x}/wait`));
				await sleep(30);
				await s.files.end(finished);
				expect(await Promise.all(waits)).toEqual([finished ? "completed\n" : "canceled\n", "canceled\n"]);
				expect(await s.why(n)).toBe(
					finished ? "the run was finished with @worker-1's work in it" : "the run ended with no result from @worker-1",
				);
				expect(await s.state(dead)).toBe("failed");
				expect(await s.read(`tasks/${n}/events`)).toMatch(/state (completed|canceled)\n$/);
			} finally {
				await s.close();
			}
		}
	});

	it("takes a result posted while the run is shut down", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1"], "The parser");
			s.be("worker-1", { told: n, busy: true });
			s.files.closing();
			s.post("worker-1", { kind: "result", text: "Just in time" });
			expect(await s.state(n)).toBe("completed");
			await s.files.end(false);
			expect(await s.state(n)).toBe("completed");
			expect(await s.why(n)).toBeUndefined();
		} finally {
			await s.close();
		}
	});
});

describe("waiting for a task", () => {
	/** One connection attached twice, so that the replies come back in the order the server sent them. */
	async function attached(c: Client, uname: string) {
		const root = c.fid();
		await c.rpc({ type: "Tattach", fid: root, afid: NOFID, uname, aname: "" }, "Rattach");
		return async (path: string, mode: number) => {
			const fid = c.fid();
			await c.rpc({ type: "Twalk", fid: root, newfid: fid, wname: path.split("/") }, "Rwalk");
			await c.open(fid, mode);
			return fid;
		};
	}
	const text = (b: Uint8Array) => Buffer.from(b).toString();

	it("hands the new state to the read that waits before it answers the post that changed it", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1"], "The parser");
			s.be("worker-1", { told: n, busy: true });
			const as = await attached(s.c, "worker-1");
			const wait = await as(`tasks/${n}/wait`, OREAD);
			const events = await as(`tasks/${n}/events`, OREAD);
			const all = await as("tasks/events", OREAD);
			const at = Number((await s.c.stat(`tasks/${n}/events`)).length);
			const allAt = Number((await s.c.stat("tasks/events")).length);
			const order: string[] = [];
			const log = (who: string) => (b: Uint8Array) => {
				order.push(who);
				return text(b);
			};
			const reads = [
				s.c.read(wait, 0).then(log("wait")),
				s.c.read(events, at).then(log("events")),
				s.c.read(all, allAt).then(log("all")),
			];
			const post = await as("board/post", OWRITE);
			await s.c.write(post, 0, Buffer.from("Kind: result\n\nLanded"));
			await sleep(30);
			expect(order).toEqual([]);
			const closed = s.c.clunk(post).then(() => order.push("post"));
			expect(await Promise.all(reads)).toEqual([
				"completed\n",
				"post 2 worker-1 result\nstate completed\n",
				`${n} post 2 worker-1 result\n${n} state completed\n`,
			]);
			await closed;
			expect(order.at(-1)).toBe("post");
			// The wait has its answer, and then end of file; the task's events have ended with it.
			expect(text(await s.c.read(wait, 10))).toBe("");
			expect(text(await s.c.read(events, at + 39))).toBe("");
		} finally {
			await s.close();
		}
	});

	it("hands it over before the answer of the board read that told the member of its task", async () => {
		const s = await servedTasks();
		try {
			const first = s.brief(["worker-1"], "The parser");
			s.be("worker-1", { told: first, busy: true });
			const n = s.brief(["worker-1"], "Its docs");
			expect(await s.state(n)).toBe("submitted");
			const as = await attached(s.c, "worker-1");
			const wait = await as(`tasks/${n}/wait`, OREAD);
			const ctl = await as("agents/worker-1/ctl", ORDWR);
			const order: string[] = [];
			const waited = s.c.read(wait, 0).then((b) => {
				order.push("wait");
				return text(b);
			});
			await sleep(30);
			expect(order).toEqual([]);
			await s.c.write(ctl, 0, Buffer.from("read")).then(() => order.push("read"));
			expect(await waited).toBe("working\n");
			expect(order).toEqual(["wait", "read"]);
			expect(text(await s.c.read(ctl, 0))).toBe("Last: 2\nPosts: 1 2\n\n");
		} finally {
			await s.close();
		}
	});

	it("answers at once when the state changed since the open, or has ended, and waits for the next change", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1"], "The parser");
			const fid = await s.c.walk(`tasks/${n}/wait`);
			await s.c.open(fid, OREAD);
			s.be("worker-1", { told: n, busy: true });
			expect(text(await s.c.read(fid, 0))).toBe("working\n");
			// Read again from its start, the same open gives the same answer: it is one wait.
			s.post("worker-1", { kind: "result", text: "Landed" });
			expect(text(await s.c.read(fid, 0))).toBe("working\n");
			expect(await s.read(`tasks/${n}/wait`)).toBe("completed\n");
		} finally {
			await s.close();
		}
	});

	it("gives an ended task's state at once, and waits again once the task goes on", async () => {
		const s = await servedTasks();
		const opened = async (path: string) => {
			const fid = await s.c.walk(path);
			await s.c.open(fid, OREAD);
			return fid;
		};
		try {
			const n = s.brief(["worker-1"], "The parser");
			s.be("worker-1", { told: n, busy: true });
			const events = await opened(`tasks/${n}/events`);
			const upTo = async (at: number) => text(await s.c.read(events, at));
			const first = await upTo(0);
			const gone = { busy: false, over: "exited", activity: "process ended (SIGKILL), not started again" } as const;
			const before = upTo(first.length);
			await sleep(30);
			s.be("worker-1", gone);
			expect(await before).toBe("state failed\n");
			const end = first.length + "state failed\n".length;
			expect(await upTo(end)).toBe("");
			expect(await s.read(`tasks/${n}/wait`)).toBe("failed\n");
			const across = await opened(`tasks/${n}/wait`);
			// A post gives it one more try: the same open files go on from there.
			s.be("worker-1", { busy: true, over: undefined });
			expect(text(await s.c.read(across, 0))).toBe("working\n");
			expect(await upTo(end)).toBe("state working\n");
			const wait = s.read(`tasks/${n}/wait`);
			const more = upTo(end + "state working\n".length);
			await sleep(30);
			s.be("worker-1", gone);
			expect([await wait, await more]).toEqual(["failed\n", "state failed\n"]);
			// Whoever follows it from the start has it all, to the last end.
			expect(await s.read(`tasks/${n}/events`)).toBe(`${first}state failed\nstate working\nstate failed\n`);
		} finally {
			await s.close();
		}
	});

	it("follows a task's events to its end, and all of them to the run's", async () => {
		const s = await servedTasks();
		try {
			const a = s.brief(["worker-1"], "The parser");
			const b = s.brief(["worker-2"], "The docs");
			const one = s.read(`tasks/${a}/events`);
			const all = s.read("tasks/events");
			await sleep(30);
			s.be("worker-1", { told: b, busy: true });
			s.post("worker-1", { kind: "result", text: "Landed" });
			// The task ended, and so does its log; the others' go on until the run ends.
			expect(await one).toBe(
				"post 1 coordinator brief\nstate submitted\nstate working\npost 3 worker-1 result\nstate completed\n",
			);
			await s.files.end(false);
			expect(await all).toBe(
				[
					"1 post 1 coordinator brief",
					"1 state submitted",
					"2 post 2 coordinator brief",
					"2 state submitted",
					"1 state working",
					"1 post 3 worker-1 result",
					"1 state completed",
					"2 state canceled",
					"",
				].join("\n"),
			);
		} finally {
			await s.close();
		}
	});
});

describe("work that goes from agent to agent", () => {
	/** worker-1 has a task of the coordinator's, and its turn is over. */
	async function withTask1(more: Partial<BoardDraft> = {}) {
		const s = await servedTasks();
		s.post("coordinator", { to: ["worker-1"], kind: "brief", text: "Write the parser and its docs", ...more });
		s.be("worker-1", { told: 1, busy: false });
		/** `from` asks `to` for work that is about post `ref`. */
		const ask = (from: string, to: string, ref: number, draft: Partial<BoardDraft> = {}) =>
			s.post(from, { to: [to], kind: "brief", text: `${to}, please`, ref, ...draft });
		return { ...s, ask };
	}

	it("makes a part of a task of the brief about it, and the one that waits for it goes on working", async () => {
		const s = await withTask1();
		try {
			expect(await s.state(1)).toBe("input-required");
			s.post("verifier", { to: ["worker-1"], text: "I need the docs to test it" });
			// Any post about the task will do for its Ref.
			const part = s.ask("worker-1", "worker-2", 2);
			expect(part).toMatchObject({ seq: 3, to: ["worker-2"] });
			expect(workOf(part.nostr!.tags)).toEqual({ had: [s.keyOf("coordinator")] });
			expect(await s.say(3, "agent", "from", "parent", "whole", "state")).toEqual([
				...["worker-2", "worker-1", "1", "", "submitted"],
			]);
			expect(await s.say(1, "part", "handed", "state", "why")).toEqual([
				...["3", "", "working", "@worker-1 waits for @worker-2 (task 3)"],
			]);
			// A part is a task as any other: its agent may stop to ask. Who waits for it waits.
			s.be("worker-2", { told: 3, busy: false });
			expect([await s.state(3), await s.state(1)]).toEqual(["input-required", "working"]);

			// The answer names no one. It goes to who asked for it, wakes them, and is in both tasks.
			s.board.markRead("worker-1", 3);
			const done = s.post("worker-2", { kind: "result", text: "The docs are in" });
			expect(done).toMatchObject({ to: ["worker-1"] });
			expect(done.wake).toBeUndefined();
			expect(s.board.unreadFor("worker-1")).toEqual([4]);
			expect(await s.say(3, "state", "post")).toEqual(["completed", "4"]);
			expect((await s.c.readdir("tasks/1/history")).map((d) => d.name)).toEqual(["1", "2", "3", "4"]);
			expect(JSON.parse(await s.read("tasks/3/json")).metadata).toMatchObject({ parent: "csv-1a2b/1" });
			// The whole is not done with its part.
			expect(await s.state(1)).toBe("input-required");
			expect(await s.read("tasks/1/out")).toBe("");
			s.post("worker-1", { kind: "result", text: "All of it", ref: 1 });
			expect([await s.state(1), await s.read("tasks/1/out")]).toEqual(["completed", "All of it\n"]);
		} finally {
			await s.close();
		}
	});

	it("gives a part back to who asked for it when it is refused, and says who else it waits for", async () => {
		const s = await withTask1();
		try {
			s.ask("worker-1", "worker-2", 1);
			s.ask("worker-1", "verifier", 1);
			expect(await s.why(1)).toBe("@worker-1 waits for @worker-2 (task 2), @verifier (task 3)");
			const no = s.post("worker-2", { kind: "reject", text: "Which docs?", ref: 2 });
			expect(no.to).toEqual(["worker-1"]);
			expect(await s.state(2)).toBe("rejected");
			expect(await s.why(1)).toBe("@worker-1 waits for @verifier (task 3)");
			// Its own turn goes on whoever it asked, and there is nothing to add then.
			s.be("worker-1", { busy: true });
			expect(await s.say(1, "state", "why")).toEqual(["working", ""]);
		} finally {
			await s.close();
		}
	});

	it("hands a task on: the result of whoever has it now is the result of both, for who asked first", async () => {
		const s = await withTask1();
		try {
			const words = "You know parsers better, @worker-2. Mind `a,b`.";
			const on = s.ask("worker-1", "worker-2", 1, { text: words, whole: true });
			// It has the task's own text, and wakes only the one it asks. Who asked first is told.
			expect(on.text).toBe(withTask(words, "Write the parser and its docs"));
			expect(on).toMatchObject({ to: ["worker-2", "coordinator"], wake: ["worker-2"], whole: true });
			expect(workOf(on.nostr!.tags)).toEqual({
				had: [s.keyOf("coordinator")],
				whole: true,
				asker: s.keyOf("coordinator"),
			});
			expect(await s.say(2, "parent", "whole", "state")).toEqual(["1", "yes", "submitted"]);
			expect(await s.say(1, "part", "handed", "state", "why")).toEqual([
				...["", "2", "working", "@worker-1 handed it on to @worker-2 (task 2)"],
			]);
			// What the one that handed it on says now is no result: another has the task.
			s.post("worker-1", { kind: "result", text: "I handed it on", ref: 1 });
			s.post("worker-1", { kind: "result", text: "So I am done" });
			expect(await s.state(1)).toBe("working");
			const wait = s.read("tasks/1/wait");

			for (const id of ["coordinator", "worker-1"]) s.board.markRead(id, 4);
			const done = s.post("worker-2", { kind: "result", text: "Landed" });
			expect(done).toMatchObject({ to: ["coordinator", "worker-1"], wake: ["coordinator"] });
			expect([s.board.unreadFor("coordinator"), s.board.unreadFor("worker-1")]).toEqual([[5], []]);
			expect(await wait).toBe("completed\n");
			expect(await Promise.all([1, 2].map((n) => s.say(n, "state", "post")))).toEqual([
				["completed", "5"],
				["completed", "5"],
			]);
			expect([await s.read("tasks/1/out"), await s.read("tasks/2/out")]).toEqual(["Landed\n", "Landed\n"]);
			const { history } = JSON.parse(await s.read("tasks/1/json"));
			expect(history.at(-1)).toMatchObject({ messageId: "csv-1a2b/5", role: "ROLE_AGENT" });
			// What was made for it is asked of both.
			expect(s.asked.at(-1)!.map((x) => x.id)).toEqual(["worker-1", "worker-2"]);
		} finally {
			await s.close();
		}
	});

	it("gives a task that was handed on back when the other refuses it, and it can be handed on again", async () => {
		const s = await withTask1();
		try {
			s.ask("worker-1", "worker-2", 1, { whole: true });
			// One at a time has all of it, and one that is answered has nothing left.
			expect(() => s.ask("worker-1", "verifier", 1, { whole: true })).toThrow(
				"Post not sent: there is nothing of #1 left to hand on: @worker-2 (task 2) has it now.",
			);
			const no = s.post("worker-2", { kind: "reject", text: "Not me: I do not know C", ref: 2 });
			// Who asked first is told, and has nothing to do about it.
			expect(no).toMatchObject({ to: ["worker-1", "coordinator"], wake: ["worker-1"] });
			expect([await s.state(2), await s.state(1)]).toEqual(["rejected", "input-required"]);

			// The next one asks for a part of it, and hands that on: who asked for the part waits for it.
			const next = s.ask("worker-1", "verifier", 1, { whole: true }).seq;
			expect(await s.say(1, "handed", "why")).toEqual(["2 4", "@worker-1 handed it on to @verifier (task 4)"]);
			const part = s.ask("verifier", "worker-2", next).seq;
			const { to, wake } = s.post("worker-2", { kind: "result", text: "The tests", ref: part });
			expect({ to, wake }).toEqual({ to: ["verifier"], wake: undefined });
			s.post("verifier", { kind: "result", text: "Done", ref: next });
			expect([await s.state(next), await s.state(1)]).toEqual(["completed", "completed"]);
			expect(() => s.ask("worker-1", "worker-2", 1, { whole: true })).toThrow(
				"there is nothing of #1 left to hand on: @verifier (task 4) has done it.",
			);
		} finally {
			await s.close();
		}
	});

	it("does not take a brief for someone who had the work before, however long the way", async () => {
		const s = await withTask1();
		try {
			const two = s.ask("worker-1", "worker-2", 1).seq;
			const three = s.ask("worker-2", "verifier", two, { whole: true });
			expect(workOf(three.nostr!.tags)).toEqual({
				had: [s.keyOf("coordinator"), s.keyOf("worker-1")],
				whole: true,
				asker: s.keyOf("worker-1"),
			});
			expect(() => s.ask("verifier", "worker-1", three.seq)).toThrow(
				"Post not sent: @worker-1 had this work before you, and nobody gets the same work twice: #3 went from @coordinator to @worker-1 to @worker-2 to you. A brief asks for work: to tell or ask @worker-1 something, leave kind out. To pass the work on, ask an agent that did not have it, or refuse #3 and say why, which gives it back to @worker-2.",
			);
			const back = (more: Partial<BoardDraft>) => () => s.ask("verifier", "coordinator", three.seq, more);
			expect(back({ whole: true })).toThrow("to tell or ask @coordinator something, leave kind and whole out.");
			expect(back({ due: s.later(0) + 60_000 })).toThrow(
				"to tell or ask @coordinator something, leave kind and due out.",
			);
			// A message is no request for work, and one about something else is another matter.
			s.post("verifier", { to: ["worker-1"], text: "Which docs do you mean?", ref: three.seq });
			s.post("verifier", { to: ["worker-1"], kind: "brief", text: "Another thing" });
			expect(await s.say(5, "agent", "parent")).toEqual(["worker-1", ""]);

			// What came from another board says itself who had it there.
			const far = s.fromTester("brief", "Test it", undefined, {
				to: ["worker-2"],
				on: ["worker-2"],
				had: ["ab".repeat(32), s.keyOf("worker-1")],
			}).seq;
			expect(() => s.ask("worker-2", "worker-1", far)).toThrow(
				"#6 went from an agent elsewhere to @worker-1 to @tester to you",
			);
			expect(() => s.ask("worker-2", "tester", far)).toThrow("@tester had this work before you");
			expect(s.ask("worker-2", "verifier", far).to).toEqual(["verifier"]);
		} finally {
			await s.close();
		}
	});

	it("says what a brief lacks", async () => {
		const s = await withTask1();
		try {
			const post = (draft: Partial<BoardDraft>) => () => s.post("worker-1", { kind: "brief", text: "x", ...draft });
			expect(post({})).toThrow("a brief asks an agent for work. Name the agent in to");
			expect(post({ ref: 1 })).toThrow("name the agent that you ask for a part of #1 in to");
			expect(post({ ref: 1, to: ["user"] })).toThrow("name the agent that you ask");
			expect(post({ whole: true, to: ["worker-2"] })).toThrow("whole hands on a task that you have. Set ref");
			expect(post({ whole: true, ref: 1, to: ["worker-2", "verifier"] })).toThrow("hand a task on to one agent");
			expect(post({ kind: "message", whole: true })).toThrow("only a post that asks for work has whole or due");
			expect(post({ kind: "result", due: s.later(0) + 9000 })).toThrow("only a post that asks for work");
			expect(post({ to: ["worker-2"], due: s.later(0) })).toThrow(/^Post not sent: due is 2026-.*that time is over/);
			// No date that can be written: every read of the tasks would fail on it.
			expect(post({ to: ["worker-2"], due: 1e17 })).toThrow("Post not sent: due is too far off");
			expect(s.board.last).toBe(1);
		} finally {
			await s.close();
		}
	});

	it("takes a result with no Ref for those it names, then for the coordinator, then for anyone", async () => {
		const s = await withTask1();
		try {
			const own = s.brief(["worker-2"], "Write the tests");
			const part = s.ask("worker-1", "worker-2", 1).seq;
			s.be("worker-2", { told: part, busy: true });
			const states = () => Promise.all([own, part].map(s.state));
			// For someone who asked it for nothing: it is what it does for the coordinator.
			s.post("worker-2", { to: ["verifier"], kind: "result", text: "The tests are in" });
			expect(await states()).toEqual(["completed", "working"]);
			const more = s.brief(["worker-2"], "And a second round");
			s.be("worker-2", { told: more });
			s.post("worker-2", { to: ["worker-1"], kind: "result", text: "The docs are in" });
			expect([...(await states()), await s.state(more)]).toEqual(["completed", "completed", "working"]);
		} finally {
			await s.close();
		}
	});

	it("tells a member's own process what to sign into a brief about its task", async () => {
		const s = await withTask1({ due: START + 3_600_000 });
		try {
			const c = await Client.dial(s.addr, { uname: "worker-1" });
			const ask = (what: string) => c.ask("agents/worker-1/ctl", what);
			const said = `Task: 1\nHad: ${s.keyOf("coordinator")}\nAsker: ${s.keyOf("coordinator")}\nDue: 2026-12-22T11:00:00.000Z\n\nWrite the parser and its docs`;
			expect(await ask("task 1")).toBe(said);
			expect(await ask("task")).toBe(said);
			expect(await ask("task 99")).toBe("Task: \nHad: \nAsker: \nDue: \n\n");
			await expect(ask("task one")).rejects.toThrow("usage: task [seq]");
			// With two open tasks it has to say which.
			s.be("worker-1", { told: s.brief(["worker-1"], "Another") });
			await expect(ask("task")).rejects.toThrow(
				"Post not sent: a brief asks for work, and you have 2 open tasks that it may be for, #1 and #2. To tell or ask something, such as for a copy, leave kind out. To ask for work, set ref to the number of the task that it is for.",
			);
			// One that is with another is not among them.
			s.ask("worker-1", "worker-2", 1, { whole: true });
			expect(await ask("task")).toMatch(/^Task: 2\n/);
			c.close();
		} finally {
			await s.close();
		}
	});

	it("knows who has a task that an agent elsewhere handed on, and takes its result for the task", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["tester"], "Test the parser");
			// tester's board tells who asked, here, that one that this host knows only by its key has it now.
			const helper = Signer.generate();
			const [asker] = [s.keyOf("coordinator")];
			const whole = { to: [helper.pubkey], had: [asker], whole: true, asker };
			expect(s.fromTester("brief", "You do it", n, whole)).toMatchObject({
				to: ["coordinator"],
				wake: [],
				whole: true,
			});
			expect(await s.say(2, "agent", "parent", "whole")).toEqual(["", "1", "yes"]);
			expect(await s.say(1, "state", "why")).toEqual([
				"working",
				"@tester handed it on to an agent elsewhere (task 2)",
			]);
			// It writes, so the host knows its name. It refuses, and the coordinator is told, no more.
			s.others.set("helper", helper);
			const no = s.fromTester("reject", "No time", 2, { by: "helper" });
			expect(no).toMatchObject({ from: "helper", to: ["coordinator"], wake: [] });
			expect(await s.say(2, "agent", "state")).toEqual(["helper", "rejected"]);
			expect(await s.say(1, "state", "why")).toEqual(["working", ""]);
			// It takes it after all: its result is tester's, and the coordinator's to act on.
			const on = s.fromTester("brief", "Please", n, whole).seq;
			const done = s.fromTester("result", "It passes", on, { by: "helper" });
			expect(s.board.unreadFor("coordinator")).toEqual([done.seq]);
			expect(await s.say(1, "handed", "state", "post")).toEqual(["2 4", "completed", "5"]);
			// Another post about it is one more of its task, and makes none: no one here is asked.
			const more = s.fromTester("brief", "Check the docs", n, { to: [helper.pubkey], had: [asker] });
			expect(await s.say(more.seq, "task")).toEqual(["1"]);
		} finally {
			await s.close();
		}
	});

	it("names the members that wait for one that does not go on", async () => {
		const s = await withTask1();
		try {
			s.ask("worker-1", "worker-2", 1);
			s.brief(["worker-2"], "The coordinator is told anyway");
			expect(s.files.waitingFor("worker-2")).toBe(
				" @worker-1 waits for its result of #2: go on without it, or ask another agent.",
			);
			s.post("worker-2", { kind: "result", text: "Done", ref: 2 });
			expect(s.files.waitingFor("worker-2")).toBe("");
		} finally {
			await s.close();
		}
	});
});

describe("what of a run's work has no result yet", () => {
	const lacks = (s: Awaited<ReturnType<typeof servedTasks>>) =>
		s.files
			.unfinished()
			.map(({ n, id, from, state, outside, refusal }) =>
				[`#${n} ${id} for ${from}: ${state}`, outside ? "outside" : "", refusal ? `refused in #${refusal}` : ""]
					.filter(Boolean)
					.join(", "),
			);

	it("names who has each task or, where its agent waits for others, who has what it waits for", async () => {
		const s = await servedTasks({ lead: "user" });
		try {
			const ask = (from: string, to: string[], ref?: number, whole?: boolean) =>
				s.post(from, {
					to,
					kind: "brief",
					text: `Work for ${to}`,
					...(ref ? { ref } : {}),
					...(whole ? { whole } : {}),
				}).seq;
			const one = ask("user", ["worker-1"]);
			const two = ask("user", ["worker-2", "verifier"]);
			for (const id of ["worker-1", "worker-2", "verifier"]) s.be(id, { told: two });
			const asked = (n: number, id: string, state = "input-required") => `#${n} ${id} for user: ${state}`;
			expect(lacks(s)).toEqual([asked(one, "worker-1"), asked(two, "worker-2"), asked(two, "verifier")]);
			// What an agent elsewhere asks for is that one's to follow, and no work of the run's own.
			s.fromTester("brief", "Look at this", undefined, { to: ["verifier"], on: ["verifier"] });
			expect(lacks(s)).toHaveLength(3);
			// worker-1 asks worker-2 for a part, and waits for it.
			const part = ask("worker-1", ["worker-2"], one);
			s.be("worker-2", { told: part });
			expect(lacks(s)).toEqual([
				`#${part} worker-2 for worker-1: input-required`,
				asked(two, "worker-2"),
				asked(two, "verifier"),
			]);
			// worker-2 hands that on to an agent outside the run, which has all of it now.
			const whole = ask("worker-2", ["tester"], part, true);
			expect(lacks(s)[0]).toBe(`#${whole} tester for worker-2: submitted, outside`);
			s.fromTester("result", "Done", whole);
			expect(lacks(s)).toEqual([asked(one, "worker-1"), asked(two, "worker-2"), asked(two, "verifier")]);
			expect(s.files.results()).toEqual([]);
			s.post("worker-1", { kind: "result", ref: one, text: "The first is done" });
			s.post("worker-2", { kind: "result", ref: two, text: "My half" });
			s.be("verifier", { over: "exited" });
			expect(lacks(s)).toEqual([asked(two, "verifier", "failed")]);
			// Another did what it left: its result has the task's number, and is no further result of its own task.
			const rest = s.post("worker-1", { kind: "result", ref: two, text: "The rest is done" }).seq;
			expect(lacks(s)).toEqual([]);
			const history = async (n: number) => (await s.c.readdir(`tasks/${n}/history`)).map((d) => Number(d.name));
			expect(await history(two)).toContain(rest);
			expect(await history(one)).not.toContain(rest);
			expect(s.files.results()).toEqual([
				{ n: one, id: "worker-1", text: "The first is done" },
				{ n: two, id: "worker-2", text: "My half" },
				{ n: two, id: "worker-1", text: "The rest is done" },
			]);
		} finally {
			await s.close();
		}
	});

	it("holds a refused task until its refusal is answered, and then as the answer says", async () => {
		const s = await servedTasks({ lead: "user" });
		try {
			const refuse = (from: string, ref: number) => s.post(from, { kind: "reject", ref, text: "What is it?" }).seq;
			const ask = (from: string, to: string, ref?: number) =>
				s.post(from, { to: [to], kind: "brief", text: "Do it", ...(ref ? { ref } : {}) }).seq;
			const first = ask("user", "worker-1");
			const no = refuse("worker-1", first);
			expect(lacks(s)).toEqual([`#${first} worker-1 for user: rejected, refused in #${no}`]);
			// Whatever the user writes to the one that refused goes on with the task: it has its result to give.
			s.post("user", { to: ["worker-2"], text: "Hello" });
			expect(lacks(s)).toHaveLength(1);
			s.post("user", { to: ["worker-1"], text: "The parser, for CSV" });
			expect(lacks(s)).toEqual([`#${first} worker-1 for user: rejected`]);
			s.post("worker-1", { kind: "result", text: "The parser is done" });
			expect(lacks(s)).toEqual([]);
			// A corrected brief, by anyone who names the refusal, is a task of its own in the place of the first.
			const second = ask("user", "worker-1");
			const again = ask("worker-2", "worker-1", refuse("worker-1", second));
			expect(lacks(s)).toEqual([`#${again} worker-1 for worker-2: submitted`]);
			// A teammate that asked says that it is dropped.
			s.post("worker-2", { ref: refuse("worker-1", again), text: "Then leave it" });
			expect(lacks(s)).toEqual([]);
			// One that was canceled was given up.
			const third = ask("user", "verifier");
			expect(lacks(s)).toEqual([`#${third} verifier for user: submitted`]);
			s.be("verifier", { over: "stopped" });
			expect(lacks(s)).toEqual([]);
		} finally {
			await s.close();
		}
	});
});

describe("the tasks of a run that is over", () => {
	const soon = () => AbortSignal.timeout(5000);
	const filesIn = (dir: string): string[] =>
		readdirSync(dir, { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => relative(dir, join(e.parentPath, e.name)))
			.sort();

	it("are in its folder: how they stand at each change and, once it has ended, all of their files", async () => {
		const s = await servedTasks();
		const dir = join(s.board.dir, "tasks");
		const kept = (path: string) => readFileSync(join(dir, path), "utf8");
		try {
			// Whenever the run is cut off, this is what there is of it.
			const n = s.brief(["worker-1"], "The parser");
			expect(kept("ndb")).toBe(await s.read("tasks/ndb"));
			expect(await s.read("tasks/1/artifacts/ndb")).toBe("");
			s.be("worker-1", { told: n, busy: true });
			expect(kept("ndb")).toMatch(/^task=1 agent=worker-1 from=coordinator state=working /);
			s.gave.artifacts.push(commit("worker-1", "a".repeat(40), "Add the parser", { "src/csv.py": "x" }));
			s.post("worker-1", { kind: "result", text: "Landed at aaaaaaa", ref: n });
			s.brief(["worker-2"], "The docs");
			expect(kept("ndb")).toBe(await s.read("tasks/ndb"));
			expect(filesIn(dir)).toEqual(["ndb"]);

			s.files.closing();
			await s.files.end(true);
			const asked = s.asked.length;
			expect(await s.files.keep(soon())).toEqual([]);
			// What each task's members delivered is asked once, however many of its files say it.
			expect(s.asked.length - asked).toBe(2);
			const each = ["context", "events", "id", "in", "json", "out", "status", "wait"];
			expect(filesIn(dir)).toEqual(
				[
					...["events", "ndb"],
					...["1", "3"].flatMap((t) => [...each, "artifacts/ndb"].map((f) => `${t}/${f}`)),
					// Of what was delivered, only what it is: the team branch has the rest.
					...["1/artifacts/1/id", "1/artifacts/1/name"],
					...["1/history/1", "1/history/2", "3/history/3"],
				].sort(),
			);
			for (const path of filesIn(dir)) expect(kept(path), path).toBe(await s.read(`tasks/${path}`));
			expect(kept("ndb").match(/state=\S+/g)).toEqual(["state=completed", "state=canceled"]);
			expect([kept("1/in"), kept("1/out"), kept("1/wait")]).toEqual([
				...["The parser\n", "Landed at aaaaaaa\n", "completed\n"],
			]);
			expect(kept("1/artifacts/ndb")).toContain("\tfile=src/csv.py size=1\n");
		} finally {
			await s.close();
		}
	});

	it("do without a file that cannot be kept, and it is said which went wrong", async () => {
		const s = await servedTasks();
		const dir = join(s.board.dir, "tasks");
		try {
			// Nor does it keep the run from going on.
			writeFileSync(dir, "");
			const n = s.brief(["worker-1"], "The parser");
			expect(await s.state(n)).toBe("submitted");
			rmSync(dir);
			mkdirSync(join(dir, "1", "in", "the way"), { recursive: true });
			await s.files.end(false);
			const wrong = await s.files.keep(soon());
			expect(wrong.map((e) => e.message)).toEqual([expect.stringContaining(join(dir, "1", "in"))]);
			expect([existsSync(join(dir, "1", "out")), existsSync(join(dir, "ndb"))]).toEqual([true, true]);
			// The end of the run waits for it no longer than it is told to.
			rmSync(dir, { recursive: true });
			expect(await s.files.keep(AbortSignal.abort())).toHaveLength(1);
			expect(existsSync(dir)).toBe(false);
		} finally {
			await s.close();
		}
	});

	it("are all closed, also one that its agent had refused before it handed it on", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1"], "The parser");
			s.be("worker-1", { told: n });
			s.post("worker-1", { kind: "reject", text: "Not mine", ref: n });
			const on = s.post("worker-1", { to: ["worker-2"], kind: "brief", text: "You do it", ref: n, whole: true });
			expect(await s.state(n)).toBe("working");
			await s.files.end(false);
			expect(await Promise.all([n, on.seq].map(s.state))).toEqual(["canceled", "canceled"]);
		} finally {
			await s.close();
		}
	});
});

describe("a task with a time limit", () => {
	const at = (ms: number) => new Date(START + ms).toISOString();
	const until = async (is: () => boolean | Promise<boolean>) => {
		for (let i = 0; !(await is()); i++) {
			if (i > 500) throw new Error(`still not so: ${is}`);
			await sleep(5);
		}
	};

	it("gives a part no more time than its task has left", async () => {
		const s = await servedTasks();
		try {
			const n = s.post("coordinator", { to: ["worker-1"], kind: "brief", text: "Go", due: START + 60_500 }).seq;
			s.be("worker-1", { told: n });
			const ask = (due?: number) =>
				s.post("worker-1", { to: ["worker-2"], kind: "brief", text: "x", ref: n, ...(due ? { due } : {}) });
			// A Nostr event tells the time in seconds: the board keeps to those.
			expect(ask()).toMatchObject({ due: START + 60_000 });
			expect(ask(START + 90_000)).toMatchObject({ due: START + 60_000 });
			const short = ask(START + 30_000);
			expect(short.nostr!.tags).toContainEqual(["expiration", String((START + 30_000) / 1000)]);
			expect(await s.say(short.seq, "due")).toEqual([at(30_000)]);
			s.later(60_000);
			expect(() => ask()).toThrow(`Post not sent: #1 was needed by ${at(60_000)}, and that time is over.`);
		} finally {
			await s.close();
		}
	});

	it("is canceled when its time is over: a read that waits has it, and one post tells both sides", async () => {
		const s = await servedTasks();
		try {
			const due = START + 6000;
			const n = s.post("coordinator", { to: ["worker-1"], kind: "brief", text: "Go", due }).seq;
			s.be("worker-1", { told: n });
			const part = s.post("worker-1", { to: ["worker-2"], kind: "brief", text: "x", ref: n }).seq;
			const free = s.post("worker-1", { to: ["verifier"], kind: "brief", text: "No hurry" }).seq;
			// The clock here moves a second a post, and the alarm is a real one: with 200 ms left, it rings then.
			s.later(800);
			const done = s.post("coordinator", { to: ["verifier"], kind: "brief", text: "Quick", due }).seq;
			s.post("verifier", { kind: "result", text: "Done", ref: done });
			const waits = [n, part].map((t) => s.read(`tasks/${t}/wait`));
			expect(await Promise.all([n, part].map(s.state))).toEqual(["working", "submitted"]);
			expect(await Promise.all(waits)).toEqual(["canceled\n", "canceled\n"]);
			await until(() => s.board.entries.some((e) => e.from === "system"));
			const said = s.board.entries.filter((e) => e.from === "system");
			expect(said).toHaveLength(1);
			expect(said[0]).toMatchObject({ to: ["coordinator", "worker-1", "worker-2"], ref: n });
			expect(said[0]!.wake).toBeUndefined();
			expect(said[0]!.text).toBe(
				"Time is up, with no result, for #1, which @coordinator asked of @worker-1, and for #2, which @worker-1 asked of @worker-2. They are canceled: whoever was doing it can stop, and whoever asked for it does without it, or asks again with more time.",
			);
			expect(await s.why(part)).toBe(`it was needed by ${at(6000)}, and no result came by then`);
			expect(await Promise.all([free, done].map(s.state))).toEqual(["submitted", "completed"]);
			// One that comes late all the same is there for who asked.
			s.post("worker-2", { kind: "result", text: "Sorry", ref: part });
			expect(await s.state(part)).toBe("completed");
			expect(await s.state(n)).toBe("canceled");
		} finally {
			await s.close();
		}
	});
});

describe("a task's artifacts and JSON", () => {
	it("serves what was delivered as files, and says what is left out", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1"], "The parser");
			const later = s.brief(["worker-1"], "Its docs");
			const sha = "0123456789".repeat(4);
			s.gave.artifacts.push(
				{
					...commit("worker-1", sha, 'Add the "parser"', {
						"src/csv.py": "import csv\n",
						"src/lib/run.sh": "#!/bin/sh\n",
					}),
					left: [{ what: "old.py", why: "the commit removes it" }],
				},
				commit("worker-1", "f".repeat(40), "Add the docs", { "docs/a b.md": "# Docs\n" }, START + 60_000),
			);
			s.gave.left.push({ what: "abc1234 Try it", why: "not on the team branch" });
			expect(await s.read(`tasks/${n}/artifacts/ndb`)).toBe(
				[
					`artifact=1 agent=worker-1 id=${sha} date=2026-12-22T10:00:00.000Z name="Add the 'parser'"`,
					"\tfile=src/csv.py size=11",
					"\tfile=src/lib/run.sh size=10 exec=yes",
					'\tleft=old.py why="the commit removes it"',
					"",
					'left="abc1234 Try it" why="not on the team branch"',
					"",
				].join("\n"),
			);
			const names = async (p: string) => (await s.c.readdir(`tasks/${n}/artifacts${p}`)).map((d) => d.name);
			expect(await names("")).toEqual(["ndb", "1"]);
			expect(await names("/1")).toEqual(["id", "name", "body", "files"]);
			expect(await names("/1/files")).toEqual(["src"]);
			expect(await names("/1/files/src")).toEqual(["csv.py", "lib"]);
			expect(await s.read(`tasks/${n}/artifacts/1/id`)).toBe(`${sha}\n`);
			expect(await s.read(`tasks/${n}/artifacts/1/name`)).toBe('Add the "parser"\n');
			expect(await s.read(`tasks/${n}/artifacts/1/body`)).toBe(`From ${sha}\nSubject: Add the "parser"\n`);
			expect(await s.read(`tasks/${n}/artifacts/1/files/src/csv.py`)).toBe("import csv\n");
			const stat = await s.c.stat(`tasks/${n}/artifacts/1/files/src/lib/run.sh`);
			expect([stat.length, stat.mode]).toEqual([10n, 0o555]);
			expect((await s.c.stat(`tasks/${n}/artifacts/1/files/src`)).mode).toBe((DMDIR | 0o555) >>> 0);
			// By its id too, or its first digits; and body with a suffix is body.
			expect(await s.read(`tasks/${n}/artifacts/${sha}/id`)).toBe(`${sha}\n`);
			expect(await s.read(`tasks/${n}/artifacts/${sha.slice(0, 7)}/body.patch`)).toContain(`From ${sha}`);
			for (const no of ["2", "012345", "fffffff", "1/files/nope", "1/bodyx"])
				await expect(s.read(`tasks/${n}/artifacts/${no}`)).rejects.toThrow("file does not exist");
			// What it did after its next brief belongs to that one.
			expect(await s.read(`tasks/${later}/artifacts/1/name`)).toBe("Add the docs\n");
			expect(await s.read(`tasks/${later}/artifacts/1/files/docs/a b.md`)).toBe("# Docs\n");
			expect(s.asked.at(-1)).toEqual([{ id: "worker-1", from: START + 2000, until: Number.POSITIVE_INFINITY }]);
			expect(s.asked[0]).toEqual([{ id: "worker-1", from: 0, until: START + 2000 }]);
		} finally {
			await s.close();
		}
	});

	it("gives what is in a file that is closed to a reader to the others alone, and says to that one why", async () => {
		const s = await servedTasks();
		const teammate = await Client.dial(s.addr, { uname: "worker-2" });
		try {
			const n = s.brief(["worker-1"], "The parser");
			let sent = false;
			s.gave.artifacts.push({
				...commit("worker-1", "folder-worker-1", "@worker-1's folder as it is now", { "src/csv.py": "import csv\n" }),
				closed: (reader) => (reader === "worker-2" && !sent ? "ask @worker-1 for a copy" : undefined),
			});
			const file = `tasks/${n}/artifacts/1/files/src/csv.py`;
			expect(await s.read(file)).toBe("import csv\n");
			await expect(teammate.readText(file)).rejects.toThrow("permission denied: ask @worker-1 for a copy");
			// That it is there, and how large, is no secret: a teammate has to know what to ask for.
			expect((await teammate.readdir(`tasks/${n}/artifacts/1/files/src`)).map((d) => d.name)).toEqual(["csv.py"]);
			expect(await teammate.readText(`tasks/${n}/artifacts/ndb`)).toContain("\tfile=src/csv.py size=11\n");
			sent = true;
			expect(await teammate.readText(file)).toBe("import csv\n");
		} finally {
			teammate.close();
			await s.close();
		}
	});

	it("gives the task in A2A's JSON form", async () => {
		const s = await servedTasks();
		try {
			const n = s.brief(["worker-1"], "The parser");
			s.be("worker-1", { told: n, busy: true });
			s.gave.artifacts.push(commit("worker-1", "a".repeat(40), "Add it", { "docs/a b.md": "# Docs\n" }, START + 5000));
			s.post("worker-1", { to: ["coordinator"], kind: "result", text: "Landed at aaaaaaa", ref: n });
			const message = (seq: number, from: string, kind: string, text: string) => ({
				messageId: `csv-1a2b/${seq}`,
				role: from === "worker-1" ? "ROLE_AGENT" : "ROLE_USER",
				contextId: "csv-1a2b",
				taskId: `csv-1a2b/${n}`,
				parts: [{ text, mediaType: "text/plain" }],
				metadata: expect.objectContaining({ from, kind }),
			});
			const task = JSON.parse(await s.read(`tasks/${n}/json`));
			expect(task).toMatchObject({
				id: `csv-1a2b/${n}`,
				contextId: "csv-1a2b",
				status: {
					state: "TASK_STATE_COMPLETED",
					timestamp: "2026-12-22T10:00:03.000Z",
					message: message(2, "worker-1", "result", "Landed at aaaaaaa"),
				},
				history: [
					message(1, "coordinator", "brief", "The parser"),
					message(2, "worker-1", "result", "Landed at aaaaaaa"),
				],
				metadata: { agents: ["worker-1"] },
			});
			expect(task.artifacts).toEqual([
				{
					artifactId: "a".repeat(40),
					name: "Add it",
					parts: [
						{ url: `tasks/${n}/artifacts/1/body`, mediaType: "text/x-patch" },
						{
							url: `tasks/${n}/artifacts/1/files/docs/a%20b.md`,
							filename: "docs/a b.md",
							metadata: { size: 7 },
						},
					],
					metadata: { agent: "worker-1", date: "2026-12-22T10:00:05.000Z" },
				},
			]);
			// Each part's URL is a file of the tree, once decoded.
			expect(await s.read(decodeURIComponent(task.artifacts[0].parts[1].url))).toBe("# Docs\n");
		} finally {
			await s.close();
		}
	});
});
