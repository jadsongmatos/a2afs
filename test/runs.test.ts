// /swarm runs (src/runs/, src/ui/runs.ts): the runs up on this host and the agents of other computers,
// read from the files each run serves, with no Pi. The runs here are a board and its files on a socket;
// a tap in front of each notes what was asked of it.
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { swarmFiles } from "../src/board/files.ts";
import { type BoardDraft, LocalBoard } from "../src/board/store.ts";
import { memberCard } from "../src/card.ts";
import { type Fcall, frameSize, OREAD, unpack } from "../src/ninep/fcall.ts";
import { Server } from "../src/ninep/server.ts";
import { RunsWatch, startOf, type Timing } from "../src/runs/watch.ts";
import type { MemberState, MemberView } from "../src/types.ts";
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
		to.on("data", (b: Buffer) => from.write(b));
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
async function upRun(h: Host, id: string, goal: string, others = ["worker-1", "verifier"]) {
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
			now: Date.now,
			standing: () => ({ told: 1000, busy: true, activity: "at work" }),
			delivered: async () => ({ artifacts: [], left: [] }),
		},
	});
	const server = new Server({ owner: "swarm", attach: (u, a) => files.attach(u, a) });
	await server.announce(`unix!${inner}`);
	const wire = await tap(path, inner);
	const cards = () => views.map((v) => ({ id: v.id, card: memberCard(v, { version: "0.1.0", addr }) }));
	await h.registry.register(id, cards());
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
			await h.registry.register(id, cards());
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
		await site.join("worker-2");
		await until(() => run(SITE)!.agents.find((a) => a.id === "worker-2")?.standing);
		// The rest keep what is known of them.
		expect(run(SITE)!.agents[1]!.standing!.activity).toBe("bash npm test");
	});

	it("says that a run has ended as soon as its files do, and drops it after a while", async () => {
		const h = host();
		const site = await upRun(h, SITE, "Rewrite the site");
		const { run } = watch(h, { again: 60_000 });
		await until(() => run(SITE)?.read);
		site.brief("worker-1", "Write the front page");
		await until(() => run(SITE)!.tasks.length);
		const kept = run(SITE)!;
		await site.end();
		await until(() => kept.endedAt);
		expect(run(SITE)).toBe(kept);
		expect(kept).toMatchObject({ posts: 1, down: undefined });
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
