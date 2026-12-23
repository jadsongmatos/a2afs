// The run's tasks as files (board/tasks.ts), over a board and a file server, with no Pi: a task per
// brief, its state, the reads that wait for it to change, its files and its JSON. How members stand
// and what they delivered are made up here; test/deliveries.test.ts has the real git and folders.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Delivered, Delivery } from "../src/board/artifacts.ts";
import { type BoardHandler, swarmFiles } from "../src/board/files.ts";
import { type BoardDraft, LocalBoard } from "../src/board/store.ts";
import type { Share, Standing } from "../src/board/tasks.ts";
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
async function servedTasks(opts: { keys?: boolean } = {}) {
	let now = START;
	const signers = new Map([...ROSTER, "user", "system"].map((id) => [id, Signer.generate()]));
	const board = new LocalBoard(mkdtempSync(join(tmpdir(), "swarm-tasks-")), ROSTER, () => now);
	// An agent outside the run, and the posts that did not reach it.
	const tester = Signer.generate();
	const missed = new Map<number, string>();
	const keyOf = (id: string) => (id === "tester" ? tester.pubkey : undefined);
	const nameOf = (key: string) => (key === tester.pubkey ? "tester" : undefined);
	board.outside = { names: () => ["tester"], keyOf, nameOf };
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
			now: () => now,
			standing: (id) => stand.get(id),
			outside: { keyOf, missedBy: (seq) => missed.get(seq) },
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
		fromTester(kind: PostKind, text: string, ref?: number) {
			now += 1000;
			const post = { kind, text, to: [], ...(ref ? { ref } : {}), created_at: now / 1000 };
			const idOf = (seq: number) => board.entries.find((e) => e.seq === seq)?.nostr?.id;
			return board.take("tester", tester.sign(postTemplate(post, () => undefined, idOf)), ["coordinator"]);
		},
		/** The brief `seq` did not reach it, and the run says so on the board. */
		miss(seq: number, why: string) {
			missed.set(seq, why);
			board.postSync("system", { kind: "system", ref: seq, text: `#${seq} did not reach @tester: ${why}` });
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

			// The end of the run ends what it still has.
			const open = s.brief(["tester"], "One more");
			await s.files.end(true);
			expect(await s.why(open)).toBe("the run ended with no result from @tester");
			expect(s.asked.flat().map((share) => share.id)).not.toContain("tester");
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
