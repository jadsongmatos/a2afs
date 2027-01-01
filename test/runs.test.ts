// /swarm runs (src/runs/, src/ui/runs.ts): the runs up on this host and the agents of other computers,
// read from the files each run serves, with no Pi. The runs here are a board and its files on a socket;
// a tap in front of each notes what was asked of it.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { swarmFiles } from "../src/board/files.ts";
import { type BoardDraft, LocalBoard } from "../src/board/store.ts";
import { memberCard } from "../src/card.ts";
import { type Fcall, frameSize, OREAD, unpack } from "../src/ninep/fcall.ts";
import { Server } from "../src/ninep/server.ts";
import { type FinishedRun, FinishedRuns, leftover, NEWEST } from "../src/runs/finished.ts";
import { allRuns, RunsFeed } from "../src/runs/session.ts";
import { type Agent, LATEST, type Run, RunsWatch, startOf, type Timing } from "../src/runs/watch.ts";
import type { MemberState, MemberView } from "../src/types.ts";
import type { RenderKit } from "../src/ui/format.ts";
import { plainKit, plainTheme } from "../src/ui/plain.ts";
import { type RunsNow, RunsView, runsText } from "../src/ui/runs.ts";
import { type Host, newHost, until } from "./helpers/run.ts";

const undo: (() => unknown)[] = [];
afterEach(async () => {
	for (const f of undo.splice(0).reverse()) await f();
});

function host(): Host {
	const h = newHost();
	undo.push(() => h.remove());
	return h;
}

function socketFolder(): string {
	const dir = mkdtempSync(join(tmpdir(), "swarm-runs-"));
	undo.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Passes everything between the clients of `path` and the server at `inner`, and notes what they asked. */
async function tap(path: string, inner: string) {
	const asked: Fcall[] = [];
	const open = new Set<Socket>();
	let count = 0;
	let hung = false;
	let last: RegExp | undefined;
	const server = createServer((from) => {
		count++;
		open.add(from);
		const to = createConnection(inner);
		let buf = Buffer.alloc(0);
		from.on("data", (b: Buffer) => {
			buf = Buffer.concat([buf, b]);
			for (let n = frameSize(buf); n !== undefined && buf.length >= n; n = frameSize(buf)) {
				asked.push(unpack(Buffer.from(buf.subarray(0, n))));
				buf = buf.subarray(n);
			}
			if (!hung) to.write(b);
		});
		to.on("data", (b: Buffer) => {
			from.write(b);
			if (last?.test(b.toString("latin1"))) hung = true;
		});
		for (const [a, b] of [
			[from, to],
			[to, from],
		] as const) {
			a.on("close", () => {
				open.delete(from);
				b.destroy();
			});
			a.on("error", () => {});
		}
	});
	await new Promise<void>((r) => server.listen(path, r));
	return {
		asked,
		open,
		get count() {
			return count;
		},
		/** From now on it takes requests and answers none, until `false`. */
		hang(yes = true) {
			hung = yes;
		},
		/** It answers nothing more once an answer has this in it. */
		cutAfter(text: RegExp) {
			last = text;
		},
		async close() {
			for (const s of open) s.destroy();
			await new Promise((r) => server.close(r));
		},
	};
}

const view = (id: string, role: MemberView["role"], brief: string): MemberView => ({
	id,
	role,
	state: "waiting",
	activity: "Waiting for a mention",
	workspace: { kind: "none" },
	brief,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
	contextTokens: 0,
	readCursor: 0,
	wakes: 0,
	toolErrors: 0,
});

/** A run that has only its files, in the registry of `h`. */
async function upRun(h: Host, id: string, goal: string, others = ["worker-1", "verifier"], project?: string) {
	const folder = socketFolder();
	const inner = join(folder, "inner");
	const path = join(folder, "swarm");
	const addr = `unix!${path}`;
	const ids = ["coordinator", ...others];
	const views = ids.map((x) => {
		const role = x === "coordinator" || x === "verifier" ? x : "worker";
		return view(x, role, `the brief of ${x}`);
	});
	const board = new LocalBoard(join(folder, "board"), ids);
	const files = swarmFiles({
		board,
		handle: () => {
			throw new Error("nothing is asked of the board here");
		},
		goal,
		views: () => views,
		card: () => undefined,
		tasks: {
			run: id,
			lead: "coordinator",
			now: Date.now,
			standing: () => ({ told: 1000, busy: true, activity: "at work" }),
			delivered: async () => ({ artifacts: [], left: [] }),
		},
	});
	const server = new Server({ owner: "swarm", attach: (u, a) => files.attach(u, a) });
	await server.announce(`unix!${inner}`);
	const wire = await tap(path, inner);
	const cards = () => views.map((v) => ({ id: v.id, card: memberCard(v, { version: "0.1.0", addr }) }));
	await h.registry.register(id, cards(), project);
	let ended = false;
	const run = {
		id,
		board,
		wire,
		addr,
		member: (who: string) => views.find((v) => v.id === who)!,
		set(who: string, state: MemberState, activity: string, costUsd = 0) {
			const v = run.member(who);
			Object.assign(v, { state, activity, usage: { ...v.usage, costUsd } });
		},
		post: (from: string, draft: BoardDraft) => board.postSync(from, draft).seq,
		brief: (to: string, text: string) => board.postSync("coordinator", { to: [to], kind: "brief", text }).seq,
		result: (from: string, ref: number, text: string) =>
			board.postSync(from, { to: ["coordinator"], kind: "result", ref, text }).seq,
		async join(who: string) {
			views.push(view(who, "worker", `the brief of ${who}`));
			await h.registry.register(id, cards(), project);
		},
		/** End as a run does: its files first, then the registry, then its server. */
		async end() {
			if (ended) return;
			await files.end();
			// The ends of the files that wait are on their way.
			await new Promise((r) => setTimeout(r, 20));
			await h.registry.unregister(id);
			await run.cut();
		},
		/** Stop answering, all at once, with nothing said. */
		async cut() {
			if (ended) return;
			ended = true;
			await server.close();
			await wire.close();
		},
	};
	undo.push(() => run.end());
	return run;
}

/** Something that takes connections and never says a word, in the registry as a run. */
async function hungRun(h: Host, id: string) {
	const path = join(socketFolder(), "swarm");
	const open = new Set<Socket>();
	const server = createServer((s) => {
		open.add(s);
		// What it reads and leaves unanswered: without this, it would not see the other side close either.
		s.resume();
		s.on("close", () => open.delete(s));
		s.on("error", () => {});
	});
	await new Promise<void>((r) => server.listen(path, r));
	const card = memberCard(
		{ id: "coordinator", role: "coordinator", brief: "" },
		{ version: "0", addr: `unix!${path}` },
	);
	await h.registry.register(id, [{ id: "coordinator", card }]);
	undo.push(async () => {
		for (const s of open) s.destroy();
		await new Promise((r) => server.close(r));
	});
	return { open };
}

/** Agents of a computer `sys`: a folder with their cards and statuses alone, as remote/import.ts serves it. */
async function computer(h: Host, sys: string, agents: string[]) {
	const folder = socketFolder();
	const inner = join(folder, "inner");
	const path = join(folder, "swarm");
	const addr = `unix!${path}`;
	const views = agents.map((id) => view(id, "verifier", `checks things on ${sys}`));
	const broken = new Set<string>();
	const files = swarmFiles({
		board: new LocalBoard(join(folder, "board"), agents),
		handle: () => {
			throw new Error("nothing is asked of the board here");
		},
		goal: "",
		views: () => views,
		card: () => undefined,
		status: async (id) => {
			if (broken.has(id)) throw new Error(`${sys} does not know ${id} any more`);
			return `agent=${id} role=verifier state=working cursor=0 wakes=0 errors=0 tokens=10 cost=0.0100 activity="at ${sys}"\n`;
		},
	});
	const server = new Server({ owner: "swarm", attach: (u, a) => files.attach(u, a) });
	await server.announce(`unix!${inner}`);
	const wire = await tap(path, inner);
	await h.registry.publish(
		sys,
		views.map((v) => ({ id: v.id, card: memberCard(v, { version: "0.1.0", addr }) })),
	);
	undo.push(async () => {
		await server.close();
		await wire.close();
	});
	return { wire, broken };
}

/** Quick enough for a test. */
const QUICK: Partial<Timing> = { limit: 300, farLimit: 600, again: 30, farAgain: 30, retry: 50, look: 30, linger: 300 };

function watch(h: Host, timing: Partial<Timing> = {}) {
	/** Each reason a run was shown as not answering, as a screen drawn at each change has it. */
	const downs = new Set<string>();
	const w = new RunsWatch(
		h.registry,
		() => {
			for (const r of w.runs) if (r.down) downs.add(r.down);
		},
		{ ...QUICK, ...timing },
	);
	undo.push(() => w.close());
	return { w, downs, run: (id: string) => w.runs.find((r) => r.id === id) };
}

const SITE = "site-20261223-101500-ab12";
const DOCS = "docs-20261223-094200-9f31";

describe("the runs that are up", () => {
	it("knows when a run started by its id", () => {
		expect(startOf(SITE)).toBe(Date.UTC(2026, 11, 23, 10, 15, 0));
		for (const id of ["swarmfs-Xy12ab", "site-20261399-101500-ab12", "site-20261223-101500"])
			expect(startOf(id)).toBeUndefined();
	});

	it("has every run of this host and the agents of another computer, and none waits for one that hangs", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site\nin plain HTML");
		const docs = await upRun(h, DOCS, "Document the registry", ["worker-1"]);
		await hungRun(h, "stuck-20261223-110000-0000");
		await computer(h, "lab", ["tester", "checker"]);
		const n = site.brief("worker-1", "Write the front page.\nIts title is the project's name.");
		site.result("verifier", site.brief("verifier", "Check it"), "It reads well");
		site.set("worker-1", "tool", "bash npm test", 0.25);
		site.set("coordinator", "working", "thinking", 0.1);
		const { w, run } = watch(h, { limit: 1500 });
		// The two that answer are there long before the third has run out of time.
		const before = Date.now();
		await until(() => run(SITE)?.read && run(DOCS)?.read && w.computers[0]?.agents.every((a) => a.standing));
		expect(Date.now() - before).toBeLessThan(1200);
		// Newest first.
		expect(w.runs.map((r) => r.id)).toEqual(["stuck-20261223-110000-0000", SITE, DOCS]);
		expect(run(SITE)).toMatchObject({
			goal: "Rewrite the site\nin plain HTML",
			startedAt: startOf(SITE),
			pid: process.pid,
			posts: 3,
			tasks: [
				{ n, agents: ["worker-1"], from: "coordinator", state: "working", subject: "Write the front page." },
				{ n: n + 1, agents: ["verifier"], from: "coordinator", state: "completed", subject: "Check it" },
			],
		});
		expect(run(SITE)!.agents.map((a) => [a.id, a.role, a.about, a.standing?.state, a.standing?.cost])).toEqual([
			["coordinator", "coordinator", "the brief of coordinator", "working", 0.1],
			["worker-1", "worker", "the brief of worker-1", "tool", 0.25],
			["verifier", "verifier", "the brief of verifier", "waiting", 0],
		]);
		expect(run(SITE)!.agents[1]!.standing!.activity).toBe("bash npm test");
		expect(run(DOCS)!.agents.map((a) => a.id)).toEqual(["coordinator", "worker-1"]);
		expect(docs.wire.count).toBe(1);
		// An agent of another computer is one more agent: the same card and the same status.
		expect(w.computers).toMatchObject([
			{
				name: "lab",
				agents: [
					{ id: "tester", role: "verifier", standing: { state: "working", activity: "at lab" } },
					{ id: "checker", role: "verifier", standing: { state: "working", activity: "at lab" } },
				],
			},
		]);
		await w.tried();
		expect(run("stuck-20261223-110000-0000")).toMatchObject({ read: false, down: "no answer in 1.5 seconds" });
		expect(run(SITE)!.down).toBeUndefined();
	});

	it("knows the project of each run that the registry has one for, and keeps it as an agent joins", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site", ["worker-1"], "/home/me/my  site");
		await upRun(h, DOCS, "Document the registry", ["worker-1"]);
		const { w, run } = watch(h);
		await w.tried();
		const folders = () => w.runs.map((r) => [r.id, r.folder]);
		// It is for the user's screen, in one line.
		const found = [
			[SITE, "/home/me/my site"],
			[DOCS, undefined],
		];
		expect(folders()).toEqual(found);
		await site.join("tester");
		await until(() => run(SITE)!.agents.length === 3);
		expect(folders()).toEqual(found);
	});

	it("shows a post, a task that completes and a new member without being asked again", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site");
		// A look at the statuses is a long way off: only the files that wait can say this in time.
		const { w, run } = watch(h, { again: 60_000, look: 60_000 });
		await until(() => run(SITE)?.read);
		w.open(SITE);
		const reads = () => site.wire.asked.filter((f) => f.type === "Topen").length;
		await until(() => site.wire.asked.at(-1)?.type === "Tread");
		const quiet = reads();
		await new Promise((r) => setTimeout(r, 100));
		expect(reads()).toBe(quiet);

		const n = site.brief("worker-1", "Write the front page.\nIts title is the project's name.");
		await until(() => run(SITE)!.tasks[0]?.state === "working");
		expect(run(SITE)!.posts).toBe(1);
		expect(run(SITE)!.texts.get(n)).toMatchObject({
			from: "coordinator",
			to: ["worker-1"],
			kind: "brief",
			text: "Write the front page.\nIts title is the project's name.",
		});
		site.set("worker-1", "waiting", "Waiting for a mention", 0.5);
		const seq = site.result("worker-1", n, "It is in index.html");
		await until(() => run(SITE)!.tasks[0]?.state === "completed");
		await until(() => run(SITE)!.texts.get(seq)?.text === "It is in index.html");
		// Whoever posts is likely to have changed state: its status is read again then, not a minute later.
		await until(() => run(SITE)!.agents[1]!.standing?.cost === 0.5);
	});

	it("follows a member's status, which no file waits for, and one that joins", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site");
		const { run } = watch(h);
		await until(() => run(SITE)?.agents[1]?.standing?.state === "waiting");
		site.set("worker-1", "tool", "bash npm test");
		await until(() => run(SITE)!.agents[1]!.standing!.activity === "bash npm test");
		const one = run(SITE)!.agents[1];
		await site.join("worker-2");
		await until(() => run(SITE)!.agents.find((a) => a.id === "worker-2")?.standing);
		// The rest keep what is known of them.
		expect(run(SITE)!.agents[1]).toBe(one);
	});

	it("says that a run has ended as soon as its files do, and drops it after a while", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site");
		const { run } = watch(h, { again: 60_000 });
		await until(() => run(SITE)?.read);
		site.brief("worker-1", "Write the front page");
		await until(() => run(SITE)!.tasks.length);
		const kept = run(SITE)!;
		// It closes its files as soon as it has ended them, before anything more can be read there.
		site.wire.cutAfter(/\d+ state canceled\n/);
		await site.end();
		await until(() => kept.endedAt);
		expect(run(SITE)).toBe(kept);
		expect(kept).toMatchObject({ posts: 1, down: undefined, tasks: [{ n: 1, state: "canceled" }] });
		expect(kept.agents.map((a) => a.down)).toEqual([undefined, undefined, undefined]);
		await until(() => !run(SITE));
	});

	it("takes a run that closes its connection as it leaves the registry for one that ended, not one that fails", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site");
		const { run, downs } = watch(h, { look: 60_000 });
		await until(() => run(SITE)?.read);
		await h.registry.unregister(SITE);
		await site.cut();
		await until(() => run(SITE)!.endedAt);
		expect([...downs]).toEqual([]);
	});

	it("shows a run that stops answering as such, and asks it again until it does", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site");
		const docs = await upRun(h, DOCS, "Document the registry");
		const { run } = watch(h);
		await until(() => run(SITE)?.read && run(DOCS)?.read);
		site.wire.hang();
		await until(() => run(SITE)!.down === "no answer in 0.3 seconds");
		// What it said last is still there, and the other run goes on.
		expect(run(SITE)).toMatchObject({ read: true, goal: "Rewrite the site" });
		expect(run(SITE)!.agents.every((a) => a.standing && !a.down)).toBe(true);
		docs.post("worker-1", { text: "still here" });
		await until(() => run(DOCS)!.posts === 1);
		expect(run(DOCS)!.down).toBeUndefined();
		site.wire.hang(false);
		await until(() => !run(SITE)!.down);
	});

	it("drops a run whose process is gone, and the agents of a computer that is", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site");
		const lab = await computer(h, "lab", ["tester", "checker"]);
		const { w, run } = watch(h);
		await until(() => run(SITE)?.read && w.computers[0]?.agents.every((a) => a.standing));
		// One agent that its computer does not have any more says so for itself.
		lab.broken.add("checker");
		await until(() => w.computers[0]!.agents[1]!.down === "lab does not know checker any more");
		expect(w.computers[0]!.agents[0]!.down).toBeUndefined();
		await h.registry.publish("lab", []);
		await until(() => !w.computers.length);
		await until(() => !lab.wire.open.size);
		// Its files never said that it ended: the registry stops listing it.
		await site.cut();
		await until(() => run(SITE)!.down);
		expect(["it closed the connection", "nothing answers at its address"]).toContain(run(SITE)!.down);
		await h.registry.unregister(SITE);
		await until(() => run(SITE)?.endedAt);
		expect(run(SITE)!.down).toBeUndefined();
		await until(() => !run(SITE));
	});

	it("only reads, as a user who may do nothing else", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site");
		const lab = await computer(h, "lab", ["tester"]);
		const { w, run } = watch(h);
		await until(() => run(SITE)?.read && w.computers[0]?.agents[0]?.standing);
		w.open(SITE);
		site.brief("worker-1", "Write the front page");
		await until(() => run(SITE)!.texts.size);
		w.open(undefined);
		expect(run(SITE)!.texts.size).toBe(0);
		await w.close();
		for (const { asked } of [site.wire, lab.wire]) {
			expect(new Set(asked.map((f) => f.type))).toEqual(
				new Set([
					"Tversion",
					"Tattach",
					"Twalk",
					"Topen",
					"Tread",
					"Tclunk",
					...(asked === site.wire.asked ? ["Tstat"] : []),
				]),
			);
			expect(asked.flatMap((f) => (f.type === "Tattach" ? [f.uname] : []))).toEqual(["none"]);
			expect(asked.every((f) => f.type !== "Topen" || f.mode === OREAD)).toBe(true);
		}
		expect(site.board.cursors.get("worker-1")).toBe(0);
	});

	it("leaves no connection and nothing waiting once it is closed, whatever each run was doing", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site");
		const docs = await upRun(h, DOCS, "Document the registry");
		const stuck = await hungRun(h, "stuck-20261223-110000-0000");
		const lab = await computer(h, "lab", ["tester"]);
		// Everything but the end would take a minute or more.
		const { w, run } = watch(h, { limit: 60_000, farLimit: 60_000, again: 60_000, farAgain: 60_000, retry: 60_000 });
		await until(() => run(SITE)?.read && run(DOCS)?.read && w.computers[0]?.agents[0]?.standing && stuck.open.size);
		docs.wire.hang();
		w.open(DOCS);
		const before = Date.now();
		await w.close();
		expect(Date.now() - before).toBeLessThan(1000);
		await until(() => !(site.wire.open.size + docs.wire.open.size + stuck.open.size + lab.wire.open.size));
		expect(w.runs).toEqual([]);
	});

	it("takes the characters that move a cursor out of what other runs say", async () => {
		const h = host();
		const bad = "\u001b[2J\u009b31mred\u202e\u0007";
		const site = await upRun(h, SITE, `Goal ${bad}\nsecond line`);
		const n = site.brief("worker-1", `Brief ${bad}\nmore`);
		site.set("worker-1", "tool", `bash ${bad}`);
		const { w, run } = watch(h);
		w.open(SITE);
		await until(() => run(SITE)?.read);
		const all = JSON.stringify({ ...run(SITE), texts: [...run(SITE)!.texts.values()] });
		expect(run(SITE)!.goal).toBe("Goal [2J31mred\nsecond line");
		expect(run(SITE)!.texts.get(n)!.text).toBe("Brief [2J31mred\nmore");
		expect(run(SITE)!.agents[1]!.standing!.activity).toBe("bash [2J31mred");
		expect(run(SITE)!.tasks[0]!.subject).toBe("Brief [2J31mred");
		expect(all).not.toMatch(/\\u00(?!0a)|[\u0080-\u009f\u202a-\u202e]/);
	});
});

/** A project folder, with the runs that it has had. */
function project() {
	const dir = mkdtempSync(join(tmpdir(), "swarm-runs-project-"));
	undo.push(() => rmSync(dir, { recursive: true, force: true }));
	const folder = (id: string) => join(dir, ".pi", "swarms", id);
	const put = (id: string, name: string, data: unknown) => {
		mkdirSync(folder(id), { recursive: true });
		writeFileSync(join(folder(id), name), typeof data === "string" ? data : JSON.stringify(data));
	};
	return {
		dir,
		folder,
		put,
		/** A run's folder with its results, as the controller leaves it. */
		run(id: string, results: Record<string, unknown> = {}) {
			const startedAt = new Date(startOf(id)!).toISOString();
			const members = ["coordinator", "worker-1", "monitor"].map((who) => ({ id: who }));
			put(id, "plan.json", { goal: `the goal of ${id}`, members });
			put(id, "members.json", [{ id: "worker-1", role: "worker" }]);
			put(id, "board.jsonl", "");
			put(id, "results.json", {
				runId: id,
				goal: `the goal of ${id}`,
				outcome: "done",
				summary: "All is there.\n\nSee index.html.",
				startedAt,
				endedAt: new Date(startOf(id)! + 520_000).toISOString(),
				members: { "worker-1": { costUsd: 0.2, posts: 3 }, coordinator: { costUsd: 0.1, posts: 1 } },
				totals: { costUsd: 0.3 },
				posts: 9,
				...results,
			});
		},
		/** Make its files look untouched for `ms`. */
		age(id: string, ms: number, names = ["plan.json", "members.json", "board.jsonl"]) {
			const at = (Date.now() - ms) / 1000;
			for (const n of names) utimesSync(join(folder(id), n), at, at);
		},
	};
}

describe("the finished runs of a project", () => {
	const id = (day: number, n = "0000") => `site-202612${String(day).padStart(2, "0")}-101500-${n}`;
	const none = new Set<string>();

	it("are there with how each one ended, the newest first", async () => {
		const p = project();
		p.run(id(1));
		p.run(id(2), {
			summary: "Stopped: the budget is spent.",
			outcome: "stopped",
			cannotGoOn: { reason: "the budget is\nspent" },
		});
		p.run(id(3), { summary: "Time limit reached", outcome: "stopped" });
		p.run(id(4), { summary: "git worktree add failed", outcome: "failed" });
		p.run(id(5), { earlyFinish: { blocker: "no access to the host" } });
		// Not runs: the folder has files of its own, and may have a folder of the user's.
		p.put("notes", "results.json", {});
		writeFileSync(join(p.dir, ".pi", "swarms", ".gitignore"), "*\n");
		const f = new FinishedRuns(p.dir);
		await f.look(none);
		expect(f.list.map((r) => [r.id, r.outcome, r.why])).toEqual([
			[id(5), "finished early", "no access to the host"],
			[id(4), "failed", "git worktree add failed"],
			[id(3), "stopped", "Time limit reached"],
			[id(2), "stopped", "the budget is spent"],
			[id(1), "done", undefined],
		]);
		expect(f.list.at(-1)).toEqual({
			id: id(1),
			dir: p.folder(id(1)),
			goal: `the goal of ${id(1)}`,
			outcome: "done",
			summary: "All is there.\n\nSee index.html.",
			startedAt: startOf(id(1)),
			endedAt: startOf(id(1))! + 520_000,
			cost: 0.3,
			posts: 9,
			members: [
				{ id: "coordinator", cost: 0.1, posts: 1 },
				{ id: "worker-1", cost: 0.2, posts: 3 },
			],
		});
		// Read once, and again when its file is new.
		const had = f.list.at(-1);
		await f.look(none);
		expect(f.list.at(-1)).toBe(had);
		p.run(id(1), { totals: { costUsd: 0.35 } });
		await f.look(none);
		expect(f.list.at(-1)!.cost).toBe(0.35);
	});

	it("count a run with no results as cut off only when it is not up and its files have lain still", async () => {
		const p = project();
		for (const day of [1, 2, 3]) {
			p.run(id(day));
			rmSync(join(p.folder(id(day)), "results.json"));
		}
		// The first was cut off yesterday, the second is up, the third is starting or ending now.
		p.age(id(1), 86_400_000);
		p.age(id(2), 86_400_000);
		const f = new FinishedRuns(p.dir);
		// A change of a task is a sign of life too.
		mkdirSync(join(p.folder(id(1)), "tasks"));
		p.put(id(1), "tasks/ndb", "");
		await f.look(new Set([id(2)]));
		expect(f.list).toEqual([]);
		p.age(id(1), 86_400_000, ["tasks/ndb"]);
		await f.look(new Set([id(2)]));
		expect(f.list).toMatchObject([
			{
				id: id(1),
				outcome: "cut off",
				goal: `the goal of ${id(1)}`,
				members: [{ id: "coordinator" }, { id: "worker-1" }],
			},
		]);
		expect(f.list[0]!.cost).toBeUndefined();
		// Results that are being written when they are read: half a file is no news of a run.
		const outcomes = async () => {
			await f.look(new Set([id(2)]));
			return f.list.map((r) => [r.id, r.outcome]);
		};
		p.put(id(3), "results.json", '{"goal": "the go');
		expect(await outcomes()).toEqual([[id(1), "cut off"]]);
		p.run(id(3));
		const both = [
			[id(3), "done"],
			[id(1), "cut off"],
		];
		expect(await outcomes()).toEqual(both);
		// They are written again with the coordinator's last cost: until then, they are as they were.
		p.put(id(3), "results.json", "");
		expect(await outcomes()).toEqual(both);
	});

	it("are only counted from the fiftieth on, and none is no trouble", async () => {
		const p = project();
		const f = new FinishedRuns(p.dir);
		await f.look(none);
		expect([f.list, f.older, f.problem]).toEqual([[], 0, undefined]);
		for (let i = 0; i < NEWEST + 2; i++) p.run(id(1, i.toString(16).padStart(4, "0")));
		await f.look(none);
		expect([f.list.length, f.older]).toEqual([NEWEST, 2]);
		writeFileSync(join(p.dir, "file"), "");
		const g = new FinishedRuns(join(p.dir, "file"));
		await g.look(none);
		expect(g.problem).toMatch(/ENOTDIR/);
	});

	it("leave their members' roles and their last posts, and whatever else a file holds is not shown", async () => {
		const p = project();
		p.run(id(1), {
			goal: "Goal \u001b[2J\u009bx",
			summary: 7,
			members: { "bad\u001b\nname": null },
			totals: "none",
			posts: "9",
			endedAt: "soon",
		});
		const f = new FinishedRuns(p.dir);
		await f.look(none);
		expect(f.list).toEqual([
			{
				id: id(1),
				dir: p.folder(id(1)),
				goal: "Goal [2Jx",
				outcome: "done",
				startedAt: startOf(id(1)),
				members: [{ id: "bad name" }],
			},
		]);
		const board = join(p.folder(id(1)), "board.jsonl");
		const line = (seq: number, more = {}) =>
			`${JSON.stringify({ seq, ts: 1000 * seq, from: "worker-1", to: ["coordinator"], kind: "result", text: `post ${seq}`, nostr: {}, ...more })}\n`;
		for (let i = 1; i <= LATEST + 5; i++) appendFileSync(board, line(i));
		const to = ["coordinator", "ver\u001bifier"];
		appendFileSync(board, line(99, { ref: 3, text: "last\u001b[2J\nline", to, told: [to[1]] }));
		const left = await leftover(p.folder(id(1)));
		expect([left.tasks, left.briefs]).toEqual([undefined, new Map()]);
		expect([...left.roles]).toEqual([["worker-1", "worker"]]);
		expect(left.posts).toHaveLength(LATEST);
		expect(left.posts.at(-1)).toEqual({
			seq: 99,
			ts: 99_000,
			from: "worker-1",
			to: ["coordinator", "verifier"],
			told: ["verifier"],
			kind: "result",
			text: "last[2J\nline",
			ref: 3,
		});
		// A half line, as a killed process leaves it, and a folder with nothing in it.
		appendFileSync(board, '{"seq": 100, "ts"');
		expect((await leftover(p.folder(id(1)))).posts.at(-1)!.seq).toBe(99);
		expect(await leftover(join(p.dir, "nowhere"))).toEqual({ roles: new Map(), posts: [], briefs: new Map() });
		// Nor is it a trouble that what has their name is no file.
		for (const f of ["board.jsonl", "tasks/ndb"]) mkdirSync(join(p.dir, "odd", f), { recursive: true });
		expect(await leftover(join(p.dir, "odd"))).toMatchObject({ posts: [], briefs: new Map() });
	});

	it("leave their tasks, with the posts that asked for them, however long ago that was", async () => {
		const p = project();
		p.run(id(1));
		const board = join(p.folder(id(1)), "board.jsonl");
		const post = (seq: number, kind: string, text: string) =>
			`${JSON.stringify({ seq, ts: 1000 * seq, from: "coordinator", to: ["worker-1"], kind, text })}\n`;
		appendFileSync(board, post(1, "brief", "Write it.\n\nAll\u001b[2J of it."));
		for (let i = 2; i <= LATEST + 5; i++) appendFileSync(board, post(i, "message", "go on"));
		mkdirSync(join(p.folder(id(1)), "tasks"));
		p.put(
			id(1),
			"tasks/ndb",
			'task=1 agent=worker-1 from=coordinator state=completed since=2026-12-01T10:20:00.000Z subject="Write\u001b[2J it"\n\nno task\n\ntask=900 agent=worker-2 state=canceled why="the run ended"\n',
		);
		const { tasks, briefs, posts } = await leftover(p.folder(id(1)));
		expect(tasks).toEqual([
			{
				...{ n: 1, agents: ["worker-1"], from: "coordinator", state: "completed", subject: "Write[2J it" },
				since: Date.parse("2026-12-01T10:20:00Z"),
			},
			{ n: 900, agents: ["worker-2"], from: "", state: "canceled", subject: "", why: "the run ended" },
		]);
		expect([...briefs].map(([n, e]) => [n, e.text])).toEqual([[1, "Write it.\n\nAll[2J of it."]]);
		expect([posts.length, posts[0]!.seq]).toEqual([LATEST, 6]);
	});
});

/** A time of the day the pictures below are of, on this computer's clock. */
const at = (h: number, m: number, s = 0, day = 23) => new Date(2026, 11, day, h, m, s).getTime();

const agentOf = (id: string, role: string, state: string, activity: string, cost: number, tokens = 12_000): Agent => ({
	id,
	role,
	about: `What ${id} is asked for`,
	standing: { state, activity, cost, tokens, lastPost: 4 },
});

/** Two runs up, in a project each, and one that hangs and whose project is not known, two agents of another computer, and three finished runs. */
function picture(): RunsNow & { runs: Run[]; finished: FinishedRun[] } {
	const post = (
		seq: number,
		from: string,
		to: string[],
		text: string,
		kind: "brief" | "system" | "result" = "result",
		told: string[] = [],
	) => [seq, { seq, ts: at(10, 15, seq), from, to, told, kind, text }] as const;
	const up = { texts: new Map(), read: true };
	const over = { dir: "/project/.pi/swarms/x", members: [], startedAt: at(8, 15) };
	return {
		now: at(10, 27, 3),
		project: "/home/me/site",
		runs: [
			{
				...up,
				id: SITE,
				folder: "/home/me/site",
				pid: 1,
				startedAt: at(10, 15),
				goal: "Rewrite the site in plain HTML, with no script, and keep every address it has now as it is",
				agents: [
					agentOf("coordinator", "coordinator", "waiting", "this session · parked until you or an @mention", 0.1),
					agentOf(
						"worker-1",
						"worker",
						"tool",
						"bash npm test -- --run test/pages.test.ts test/links.test.ts",
						0.25,
						34_000,
					),
					agentOf("verifier", "verifier", "waiting", "Waiting for a mention", 0, 3000),
				],
				tasks: [
					{
						n: 1,
						agents: ["worker-1"],
						from: "coordinator",
						state: "working",
						since: at(10, 16),
						subject: "Write the front page",
					},
					{
						n: 2,
						agents: ["verifier"],
						from: "coordinator",
						state: "completed",
						since: at(10, 20),
						subject: "Check the pages",
					},
				],
				posts: 5,
				texts: new Map([
					post(1, "coordinator", ["worker-1"], "Write the front page.\n\nIts title is the `project`'s name.", "brief"),
					// The one that it tells who writes them is not whom it asks.
					post(2, "coordinator", ["verifier", "worker-1"], "Check the pages", "brief", ["worker-1"]),
					post(3, "system", [], "started 2 members", "system"),
					post(4, "verifier", ["coordinator"], "The pages are fine"),
					post(5, "worker-1", [], "The front page is in index.html:\n\n- its title\n- three links\n- no script"),
				]),
			},
			{
				...up,
				id: DOCS,
				folder: "/home/me/docs",
				pid: 4711,
				startedAt: at(9, 42),
				goal: "Document the registry",
				agents: [agentOf("coordinator", "coordinator", "working", "thinking", 0.2)],
				tasks: [],
				posts: 31,
			},
			{
				...up,
				id: "a-plan-with-a-long-name-20261223-090000-0000",
				startedAt: at(9, 0),
				goal: "",
				agents: [{ id: "coordinator", role: "coordinator", about: "" }],
				tasks: [],
				posts: 0,
				read: false,
				down: "no answer in 5 seconds",
			},
		],
		computers: [
			{
				name: "lab",
				agents: [
					agentOf("tester", "verifier", "working", "opening a page on the phone", 0.3),
					{ id: "checker", role: "worker", about: "What checker is asked for", down: "lab does not know checker" },
				],
			},
		],
		finished: [
			{
				...over,
				id: "site-20261223-081500-77aa",
				goal: "Rewrite the site",
				outcome: "done",
				summary: "The site is in plain HTML.",
				endedAt: at(8, 23, 40),
				cost: 0.31,
				posts: 14,
				members: [
					{ id: "coordinator", cost: 0.11, posts: 5 },
					{ id: "worker-1", cost: 0.2, posts: 9 },
				],
			},
			{
				...over,
				id: "site-20261222-181000-77ab",
				goal: "Rewrite the site",
				outcome: "stopped",
				why: "the budget is spent",
				startedAt: at(18, 10, 0, 22),
				endedAt: at(18, 13, 2, 22),
				cost: 0.02,
				posts: 4,
			},
		],
		older: 0,
	};
}

const COLORS = { accent: 34, error: 31, warning: 33, success: 32, dim: 2 } as Record<string, number>;
const ansiKit: RenderKit = {
	...plainKit,
	theme: { fg: (c, s) => `\x1b[${COLORS[c] ?? 90}m${s}\x1b[39m`, bold: (s) => `\x1b[1m${s}\x1b[22m` },
};
const plain = (lines: string[]) =>
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the codes that color text.
	lines.map((l) => l.replace(/\x1b\[[\d;]*m/g, "").trimEnd());

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";

function screen(now: RunsNow = picture()) {
	const v = new RunsView(now, 1);
	return {
		v,
		lines: (width = 80, rows = 24, kit = plainKit) => plain(v.render(kit, width, rows)),
		keys: (...keys: string[]) => keys.map((k) => v.handleInput(k)).at(-1),
		/** The line the cursor is on. */
		cursor: (width = 80, rows = 24) => plain(v.render(plainKit, width, rows)).find((l) => l.startsWith(" >")) ?? "",
		update: (more: Partial<RunsNow>) => v.update({ ...now, ...more }),
	};
}

describe("the screen of the runs", () => {
	it("lists the runs up, the agents of other computers and the finished runs at 80 columns", () => {
		expect(screen().lines(80, 31)).toEqual([
			" Swarm runs · 3 up · 2 agents on other computers · 2 finished         read only",
			"─".repeat(80),
			" Up in this project · 1 run",
			" > ● site              12m 3s  1 working · 2 waiting   1 task open    $0.350",
			"     Rewrite the site in plain HTML, with no script, and keep every address it …",
			"",
			" Up in /home/me/docs · 1 run",
			"   ● docs              45m 3s  1 working               no tasks open  $0.200",
			"     Document the registry",
			"",
			" Up on this host, project not known · 1 run",
			"   ✕ a-plan-with-a-lo… 1h 27m  not answering: no answer in 5 seconds",
			"",
			" On lab · 2 agents",
			"   ● tester            verifier     working   opening a page on the phone",
			"     What tester is asked for",
			"   ✕ checker           worker       no status: lab does not know checker",
			"     What checker is asked for",
			"",
			" Finished in this project · 2 runs",
			"   ✓ site              08:23         8m 40s   $0.310  done",
			"     Rewrite the site",
			"   ■ site              Dec 22 18:13  3m 2s    $0.020  stopped: the budget is sp…",
			"     Rewrite the site",
			"",
			"",
			"",
			"",
			"─".repeat(80),
			` ${SITE} · this Pi's run: act in it with /swarm board (alt+s)`,
			" esc back · ↑↓ select · enter open",
		]);
	});

	it("shows one run up close at 80 columns: its members, its tasks and its latest posts", () => {
		const s = screen();
		expect(s.keys(ENTER)).toEqual({ type: "open", id: SITE });
		expect(s.lines(80, 24)).toEqual([
			" Swarm run site · 12m 3s · 5 posts · $0.350 · [follow: on]",
			"─".repeat(80),
			" Rewrite the site in plain HTML, with no script, and keep every address it has…",
			" Members · 1 working · 2 waiting",
			"   ○ coordinator   waiting    12k   $0.100  parked until you or an @mention",
			"   ◐ worker-1      tool       34k   $0.250  bash npm test -- --run test/pages.t…",
			"   ○ verifier      waiting   3.0k       $0  Waiting for a mention",
			" Tasks · 2 · 1 open",
			"   ●   #1  working        worker-1       Write the front page",
			"   ✓   #2  completed      verifier       Check the pages",
			" Posts · 5",
			"     #1  10:15  coordinator → worker-1 Write the front page.",
			"     #2  10:15  coordinator → verifier Check the pages",
			"     #3  10:15  system                 started 2 members",
			"     #4  10:15  verifier → coordinator The pages are fine",
			" >   #5  10:15  worker-1 → all         The front page is in index.html:",
			"─".repeat(80),
			" Message · #5 worker-1 → all · 10:15:05 · lines 1–3 of 5",
			"   The front page is in index.html:",
			"",
			"   - its title",
			"─".repeat(80),
			` ${SITE} · this Pi's run: act in it with /swarm board (alt+s)`,
			" esc back · tab members · ↑↓ select · enter expand · f follow",
		]);
	});

	it("fits every width and height, whatever is open, with colors and without", () => {
		for (const width of [160, 148, 120, 100, 80, 60, 40])
			for (const rows of [60, 42, 24, 12]) {
				const s = screen();
				const check = (what: string) => {
					const lines = s.v.render(ansiKit, width, rows);
					expect(lines, `${what} at ${width}x${rows}`).toHaveLength(rows);
					for (const line of lines) {
						expect(visibleWidth(line), `${what} at ${width}: ${line}`).toBeLessThanOrEqual(width);
						expect(line).not.toMatch(/[\r\n]/);
					}
				};
				check("the list");
				for (let i = 0; i < 6; i++) s.keys(DOWN);
				check("its end");
				s.keys(ENTER);
				for (const pane of ["how it ended", "members", "posts"]) {
					check(pane);
					s.keys(TAB);
				}
				s.keys(ESC, ...Array(6).fill(UP), ENTER);
				for (const pane of ["posts", "members", "tasks"]) {
					check(pane);
					s.keys(ENTER);
					check(`${pane}, one in full`);
					s.keys(ESC, TAB);
				}
			}
	});

	it("moves through the whole list, with the selected one on the screen and its section's title", () => {
		const s = screen();
		const seen = [s.cursor(80, 12)];
		for (let i = 0; i < 7; i++) {
			s.keys(DOWN);
			seen.push(s.cursor(80, 12));
		}
		expect(seen.map((l) => l.slice(5, 23).trim())).toEqual([
			"site",
			"docs",
			"a-plan-with-a-lo…",
			"tester",
			"checker",
			"site",
			"site",
			"site",
		]);
		expect(s.lines(80, 12).slice(2, 9)).toEqual([
			"     What checker is asked for",
			"",
			" Finished in this project · 2 runs",
			"   ✓ site              08:23         8m 40s   $0.310  done",
			"     Rewrite the site",
			" > ■ site              Dec 22 18:13  3m 2s    $0.020  stopped: the budget is sp…",
			"     Rewrite the site",
		]);
		s.keys(..."kkkkkkkkk");
		expect(s.lines(80, 12).slice(2, 4)).toEqual([
			" Up in this project · 1 run",
			" > ● site              12m 3s  1 working · 2 waiting   1 task open    $0.350",
		]);
	});

	it("says where each one can be acted on, and has no key that acts", () => {
		const s = screen();
		const where = () => s.lines(100, 24).at(-2);
		const found = [where()];
		for (let i = 0; i < 6; i++) {
			s.keys(DOWN);
			found.push(where());
		}
		expect(found).toEqual([
			` ${SITE} · this Pi's run: act in it with /swarm board (alt+s)`,
			` ${DOCS} · act in it from its own Pi, process 4711`,
			" a-plan-with-a-long-name-20261223-090000-0000 · act in it from its own Pi",
			" tester at lab · members of a run here can write to @tester · see /swarm hosts",
			" checker at lab · members of a run here can write to @checker · see /swarm hosts",
			" Its files are in .pi/swarms/site-20261223-081500-77aa/",
			" Its files are in .pi/swarms/site-20261222-181000-77ab/",
		]);
		// The keys that act on the board do nothing here, in the list or in a run.
		for (const open of [[], [UP, UP, UP, UP, UP, UP, ENTER]]) {
			s.keys(...open);
			const before = s.lines();
			for (const key of ["o", "n", "@", "p", "x", " ", "\x7f"]) expect(s.keys(key)).toBeUndefined();
			expect(s.lines()).toEqual(before);
		}
	});

	it("keeps the cursor on its run as others come and go", () => {
		const now = picture();
		const s = screen(now);
		s.keys(DOWN);
		expect(s.cursor()).toContain("docs");
		const [site, docs, ...rest] = now.runs;
		s.update({ runs: [{ ...docs!, id: "newer-20261223-102600-0001" }, site!, docs!, ...rest] });
		expect(s.lines().at(-2)).toContain(DOCS);
		// It ends, and its results are there: the cursor goes with it to the finished runs.
		const ended: FinishedRun = { ...now.finished[0]!, id: DOCS, outcome: "stopped" };
		s.update({ runs: [site!, docs!, ...rest], finished: [ended, ...now.finished] });
		expect(s.cursor(80, 30)).toContain("■ docs");
		expect(
			s
				.lines(80, 30)
				.join("\n")
				.match(/docs {3}/g),
		).toHaveLength(1);
		// It is gone altogether: the next one has its place.
		s.update({ runs: [site!] });
		expect(s.cursor(80, 30)).toMatch(/> . site .*\$0.020/);
		s.update({ runs: [], computers: [], finished: [] });
		expect(s.lines()).toContain(" Up on this host · none now: /swarm <goal> plans one");
		expect(s.lines()).toContain(" Finished in this project · none yet");
		expect(s.lines().at(-2)).toBe(" Nothing to read yet");
		expect(s.keys(ENTER)).toBeUndefined();
	});

	it("has the runs by project: this one's first, and the others' by their newest run", () => {
		const now = picture();
		const [site, docs] = now.runs as [Run, Run, Run];
		const run = (id: string, folder: string, more: Partial<Run> = {}): Run => ({ ...docs, id, folder, ...more });
		const s = screen(now);
		s.update({
			computers: [],
			finished: [],
			runs: [
				run("c-20261223-102000-0001", "/home/me/docs"),
				run("b-20261223-101900-0001", "/srv/b"),
				site,
				docs,
				run("a-20261223-090000-0001", "/home/me/site"),
			],
		});
		const heads = s.lines(80, 60).filter((l) => /^ Up|^ [ >] ● /.test(l));
		expect(heads.map((l) => l.replace(/ {2,}\d.*/, ""))).toEqual([
			" Up in this project · 2 runs",
			" > ● site",
			"   ● a",
			" Up in /home/me/docs · 2 runs",
			"   ● c",
			"   ● docs",
			" Up in /srv/b · 1 run",
			"   ● b",
		]);
		// One that has just ended is there still, and its project has none up.
		s.update({ runs: [site, { ...docs, endedAt: now.now - 3000 }], finished: [] });
		expect(s.lines(80, 60)).toContain(" Up in /home/me/docs · none now");
	});

	it("shows of a long folder the end, and in a run of another project where that is", () => {
		const now = picture();
		const folder = "/home/me/projects/of/the/whole/company/that/we/all/work/for/documentation-of-the-site";
		const runs = now.runs.map((r) => (r.id === DOCS ? { ...r, folder } : r));
		const s = screen({ ...now, runs });
		expect(s.lines(80, 30)).toContain(" Up in …/whole/company/that/we/all/work/for/documentation-of-the-site · 1 run");
		expect(s.lines(40, 30)).toContain(" Up in …/documentation-of-the-s… · 1 run");
		s.keys(DOWN, ENTER);
		expect(s.lines(80).at(-2)).toBe(" …/work/for/documentation-of-the-site · act in it from its own Pi, process 4711");
		expect(s.lines(170).at(-2)).toBe(` ${folder} · act in it from its own Pi, process 4711 · ${DOCS}`);
		// This project's run says no folder, but which it is.
		s.keys(ESC, UP, ENTER);
		expect(s.lines(80).at(-2)).toBe(` ${SITE} · this Pi's run: act in it with /swarm board (alt+s)`);
	});

	it("says of a member in which other projects it is up too", () => {
		const now = picture();
		const also = agentOf("worker-1", "worker", "working", "writing the page on the registry", 0.1);
		const old = { ...now.runs[1]!, id: "old-20261223-093000-0000", agents: [also], endedAt: now.now - 1000 };
		const more = { ...now.runs[1]!, id: "site-2-20261223-093000-0000", folder: now.project, agents: [also] };
		const runs = [...now.runs.map((r) => (r.id === DOCS ? { ...r, agents: [...r.agents, also] } : r)), old, more];
		const s = screen({ ...now, runs });
		s.keys(ENTER, TAB, DOWN);
		const below = s.lines(80, 40);
		expect(below.slice(below.findIndex((l) => l.startsWith(" worker-1 · worker")))).toEqual(
			expect.arrayContaining([
				"   Also up in /home/me/docs, in the run docs",
				"   Also up in this project, in the run site-2",
			]),
		);
		expect(below.join("\n").match(/Also up/g)).toHaveLength(2);
		// Every project has a coordinator, and each is the agent of its own session.
		s.keys(UP);
		expect(s.lines(80, 40).join("\n")).not.toContain("Also up");
	});

	it("follows the newest post, holds still for a reader, and stops following when asked", () => {
		const now = picture();
		const s = screen(now);
		s.keys(ENTER);
		const site = now.runs[0]!;
		const add = (seq: number, text: string) => {
			site.texts.set(seq, { seq, ts: at(10, 27), from: "worker-1", to: [], kind: "message", text });
			site.posts = seq;
			s.update({});
		};
		add(6, "six");
		expect(s.cursor()).toContain("#6");
		// Read alone on the screen, it stays, whatever comes; then the cursor goes to the newest again.
		s.keys(ENTER);
		add(7, "seven");
		expect(s.lines()[2]).toBe(" Message · #6 worker-1 → all · 10:27:00");
		s.keys(ESC);
		expect(s.cursor()).toContain("#7");
		// Up to an older one: follow is off until it is asked for.
		s.keys(UP);
		add(8, "eight");
		expect(s.cursor()).toContain("#6");
		expect(s.lines()[0]).toContain("[follow: off]");
		s.keys("f");
		expect(s.cursor()).toContain("#8");
		s.keys("f");
		add(9, "nine");
		expect(s.cursor()).toContain("#8");
		expect(s.keys("q")).toEqual({ type: "back" });
		expect(s.lines()[0]).toContain("Swarm runs");
		expect(s.keys("q")).toEqual({ type: "close" });
	});

	it("has a member, a task and a post in full below, and alone on the screen", () => {
		const s = screen();
		s.keys(ENTER, TAB, DOWN);
		const below = s.lines(80, 30);
		expect(below.slice(below.lastIndexOf("─".repeat(80), -4) + 1, -3).slice(0, 5)).toEqual([
			" worker-1 · worker · tool · 34k tokens in its context · $0.250 · last post #4",
			"   bash npm test -- --run test/pages.test.ts test/links.test.ts",
			"",
			"   What worker-1 is asked for",
			"",
		]);
		s.keys(TAB);
		s.keys(ENTER);
		// A task's text is the post that asked for it.
		expect(s.lines().slice(2, 7)).toEqual([
			" Task #1 · working since 10:16 · coordinator → worker-1",
			"   Write the front page.",
			"",
			"   Its title is the `project`'s name.",
			"",
		]);
		expect(s.lines().at(-1)).toBe(" ↑↓ scroll · enter collapse · esc back");
		s.keys(ESC, TAB, ENTER);
		const short = () => s.lines(80, 9).slice(2, 6);
		expect(short()).toEqual([
			" Message · #5 worker-1 → all · 10:15:05 · lines 1–3 of 5",
			"   The front page is in index.html:",
			"",
			"   - its title",
		]);
		s.keys(DOWN, DOWN, DOWN, DOWN);
		expect(short().slice(1)).toEqual(["   - its title", "   - three links", "   - no script"]);
	});

	it("shows the end of the run that is open: first that it ended, then how", () => {
		const now = picture();
		const s = screen(now);
		s.keys(ENTER);
		const site = now.runs[0]!;
		site.endedAt = at(10, 27);
		site.tasks[0]!.state = "canceled";
		s.update({});
		expect(s.lines()[0]).toBe(" Swarm run site · ended · 12m 0s · 5 posts · $0.350");
		expect(s.lines()[3]).toBe(" Members · 3 stopped");
		expect(s.lines()).toContain("   ■ worker-1      stopped    34k   $0.250");
		expect(s.lines()).toContain(" Tasks · 2 · none open");
		expect(s.lines().at(-2)).toBe(` ${SITE} · it has ended`);
		// Its results are there, and it is no longer among the runs that are up.
		const over: FinishedRun = { ...now.finished[1]!, id: SITE, startedAt: at(10, 15), endedAt: at(10, 27), posts: 7 };
		const last = { seq: 7, ts: at(10, 27), from: "system" as const, to: [], kind: "system" as const, text: "stopped" };
		const left = { roles: new Map([["worker-1", "worker"]]), posts: [last], briefs: new Map() };
		s.update({ runs: [], finished: [over], leftover: left });
		expect(s.lines().slice(0, 6)).toEqual([
			" Swarm run site · stopped · 12m 0s · 7 posts · $0.020",
			"─".repeat(80),
			" Rewrite the site",
			" How it ended",
			"   ■ stopped: the budget is spent",
			" Members · not known",
		]);
		// What was known of its tasks stays; the posts are those of its folder.
		expect(s.lines()).toContain(" Tasks · 2 · none open");
		expect(s.lines()).toContain(" Posts · 7 · the last 1");
		expect(s.cursor()).toContain("#7  10:27  system");
		// The tasks too, if it has them.
		const tasks = [{ ...site.tasks[1]!, n: 6, subject: "Check them again" }];
		s.update({ runs: [], finished: [over], leftover: { ...left, tasks } });
		expect(s.lines()).toContain(" Tasks · 1 · none open");
		expect(s.lines()).toContain("   ✓   #6  completed      verifier       Check them again");
	});

	it("shows the tasks that a finished run left, and which were open when one was cut off", () => {
		const now = picture();
		const s = screen(now);
		s.keys(...Array(5).fill(DOWN), ENTER);
		const { tasks, texts } = now.runs[0]!;
		const leftover = { roles: new Map(), posts: [], tasks, briefs: texts };
		const [site, ...older] = now.finished;
		s.update({ finished: [{ ...site!, outcome: "cut off", why: "its Pi was gone" }, ...older], leftover });
		s.keys(TAB, TAB);
		expect(s.lines(80, 21)).toEqual([
			" Swarm run site · cut off · 8m 40s · 14 posts · $0.310",
			"─".repeat(80),
			" Rewrite the site",
			" How it ended",
			"   ✕ cut off: its Pi was gone",
			" Members · 2",
			"   ■ coordinator   coordinator   $0.110  5 posts",
			"   ■ worker-1                    $0.200  9 posts",
			" Tasks · 2 · 1 open when it was cut off",
			" > ●   #1  working        worker-1       Write the front page",
			"   ✓   #2  completed      verifier       Check the pages",
			" Posts · 14 · not in its folder",
			"─".repeat(80),
			" Task #1 · working since 10:16 · coordinator → worker-1",
			"   Write the front page.",
			"",
			"   Its title is the `project`'s name.",
			"",
			"─".repeat(80),
			" Its files are in .pi/swarms/site-20261223-081500-77aa/",
			" esc back · tab posts · ↑↓ select · enter expand",
		]);
		// One that asked for no work, and one of a swarmfs that kept no tasks.
		s.update({ leftover: { ...leftover, tasks: [] } });
		expect(s.lines()).toContain(" Tasks · none");
		s.update({ leftover: { roles: new Map(), posts: [], briefs: new Map() } });
		expect(s.lines().join("\n")).not.toContain("Tasks");
	});

	it("opens a finished run on how it ended", () => {
		const s = screen();
		s.keys(...Array(5).fill(DOWN));
		expect(s.keys(ENTER)).toEqual({ type: "open", id: "site-20261223-081500-77aa" });
		expect(s.lines(80, 20)).toEqual([
			" Swarm run site · done · 8m 40s · 14 posts · $0.310",
			"─".repeat(80),
			" Rewrite the site",
			" How it ended",
			" > ✓ done",
			" Members · 2",
			"   ■ coordinator   coordinator   $0.110  5 posts",
			"   ■ worker-1                    $0.200  9 posts",
			" Posts · 14 · reading them",
			"─".repeat(80),
			" What the coordinator said · 08:23",
			"   The site is in plain HTML.",
			"",
			"",
			"",
			"",
			"",
			"─".repeat(80),
			" Its files are in .pi/swarms/site-20261223-081500-77aa/",
			" esc back · tab members · ↑↓ select · enter expand",
		]);
	});

	it("says of a finished run without a coordinator what came of it, and not what a coordinator said", () => {
		const now = picture();
		const s = screen(now);
		const run = now.finished[0]!;
		const alone = {
			...run,
			members: run.members.filter((m) => m.id !== "coordinator"),
			summary: "- @worker-1, #1: done",
		};
		s.keys(...Array(5).fill(DOWN), ENTER);
		s.update({ finished: [alone, ...now.finished.slice(1)] });
		const lines = s.lines(80, 20);
		expect(lines).toContain(" What came of it · 08:23");
		expect(lines.join("\n")).toContain("@worker-1, #1: done");
		expect(lines.join("\n")).not.toContain("coordinator");
	});

	it("puts a run and what it is for on one line where there is room", () => {
		const lines = screen().lines(148, 24);
		expect(lines[3]).toBe(
			" > ● site                      12m 3s  1 working · 2 waiting         1 task open    $0.350   Rewrite the site in plain HTML, with no script, and ke…",
		);
		expect(lines[6]).toMatch(/^ {3}● docs .* Document the registry$/);
	});

	it("is the same list as text, with whole ids and nothing cut, for a Pi without a screen", () => {
		expect(runsText(plainKit, { ...picture(), older: 3 })).toBe(
			`Up in this project · 1 run
  ● ${SITE} · 12m 3s · 1 working · 2 waiting · 1 task open · $0.350
    Rewrite the site in plain HTML, with no script, and keep every address it has now as it is

Up in /home/me/docs · 1 run
  ● ${DOCS} · 45m 3s · 1 working · no tasks open · $0.200
    Document the registry

Up on this host, project not known · 1 run
  ✕ a-plan-with-a-long-name-20261223-090000-0000 · 1h 27m · not answering: no answer in 5 seconds

On lab · 2 agents
  ● tester · verifier · working · opening a page on the phone
    What tester is asked for
  ✕ checker · worker · no status: lab does not know checker
    What checker is asked for

Finished in this project · 5 runs
  ✓ site-20261223-081500-77aa · 08:23 · 8m 40s · $0.310 · done
    Rewrite the site
  ■ site-20261222-181000-77ab · Dec 22 18:13 · 3m 2s · $0.020 · stopped: the budget is spent
    Rewrite the site
  and 3 older, in .pi/swarms/`,
		);
	});
});

describe("/swarm runs in a Pi session", () => {
	const STUCK = "stuck-20261223-110000-0000";
	const OLD = "site-20261222-181000-77ab";
	const postLine = (seq: number, text: string) =>
		`${JSON.stringify({ seq, ts: at(10, 30), from: "system", to: [], kind: "system", text })}\n`;

	/** The part of the extension that shows the runs, in a Pi of this mode, in the project `dir` on `h`. */
	function session(h: Host, dir: string, mode = "tui") {
		const saved = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = h.dir;
		undo.push(() => {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
		});
		interface Screen {
			render(width: number): string[];
			handleInput(data: string): void;
			dispose(): void;
		}
		let screen: Screen | undefined;
		let draw: (entry: { data: unknown }, options: object, theme: unknown) => Pick<Screen, "render">;
		const entries: unknown[] = [];
		const pi = {
			appendEntry: (_type: string, data: unknown) => entries.push(data),
			registerEntryRenderer: (_type: string, f: typeof draw) => {
				draw = f;
			},
		};
		const runs = allRuns(pi as never, () => plainKit);
		undo.push(() => runs.close());
		const tui = { requestRender: () => {}, terminal: { rows: 24 } };
		const custom = (factory: (...args: unknown[]) => Screen) =>
			new Promise((done) => {
				screen = factory(tui, plainTheme, {}, done);
			});
		const ctx = { mode, hasUI: mode === "tui" || mode === "rpc", cwd: dir, ui: { custom } };
		return {
			runs,
			show: () => runs.show(ctx as never),
			text: () => plain(screen!.render(80)).join("\n"),
			keys: (...keys: string[]) => {
				for (const k of keys) screen!.handleInput(k);
			},
			dispose: () => screen!.dispose(),
			/** The entry that says the list, as Pi draws it. */
			entry: () => plain(draw({ data: entries.at(-1) }, {}, plainTheme).render(60)),
		};
	}

	it("follows what happens with no key pressed, and leaves nothing open", async () => {
		const [h, p] = [host(), project()];
		p.run(OLD);
		const site = await upRun(h, SITE, "Rewrite the site");
		const docs = await upRun(h, DOCS, "Document the registry");
		const stuck = await hungRun(h, STUCK);
		const lab = await computer(h, "lab", ["tester"]);
		site.brief("worker-1", "Write the front page");
		const s = session(h, p.dir);
		const shown = s.show();
		await until(() => /○ docs .* no tasks open/.test(s.text()) && /○ site .* 1 task open/.test(s.text()));
		await until(() => /● tester .* at lab/.test(s.text()) && /✓ site .* done/.test(s.text()));
		expect(s.text()).toMatch(/> ◌ stuck .* reading its files/);
		// One run up close. Its posts come, its tasks change and it ends, all while nobody touches a key.
		s.keys(DOWN, ENTER);
		await until(() => /#1 .* worker-1 .* Write the front page/.test(s.text()));
		site.result("worker-1", 1, "It is in index.html");
		await until(() => /✓ +#1 +completed/.test(s.text()) && /> +#2 .* It is in index.html/.test(s.text()));
		await site.end();
		await until(() => s.text().includes("Swarm run site · ended"));
		p.put(SITE, "board.jsonl", postLine(3, "stopped by the user"));
		p.put(SITE, "results.json", { goal: "Rewrite the site", outcome: "stopped", summary: "By the user", posts: 3 });
		await until(() => /■ stopped: By the user/.test(s.text()) && /#3 .* stopped by the user/.test(s.text()));
		// Its tasks, which no file keeps, are as they were at its end.
		expect(s.text()).toMatch(/✓ +#1 +completed/);
		expect([docs, lab].map((x) => x.wire.open.size)).toEqual([1, 1]);
		s.keys(ESC, ESC);
		await shown;
		expect(s.runs.open).toBe(false);
		await until(() => docs.wire.open.size + lab.wire.open.size + stuck.open.size === 0);
	});

	it("looks at nothing any more once it is closed", async () => {
		const [h, p] = [host(), project()];
		let changes = 0;
		const feed = new RunsFeed(h.registry, p.dir, () => changes++, { ...QUICK, look: 5 });
		await feed.ready();
		// Nothing happens, and it is still drawn again: the times on the screen move.
		await until(() => changes > 5);
		await feed.close();
		const after = changes;
		p.run(OLD);
		await new Promise((r) => setTimeout(r, 60));
		expect(changes).toBe(after);
		expect(feed.now().finished).toEqual([]);
	});

	it("says that a question waits, and closes with the session or when Pi takes it away", async () => {
		const [h, p] = [host(), project()];
		const site = await upRun(h, SITE, "Rewrite the site");
		const s = session(h, p.dir);
		await s.runs.left();
		const shown = s.show();
		expect(s.text().split("\n")[0]).toMatch(/ read only$/);
		let free = false;
		const left = s.runs.left().then(() => {
			free = true;
		});
		expect(s.text().split("\n")[0]).toMatch(/ a question waits for you: esc$/);
		s.keys(ENTER);
		expect(s.text().split("\n")[0]).toMatch(/^ Swarm run site .* a question waits for you: esc$/);
		s.keys(ESC);
		await new Promise((r) => setTimeout(r, 20));
		expect(free).toBe(false);
		s.keys(ESC);
		await Promise.all([shown, left]);

		const again = s.show();
		await until(() => site.wire.open.size === 1);
		expect(s.text()).not.toContain("a question waits");
		await s.runs.close();
		await again;
		await until(() => site.wire.open.size === 0);

		void s.show();
		await until(() => site.wire.open.size === 1);
		s.dispose();
		await until(() => site.wire.open.size === 0);
	});

	it("is an entry with the list in it for a program that has a Pi of its own", async () => {
		const [h, p] = [host(), project()];
		p.run(OLD);
		const site = await upRun(
			h,
			SITE,
			"Rewrite the site in plain HTML, with no script and no tracking at all",
			undefined,
			p.dir,
		);
		for (const mode of ["rpc", "json"]) {
			const s = session(h, p.dir, mode);
			await s.show();
			const [title, ...lines] = s.entry();
			expect(title).toBe("runs");
			expect(lines[0]).toBe("Up in this project · 1 run");
			expect(lines.join(" ").replace(/\s+/g, " ")).toContain(
				"3 waiting · no tasks open · $0 Rewrite the site in plain HTML, with no script and no tracking at all",
			);
			expect(lines.every((l) => visibleWidth(l) <= 60)).toBe(true);
			expect(lines.at(-1)).toBe(`    the goal of ${OLD}`);
			await until(() => site.wire.open.size === 0);
		}
	});
});
