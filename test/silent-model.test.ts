// A model that goes silent in the middle of a reply, with real Pi processes and a scripted stub model:
// the turn is ended and resumed like one that failed on an API error, for members and for the
// coordinator, and every other quiet is left alone.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ControllerOptions, SwarmController } from "../src/controller/controller.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import type { BoardEntry, SwarmPlan } from "../src/types.ts";
import { type Part, type Script, StubModel, type StubRequest, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 30_000, what = "condition"): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(50);
	}
}

function repo(): string {
	const cwd = mkdtempSync(join(tmpdir(), "swarm-silent-repo-"));
	const g = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	writeFileSync(join(cwd, "README.md"), "hi\n");
	g("add", ".");
	g("commit", "-qm", "init");
	return cwd;
}

/** What each test leaves running, stopped after it even when an assertion fails first. */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const stop of cleanup.splice(0).reverse()) await stop().catch(() => {});
});

/** A stub model with `script`, and an agent folder that points Pi at it, with Pi's `settings`. */
async function model(script: Script, settings: object): Promise<{ stub: StubModel; env: Record<string, string> }> {
	const stub = new StubModel(script);
	const url = await stub.start();
	cleanup.push(() => stub.stop());
	const env = stubAgentEnv(mkdtempSync(join(tmpdir(), "swarm-silent-home-")), url);
	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "settings.json"), JSON.stringify(settings));
	return { stub, env };
}

const clockless = (text: string) => text.replace(/at \d\d:\d\d:\d\d/, "at hh:mm:ss");

describe("a member whose model goes silent, in real Pi", () => {
	const plan: SwarmPlan = {
		id: "t",
		goal: "test goal",
		model: {
			provider: "huggingface",
			model: "Qwen/Qwen3.8-27B",
			pin: "wafer",
			route: "HF router",
			contextWindow: 262144,
			maxOutputTokens: 32768,
			price: { input: 0.06, output: 1.96 },
		},
		boardPath: ".pi/swarms/t/",
		members: [
			{ id: "coordinator", role: "coordinator", workspace: { kind: "session" }, brief: "coordinate" },
			{
				id: "worker-1",
				role: "worker",
				workspace: { kind: "worktree", branch: "swarm/worker-1" },
				brief: "Build reader.py",
			},
			{ id: "verifier", role: "verifier", workspace: { kind: "readonly" }, brief: "Verify worker-1" },
			{ id: "monitor", role: "monitor", workspace: { kind: "none" }, brief: "rules" },
		],
	};

	const POST = { tool: "post_message", args: { text: "Reader done", kind: "result" } };
	const WAIT = { tool: "swarm_wait" };

	/** A run whose worker-1 gets the reply `worker` gives for its n-th request, from 1. The verifier parks. */
	async function run(
		worker: (n: number, r: StubRequest) => ReturnType<Script>,
		policy: Partial<SwarmPolicy>,
		settings: object = {},
		extra: Partial<ControllerOptions> = {},
	) {
		const { stub, env } = await model(
			(r) => (r.member === "worker-1" ? worker(stub.count("worker-1"), r) : WAIT),
			settings,
		);
		const mentions: BoardEntry[] = [];
		const notices: string[] = [];
		const pieces: string[] = [];
		const c: SwarmController = new SwarmController({
			cwd: repo(),
			plan,
			policy: { ...DEFAULT_POLICY, ...policy },
			pi: { command: process.execPath, args: [CLI] },
			memberExtension: resolve("src/member.ts"),
			env,
			monitorIntervalMs: 60_000,
			finishGraceMs: 0,
			onNotice: (t) => notices.push(t),
			onMemberEvent: (id, e) => {
				if (id === "worker-1" && e.type === "message_update") pieces.push(e.type);
			},
			// No session here: an admitted coordinator turn settles at once.
			onSessionPosts: (e, o) => {
				mentions.push(...e);
				if (o.triggerTurn) setTimeout(() => c.setSessionBusy(false), 0);
			},
			...extra,
		});
		cleanup.push(() => c.stop());
		const view = () => c.snapshot().members.find((m) => m.id === "worker-1")!;
		const activities = new Set<string>();
		c.subscribe(() => activities.add(view().activity));
		return {
			c,
			view,
			mentions,
			notices,
			activities,
			/** Pieces of worker-1's replies that reached the controller. */
			pieces,
			/** Who asked the model, in order. */
			asked: () => stub.requests.map((r) => r.member),
			requests: () => stub.requests.filter((r) => r.member === "worker-1"),
			/** What the board says about turns that failed. */
			failed: () => c.board.entries.filter((e) => e.from === "system" && / turn failed /.test(e.text)),
			parked: () => view().state === "waiting" && view().activity.startsWith("parked") && view().wakes > 0,
		};
	}

	it("ends the hung turn and resumes it in the same session after growing waits, and the member finishes", async () => {
		const t = await run(
			(n) => {
				if (n === 1) return { tool: "read_board" };
				// The first turn hangs in its text, and the one that resumes it in its thinking.
				if (n === 2) return { stream: [{ text: "Let me " }, "hang"] };
				if (n === 3) return { stream: [{ thinking: "The board says" }, "hang"] };
				return n === 4 ? POST : WAIT;
			},
			{ modelSilenceS: 2, resumeDelaysS: [0.1, 0.2, 0.4] },
		);
		await t.c.start();
		// A post that the user steers into the turn while its reply hangs (Deliver, in triage).
		await until(() => t.requests().length === 2, 30_000, "the hung reply");
		t.c.board.postSync("user", { text: "@worker-1 add a README too" });
		expect(await t.c.deliver("worker-1")).toMatch(/^Delivered #\d+ to @worker-1$/);
		await until(() => t.c.board.entries.some((e) => e.text === "Reader done") && t.parked(), 40_000, "worker-1 done");
		const why = "the model stopped answering (nothing for 2 s in the middle of a reply)";
		expect(t.failed().map((e) => clockless(e.text))).toEqual([
			`worker-1's turn failed because ${why}. swarmfs resumes it in 100 ms, at hh:mm:ss (resume 1 of 3).`,
			`worker-1's turn failed because ${why}. swarmfs resumes it in 200 ms, at hh:mm:ss (resume 2 of 3).`,
		]);
		// On the screen too, and in the member's row while it waits; the posts wake no one.
		expect(t.notices).toEqual(t.failed().map((e) => e.text));
		expect(t.failed().every((e) => !e.to.length)).toBe(true);
		expect([...t.activities].filter((a) => a.includes("resumes at")).map((a) => clockless(a))).toEqual([
			"model stopped answering · resumes at hh:mm:ss (1 of 3)",
			"model stopped answering · resumes at hh:mm:ss (2 of 3)",
		]);
		// The post is in that turn as it was sent: only what wakes the member says what to do about it.
		const steered = t
			.requests()[2]!
			.messages.map((m) => JSON.stringify(m))
			.filter((m) => m.includes("add a README too"));
		expect(steered).toEqual([expect.stringMatching(/New board posts for you:.*@worker-1 add a README too"/)]);
		// The resumed turn is a new prompt in the same session. What the hung reply had sent is not in it.
		const resumed = t.requests()[3]!;
		expect(resumed.lastUser).toContain(`Your last turn stopped early because ${why}. This resumes it: carry on`);
		expect(JSON.stringify(resumed.messages)).toContain("New posts for you on the swarm board: #");
		expect(JSON.stringify(resumed.messages)).not.toContain("Let me ");
		// Five requests: Pi tried none of them again by itself. The two hung turns count as errors.
		expect(t.requests()).toHaveLength(5);
		expect(t.view()).toMatchObject({ wakes: 3, toolErrors: 2, state: "waiting" });
		await until(() => t.c.idle(), 20_000, "everyone idle");
	}, 90_000);

	it("leaves alone a slow start, a slow stream that moves, a long tool and Pi's own retry wait", async () => {
		const pause = 500;
		const slow: Part[] = [];
		for (const w of ["I", " will", " look", " at", " the"]) slow.push({ thinking: w }, pause);
		for (const w of ["Running", " the", " tests"]) slow.push({ text: w }, pause);
		const t = await run(
			(n) => {
				// The headers come at once, and the first piece long after: the request stood in a queue.
				if (n === 1) return { stream: [3000, { tool: "read_board" }] };
				if (n === 2) return { stream: [...slow, { tool: "bash", args: { command: "sleep 3" } }] };
				// The connection drops in the middle of a reply: Pi waits, and asks again.
				if (n === 3) return { stream: [{ text: "Now" }, "cut"] };
				return n === 4 ? POST : WAIT;
			},
			{ modelSilenceS: 2, resumeDelaysS: [0.1] },
			{ retry: { maxRetries: 1, baseDelayMs: 3000 } },
		);
		await t.c.start();
		const from = Date.now();
		await until(() => t.c.board.entries.some((e) => e.text === "Reader done") && t.parked(), 60_000, "worker-1 done");
		// 3 s of queue, 4 s of slow pieces, 3 s of tool and 3 s of Pi's wait, in one turn.
		expect(Date.now() - from).toBeGreaterThan(12_000);
		expect(t.failed()).toEqual([]);
		expect([...t.activities]).toContain("API error · Pi retries (1 of 1)");
		expect(t.view()).toMatchObject({ wakes: 1, toolErrors: 0 });
		expect(t.requests()).toHaveLength(5);
	}, 90_000);

	it("with 0, a hung reply is left to Pi's own limit, which tries again in the same turn", async () => {
		const t = await run(
			(n) => (n === 1 ? { stream: [{ text: "Let me " }, "hang"] } : n === 2 ? POST : WAIT),
			{ modelSilenceS: 0, resumeDelaysS: [0.1] },
			{ httpIdleTimeoutMs: 2000, retry: { maxRetries: 1, baseDelayMs: 1 } },
		);
		await t.c.start();
		await until(() => t.c.board.entries.some((e) => e.text === "Reader done") && t.parked(), 60_000, "worker-1 done");
		expect([...t.activities]).toContain("API error · Pi retries (1 of 1)");
		expect(t.failed()).toEqual([]);
		expect(t.view()).toMatchObject({ wakes: 1, toolErrors: 0 });
	}, 90_000);

	it("counts a hung turn as an API error everywhere: at work while it waits, and stopped after the last wait", async () => {
		const t = await run(
			// The resumed turn hangs after 4 good replies: one less than what starts the waits over.
			(n) => (n > 1 && n < 6 ? { tool: "read_board" } : { stream: [{ text: "Let me " }, "hang"] }),
			// One turn at a time: the verifier's first turn needs the slot that worker-1 holds.
			{ modelSilenceS: 1, resumeDelaysS: [4], maxActiveTurns: 1 },
		);
		await t.c.start();
		const why = "the model stopped answering (nothing for 1 s in the middle of a reply)";
		await until(() => t.failed().length === 1, 30_000, "the resume scheduled");
		// While it waits, its slot is free, a finish is refused, and the run is not idle.
		await until(() => t.asked().includes("verifier"), 10_000, "the verifier's turn");
		expect(t.asked().slice(0, 2)).toEqual(["worker-1", "verifier"]);
		expect(t.c.idle()).toBe(false);
		expect((await t.c.finishCheck()).map(clockless)).toContain(
			`@worker-1 is still working (${why}; it resumes at hh:mm:ss).`,
		);
		await until(() => t.view().state === "stopped", 30_000, "worker-1 stopped");
		const stopped = t.failed().at(-1)!.text;
		expect(stopped).toBe(
			`worker-1 is stopped: its turn failed because ${why}, and swarmfs does not resume it: it failed again after 1 resume. A post that mentions worker-1 gives it one more try, in the same session.`,
		);
		expect(t.view()).toMatchObject({ activity: "model stopped answering, not resumed", wakes: 2, toolErrors: 2 });
		await until(() => t.mentions.some((e) => e.text === stopped), 10_000, "the coordinator told");
		await until(() => t.c.idle(), 20_000, "everyone idle");
		expect(t.requests()).toHaveLength(6);
	}, 90_000);

	it("in a timed run, resumes a turn that hung as the time ran out with the final round's post", async () => {
		// The run's clock: the time limit is at 601 s, and the final round lasts 3 min more.
		let now = 1000;
		const t = await run(
			(n) => (n === 1 ? { stream: [{ text: "Let me " }, "hang"] } : n === 2 ? { tool: "read_board" } : WAIT),
			{ modelSilenceS: 2, resumeDelaysS: [0.1], timeLimitMinutes: 10 },
			{},
			{ monotonic: () => now },
		);
		await t.c.start();
		await until(() => t.pieces.length > 0, 30_000, "the hung reply's first piece");
		now = 601_000;
		t.c.runMonitor();
		const final = t.c.board.entries.at(-1)!;
		expect(final.to).toContain("worker-1");
		// The round is not over while the reply hangs, nor while its turn waits to resume.
		await until(() => t.failed().length === 1, 20_000, "the resume scheduled");
		t.c.runMonitor();
		expect(t.c.results).toBeUndefined();
		await until(() => t.requests().length >= 2, 20_000, "the resumed turn");
		expect(t.requests()[1]!.lastUser).toMatch(/^Your last turn stopped early because the model stopped answering/);
		expect(t.requests()[1]!.lastUser).toMatch(new RegExp(`New posts for you on the swarm board: .*#${final.seq}\\b`));
		await until(() => t.c.idle(), 20_000, "everyone idle");
		t.c.runMonitor();
		await until(() => t.c.results !== undefined, 20_000, "the run's end");
		expect(t.c.results).toMatchObject({ outcome: "stopped", summary: "Time limit reached" });
		expect(t.failed()).toHaveLength(1);
	}, 90_000);

	it("does not resume a turn that the user aborted while its model was silent", async () => {
		const t = await run(() => ({ stream: [{ text: "Let me " }, "hang"] }), {
			modelSilenceS: 3,
			resumeDelaysS: [0.1],
		});
		await t.c.start();
		await until(() => t.pieces.length > 0, 30_000, "the hung reply's first piece");
		// From triage: compacting a member's context aborts the turn it is in. (This session is too short
		// to compact, which Pi says with an error.)
		await t.c.compact("worker-1").catch(() => {});
		await until(() => t.c.idle(), 20_000, "everyone idle");
		await sleep(4000);
		expect(t.failed()).toEqual([]);
		expect(t.view()).toMatchObject({ wakes: 1, toolErrors: 0, state: "waiting", activity: "aborted" });
		expect(t.requests()).toHaveLength(1);
	}, 90_000);

	it("does not hold a hung reply against the fresh session that replaced it", async () => {
		const t = await run(
			(n) => {
				if (n === 1) return { stream: [{ text: "Let me " }, "hang"] };
				// The fresh session's first request stands in the API's queue for longer than the limit.
				return n === 2 ? { stream: [4000, POST] } : WAIT;
			},
			{ modelSilenceS: 2, resumeDelaysS: [0.1] },
		);
		await t.c.start();
		await until(() => t.pieces.length > 0, 30_000, "the hung reply's first piece");
		await t.c.replace("worker-1");
		await until(() => t.c.board.entries.some((e) => e.text === "Reader done") && t.parked(), 40_000, "worker-1 done");
		// Two wakes: the turn that was replaced, and the fresh session's only one.
		expect(t.failed()).toEqual([]);
		expect(t.view()).toMatchObject({ wakes: 2, toolErrors: 0 });
	}, 90_000);
});

describe("a coordinator whose model goes silent, in real Pi", () => {
	/** A worker that lands reader.py, and a verifier that signs it off to the coordinator. */
	const members = (r: StubRequest): ReturnType<Script> => {
		const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
		const seen = JSON.stringify(r.messages);
		if (r.step === 0) return { tool: "read_board" };
		if (r.member === "worker-1" && r.turn === 0 && r.step === 1)
			return {
				tool: "bash",
				args: {
					command: `printf 'x = 1\\n' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${branch}`,
				},
			};
		if (r.member === "worker-1" && r.turn === 0 && r.step === 2)
			return { tool: "post_message", args: { text: "reader.py landed, @verifier", kind: "result" } };
		if (r.member === "verifier" && seen.includes("reader.py landed") && !seen.includes("signed off")) {
			// It may read of the commit in its first turn or be woken for it: either way it runs a command there first.
			const check = `git rev-parse --short ${branch}`;
			if (!seen.includes(check)) return { tool: "bash", args: { command: check } };
			const sha = /\b[0-9a-f]{7,40}\b/.exec(JSON.stringify(r.messages.at(-1)))?.[0];
			return {
				tool: "post_message",
				args: { text: `Tests pass on ${sha}. @coordinator signed off.`, kind: "result" },
			};
		}
		return { tool: "swarm_wait" };
	};
	const PLAN = {
		tool: "swarm_plan",
		args: {
			id: "silent",
			goal: "Add reader.py",
			members: [
				{ id: "worker-1", role: "worker", brief: "Write reader.py; @verifier when done" },
				{ id: "verifier", role: "verifier", brief: "Check it; sign off to @coordinator" },
			],
		},
	};

	it("resumes its hung turn with the posts it had, and not a hung turn that the user aborted", async () => {
		// The coordinator's replies, in order.
		const replies: ReturnType<Script>[] = [
			PLAN,
			{ text: "The swarm is running." },
			// Woken by the sign-off, it hangs; resumed, it hangs again, and the user aborts it.
			{ stream: [{ text: "Let me see" }, "hang"] },
			{ stream: [{ text: "Let me see" }, "hang"] },
			{ tool: "swarm_finish", args: { summary: "Verified; merge it." } },
			{ text: "Finished." },
		];
		const { stub, env } = await model(
			(r) => (r.member === "coordinator" ? (replies[stub.count("coordinator") - 1] ?? { text: "ok" }) : members(r)),
			{},
		);
		const cwd = repo();
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ modelSilenceS: 2, resumeDelaysS: [0.3, 0.3] }));
		const pi = spawn(
			process.execPath,
			[
				...[CLI, "--mode", "rpc", "--no-session", "--no-extensions", "-e", resolve("src/index.ts")],
				...["--provider", "huggingface", "--model", "Qwen/Qwen3.8-27B:wafer"],
			],
			{ cwd, env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] },
		);
		cleanup.push(async () => {
			pi.stdin.end();
			pi.kill("SIGTERM");
		});
		const send = (cmd: object) => pi.stdin.write(`${JSON.stringify(cmd)}\n`);
		const settled: boolean[] = [];
		const notes: string[] = [];
		let replied = 0;
		let onPiece: (() => void) | undefined;
		let buf = "";
		pi.stdout.on("data", (d) => {
			buf += d;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const e = JSON.parse(buf.slice(0, i));
				buf = buf.slice(i + 1);
				if (e.type === "agent_settled") settled.push(Boolean(e.aborted));
				if (e.type === "message_start" && e.message.role === "assistant") replied++;
				if (e.type === "message_update") onPiece?.();
				if (e.type === "extension_ui_request" && e.method === "notify") notes.push(e.message);
				if (e.type === "extension_ui_request" && e.method === "select")
					send({ type: "extension_ui_response", id: e.id, value: e.options[0] });
			}
		});
		/** The user's abort (Escape in the terminal), as soon as the 4th reply has begun. */
		onPiece = () => {
			if (replied !== 4) return;
			onPiece = undefined;
			send({ type: "abort" });
		};
		/** The text of a file of the run's, or "" before there is one. */
		const file = (name: string) => {
			const runs = join(cwd, ".pi", "swarms");
			const id = existsSync(runs) ? readdirSync(runs).find((d) => d.startsWith("silent-")) : undefined;
			const path = join(runs, id ?? "", name);
			return id && existsSync(path) ? readFileSync(path, "utf8") : "";
		};
		const failed = () =>
			file("board.jsonl")
				.split("\n")
				.flatMap((l) => (l ? [JSON.parse(l).text as string] : []))
				.filter((t) => /^The coordinator('s turn failed| is stopped)/.test(t));
		const coordinator = () => stub.requests.filter((r) => r.member === "coordinator");

		send({ type: "prompt", message: "/swarm Add reader.py" });
		await until(() => settled.length === 3, 60_000, "the planning turn, the hung one and the aborted one");
		// Pi settles both hung turns as aborted. Only the one that swarmfs ended was resumed.
		expect(settled).toEqual([false, true, true]);
		expect(failed().map(clockless)).toEqual([
			"The coordinator's turn failed because the model stopped answering (nothing for 2 s in the middle of a reply). swarmfs resumes it in 300 ms, at hh:mm:ss (resume 1 of 2).",
		]);
		expect(notes).toEqual(expect.arrayContaining(failed()));
		const [woken, resumed] = coordinator().slice(2);
		expect(woken!.lastUser).toMatch(/^Board posts for you \(@coordinator\)/);
		expect(resumed!.lastUser).toMatch(
			/^Your last turn stopped early because the model stopped answering .*\n\nBoard posts for you \(@coordinator\), that turn's again and any since/,
		);
		expect(resumed!.lastUser).toContain("@coordinator signed off.");
		await sleep(3500);
		expect(coordinator()).toHaveLength(4);
		expect(failed()).toHaveLength(1);

		// The user goes on when they want to.
		send({ type: "prompt", message: "Go on" });
		await until(() => settled.length === 4 && file("results.json") !== "", 60_000, "the finish");
		expect(JSON.parse(file("results.json"))).toMatchObject({ outcome: "done", summary: "Verified; merge it." });
		expect(settled[3]).toBe(false);
	}, 150_000);
});
