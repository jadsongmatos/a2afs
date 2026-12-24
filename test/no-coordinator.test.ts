// Runs without a coordinator (SwarmPlan.noCoordinator), with real Pi members and a scripted model: the
// members share out the work, and the run ends by itself.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type RunResults, STUCK_WAKES, SwarmController } from "../src/controller/controller.ts";
import { publicKeyOf } from "../src/identity.ts";
import { onDay } from "../src/keys/revoked.ts";
import { buildPlan } from "../src/plan.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import { Registry } from "../src/registry.ts";
import type { HostedModel } from "../src/types.ts";
import { type Call, type Script, type Step, StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const MODEL: HostedModel = {
	provider: "huggingface",
	model: "Qwen/Qwen3.8-27B",
	pin: "wafer",
	route: "HF router",
	contextWindow: 262144,
	maxOutputTokens: 32768,
	price: { input: 0.06, output: 1.96 },
};

/**
 * What each member still has to do, in order: one call per reply of its model, once `when` holds. While
 * it does not, and with nothing left to do, the member waits for posts.
 */
interface Todo {
	when?: () => boolean;
	call: Step | (() => Step);
}
let todo: Record<string, Todo[]> = {};
const script: Script = (r) => {
	const next = todo[r.member]?.[0];
	if (!next || next.when?.() === false) return { tool: "swarm_wait" };
	todo[r.member]!.shift();
	return typeof next.call === "function" ? next.call() : next.call;
};
const says = (text: string, more: Record<string, unknown> = {}): Call => ({
	tool: "post_message",
	args: { text, ...more },
});
const result = (text: string, more: Record<string, unknown> = {}) => says(text, { kind: "result", ...more });

/** Wait for something to be so: on a busy machine, each step only takes longer. */
async function until(so: () => boolean): Promise<void> {
	for (const end = Date.now() + 60_000; !so(); await new Promise((r) => setTimeout(r, 50)))
		if (Date.now() > end) throw new Error(`still not so: ${so}`);
}

let stub: StubModel;
let env: Record<string, string>;
const live: SwarmController[] = [];

beforeAll(async () => {
	stub = new StubModel(script);
	env = stubAgentEnv(mkdtempSync(join(tmpdir(), "swarm-home-")), await stub.start());
});
afterEach(async () => {
	await Promise.allSettled(live.splice(0).map((c) => c.stop()));
	todo = {};
});
afterAll(() => stub?.stop());

function folder(git = true): string {
	const cwd = mkdtempSync(join(tmpdir(), "swarm-repo-"));
	writeFileSync(join(cwd, "README.md"), "hi\n");
	if (!git) return cwd;
	const g = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	g("add", ".");
	g("commit", "-qm", "init");
	return cwd;
}

type Options = { git?: boolean; policy?: Partial<SwarmPolicy>; monotonic?: () => number };

/** A run with no coordinator, whose monitor looks often. It keeps what the user's session is told. */
function run(team: string[], { git = true, policy, monotonic }: Options = {}) {
	const cwd = folder(git);
	const role = (id: string) => (id === "verifier" ? ("verifier" as const) : ("worker" as const));
	const plan = buildPlan(
		{
			id: "csv",
			goal: "Parse CSV",
			members: team.map((id) => ({ id, role: role(id), brief: `The work of ${id}` })),
		},
		MODEL,
		{ git, coordinator: false },
	);
	const notices: string[] = [];
	const ends: RunResults[] = [];
	const c = new SwarmController({
		cwd,
		plan,
		policy: { ...DEFAULT_POLICY, ...policy },
		pi: { command: process.execPath, args: [CLI] },
		memberExtension: resolve("src/member.ts"),
		env,
		monitorIntervalMs: 250,
		finishGraceMs: 300,
		...(monotonic ? { monotonic } : {}),
		onNotice: (text) => notices.push(text),
		onEnd: (r) => ends.push(r),
		onCoordinatorMention: () => {
			throw new Error("there is no coordinator");
		},
	});
	live.push(c);
	const posts = () => c.board.entries;
	return {
		c,
		cwd,
		notices,
		ends,
		posts,
		/** The posts by which the run asked for what is missing. */
		asked: () => posts().filter((e) => e.from === "system" && /does not end while this is missing/.test(e.text)),
		by: (id: string, kind: string) => posts().filter((e) => e.from === id && e.kind === kind),
		/** A worker commits a file in its worktree, and brings it to the team branch. */
		land: (file = "reader.py"): Todo => ({
			call: () => ({
				tool: "bash",
				args: {
					command: `echo 'print(1)' > ${file} && git add ${file} && git commit -qm ${file} && git rebase -q ${c.branch} && git push -q . HEAD:${c.branch}`,
				},
			}),
		}),
		/** An agent runs what is on the team branch, there, and says what it found. */
		check: (when: () => boolean, text: string, review = "good"): Todo[] => [
			{ when, call: { tool: "bash", args: { command: `git checkout -q --detach ${c.branch} && cat *.py` } } },
			{
				call: () => {
					const head = execFileSync("git", ["rev-parse", "--short=7", c.branch], { cwd, encoding: "utf8" }).trim();
					return result(`Verified ${head}: ${text}`, review ? { review } : {});
				},
			},
		],
	};
}

describe("a run without a coordinator, with real Pi members", () => {
	it("ends by itself once each brief has its result and the work is signed off", async () => {
		const r = run(["worker-1", "worker-2", "verifier"]);
		todo = {
			"worker-1": [
				r.land(),
				{ call: says("reader.py is in, @worker-2: it returns the rows") },
				{ when: () => r.asked().length > 0, call: result("reader.py reads the rows.", { ref: 1 }) },
			],
			"worker-2": [
				{ when: () => r.by("worker-1", "message").length > 0, ...r.land("writer.py") },
				{ call: result("writer.py\nwrites what @worker-1 reads.\n\nIt took a while. @verifier please check both.") },
			],
			verifier: r.check(() => r.by("worker-2", "result").length > 0, "both run."),
		};
		const from = stub.requests.length;
		await r.c.start();
		await until(() => r.ends.length > 0);
		// worker-1 had said what it did, but not as a result: it alone was asked for one, once.
		expect(r.asked().map((e) => e.to)).toEqual([["worker-1"]]);
		expect(r.asked()[0]!.text).toBe(
			"@worker-1 nobody is at work, and the run does not end while this is missing:\n- #1 has no result: worker-1 goes on with it, or posts what came of it with kind result and ref 1.\n\nDo your part of it now. Nothing else will wake anyone.",
		);
		expect(r.ends).toHaveLength(1);
		const [end] = r.ends;
		expect(end).toEqual(r.c.results);
		expect(end!.outcome).toBe("done");
		expect(end!.summary).toMatch(
			new RegExp(
				[
					"^- @worker-1, #1: reader\\.py reads the rows\\.",
					"- @worker-2, #2: writer\\.py writes what @worker-1 reads\\.",
					"- @verifier, #3: Verified [0-9a-f]{7}: both run\\.",
					"",
					`The work is on \`${r.c.branch}\`\\. To merge it: \`git merge ${r.c.branch}\`$`,
				].join("\n"),
			),
		);
		expect(r.notices).toEqual([]);
		// The user gave the briefs, and nobody is a coordinator in it.
		const briefs = r.posts().filter((e) => e.kind === "brief");
		expect(briefs.map((e) => [e.from, ...e.to])).toEqual([
			["user", "worker-1"],
			["user", "worker-2"],
			["user", "verifier"],
		]);
		expect(JSON.stringify(r.posts())).not.toContain("coordinator");
		expect(Object.keys(end!.members)).toEqual(["worker-1", "worker-2", "verifier"]);
		expect(r.c.snapshot().members.map((m) => m.id)).toEqual(["worker-1", "worker-2", "verifier", "monitor"]);
		expect(JSON.parse(readFileSync(join(r.c.runDir, "plan.json"), "utf8"))).toMatchObject({ noCoordinator: true });
		const { system } = stub.requests.slice(from).find((x) => x.member === "worker-1")!;
		expect(system).toContain("This run has no coordinator. Your brief comes from the user, who may be away.");
		expect(system).toContain("It ends by itself once every task has its result, the work is signed off");
	}, 90_000);

	it("takes no sign-off in words: the verifier is told so, and says what it found", async () => {
		const r = run(["worker-1", "verifier"]);
		const all = r.check(() => r.by("worker-1", "result").length > 0, "it runs.", "");
		todo = {
			"worker-1": [r.land(), { call: result("reader.py reads the rows. @verifier please check it.") }],
			verifier: [...all, { call: result("It runs.", { review: "good" }) }],
		};
		const from = stub.requests.length;
		await r.c.start();
		await until(() => r.ends.length > 0);
		const [words, found] = r.by("verifier", "result");
		expect([words!.review, found!.review]).toEqual([undefined, expect.stringMatching(/^good [0-9a-f]{40}$/)]);
		// It was told with the answer to its post, so nobody had to ask it for the rest.
		const told = stub.requests.slice(from).filter((x) => x.member === "verifier");
		expect(JSON.stringify(told.map((x) => x.messages.at(-1)))).toContain(
			"This does not count as a sign-off, since it does not say whether the work is good.",
		);
		expect(r.asked()).toEqual([]);
		expect(r.ends[0]).toMatchObject({ outcome: "done" });
	}, 90_000);

	it("when the verifier is gone, has an agent that made none of the work review it, until what it found is fixed", async () => {
		const r = run(["worker-1", "worker-2", "verifier"], { policy: { resumeDelaysS: [] } });
		const asked = (id: string, text: string) => () => r.asked().some((e) => e.to.includes(id) && e.text.includes(text));
		todo = {
			"worker-1": [
				r.land(),
				{ call: result("reader.py reads the rows.") },
				{ when: asked("worker-1", "Ask worker-2"), call: says("@worker-2 does it run?", { review: "all" }) },
				{ when: asked("worker-1", "worker-1 can fix it"), ...r.land("writer.py") },
				{ call: says("writer.py is in now") },
			],
			"worker-2": [
				{ call: result("Nothing to write.") },
				...r.check(() => r.by("worker-1", "brief").length > 0, "there is no writer.", "fault"),
				...r.check(asked("worker-2", "There is new work since"), "both run."),
			],
			verifier: [{ call: { tool: "bash", args: { command: "kill -9 $PPID" } } }],
		};
		await r.c.start();
		await until(() => r.ends.length > 0);
		expect(r.asked().map((e) => [e.to, e.text.split("\n")[1]])).toEqual([
			[
				["worker-1"],
				expect.stringMatching(
					/^- verifier has not signed off on the last commit of .*, and is not running any more\. Ask worker-2, who made none of the work, for a review: a post with kind brief and review all\.$/,
				),
			],
			[["worker-1"], expect.stringMatching(/^- worker-2 found a fault in the work: see #\d+\. worker-1 can fix it, /)],
			[
				["worker-2"],
				expect.stringMatching(
					/^- worker-2 found a fault in the work: see #\d+\. There is new work since: worker-2 checks /,
				),
			],
		]);
		expect(r.by("worker-2", "result").map((e) => e.review?.split(" ")[0])).toEqual([undefined, "fault", "good"]);
		expect(r.ends[0]).toMatchObject({ outcome: "done" });
		expect(r.ends[0]!.summary).toContain("both run.");
		const files = execFileSync("git", ["ls-tree", "--name-only", r.c.branch], { cwd: r.cwd, encoding: "utf8" });
		expect(files.split("\n").filter(Boolean)).toEqual(["README.md", "reader.py", "writer.py"]);
	}, 120_000);

	it("stops a member whose key the user revokes, tells the user, and has another one do its work", async () => {
		const { revoked } = Registry.forAgentDir(env.PI_CODING_AGENT_DIR!);
		// The model of worker-2 never answers: it is at work until something ends its turn.
		const stuck: Todo = { call: { stream: ["hang"] } };
		const lose = (id: string) => {
			const on = onDay(revoked.add(publicKeyOf(id, env)!, { name: id }).at);
			return `the key of ${id}${on}: the run takes no post and no connection with it any more, so ${id} is stopped. What it did and posted until now stays.`;
		};
		try {
			const r = run(["worker-1", "worker-2"]);
			todo = {
				"worker-1": [
					r.land(),
					{ call: result("reader.py reads the rows.") },
					{ when: () => r.asked().length > 0, ...r.land("writer.py") },
					{ call: result("writer.py writes them.", { ref: 2 }) },
				],
				"worker-2": [stuck],
			};
			await r.c.start();
			await until(() => r.by("worker-1", "result").length > 0);
			const what = lose("worker-2");
			await until(() => r.ends.length > 0);
			expect(r.notices).toEqual([`You revoked ${what}`]);
			const told = r.posts().filter((e) => e.from === "system" && e.text.startsWith("The user revoked"));
			expect(told.map((e) => [e.to, e.text])).toEqual([[["user"], `The user revoked ${what}`]]);
			expect(r.asked().map((e) => [e.to, e.text.split("\n")[1]])).toEqual([
				[
					["worker-1"],
					"- worker-2 is not running any more, and #2 has no result: worker-1 takes it on, and posts what came of it with kind result and ref 2.",
				],
			]);
			expect(r.ends[0]).toMatchObject({ outcome: "done" });
			expect(r.ends[0]!.summary).toContain("- @worker-1, #2: writer.py writes them.");

			// With nobody left to do it, the run ends and says what it lacks.
			const alone = run(["worker-1"]);
			todo = { "worker-1": [stuck] };
			await alone.c.start();
			await until(() => alone.c.snapshot().members[0]!.state === "working");
			lose("worker-1");
			await until(() => alone.ends.length > 0);
			expect(alone.ends[0]!.outcome).toBe("stopped");
			expect(alone.ends[0]!.cannotGoOn).toMatchObject({
				reason: "no worker or verifier is running any more, so no one can be woken",
				missing: ["@worker-1 is not running any more, and #1 has no result."],
			});
		} finally {
			rmSync(revoked.path, { force: true });
		}
	}, 90_000);

	it("asks again for what is missing only while something comes of it, and then stops, saying what it lacks", async () => {
		const r = run(["worker-1", "worker-2"]);
		const again = (n: number): Todo => ({ when: () => r.asked().length === n, call: says(`Still at it (${n})`) });
		const more = 1 + STUCK_WAKES;
		todo = {
			// worker-1 answers each time, but with no result. The last time but one of the first, it lands more:
			// it is asked as often again. worker-2 does nothing, and is asked no more than once for each.
			"worker-1": [
				r.land(),
				{ call: says("Started") },
				...Array.from({ length: 2 * STUCK_WAKES }, (_, i) => i + 1).flatMap((n) => [
					...(n === more - 1 ? [{ when: () => r.asked().length === n, ...r.land("more.py") }] : []),
					again(n),
				]),
			],
		};
		await r.c.start();
		await until(() => r.ends.length > 0);
		expect(r.asked().map((e) => e.to.join())).toEqual(
			Array.from({ length: 2 * STUCK_WAKES }, (_, i) => (i % STUCK_WAKES ? "worker-1" : "worker-1,worker-2")),
		);
		expect(r.ends[0]).toMatchObject({ outcome: "stopped" });
		expect(r.ends[0]!.summary).toMatch(
			/^The swarm stopped because it cannot go on: every member has stopped, and waking them did not bring what is missing\.\n\nStill missing for a finish:\n- #1 has no result: @worker-1 goes on with it.*\n- #2 has no result: @worker-2 /,
		);
		expect(r.notices).toEqual([]);
	}, 90_000);

	it("waits for the user while a brief is refused or a question to them is open, and says so once", async () => {
		const r = run(["worker-1", "worker-2"]);
		todo = {
			"worker-1": [
				{ call: says("The work of worker-1 is what?", { kind: "reject", ref: 1 }) },
				{ when: () => r.by("user", "message").length > 0, ...r.land() },
				{ call: result("reader.py reads the rows.") },
			],
			"worker-2": [
				{ call: says("@user which delimiter do I write?") },
				{ when: () => r.by("user", "message").length > 1, call: result("writer.py is not needed.") },
			],
		};
		await r.c.start();
		const refusal = () => r.by("worker-1", "reject")[0]!.seq;
		const question = () => r.by("worker-2", "message")[0]!.seq;
		await until(() => r.notices.length > 0);
		const waits = (...lines: string[]) =>
			[
				"Nobody is at work: the run waits.",
				...lines,
				"",
				"Write to an agent by its name, as in @worker-1 …, or end the run with /swarm stop.",
			].join("\n");
		const refused = `- worker-1 refused #1 in #${refusal()}, and the user has not answered it, with a corrected brief to worker-1 with ref ${refusal()}, or by saying there that it is dropped.`;
		const open = `- worker-2 waits for the user's answer to #${question()}.`;
		expect(r.notices).toEqual([waits(open, refused)]);
		const told = r.posts().find((e) => e.text === r.notices[0])!;
		expect(told).toMatchObject({ from: "system", to: ["user"] });
		// Rounds go by: it is said once, and nobody is woken for it.
		const requests = stub.requests.length;
		await new Promise((done) => setTimeout(done, 1200));
		expect(r.notices).toHaveLength(1);
		expect(stub.requests).toHaveLength(requests);
		// What the user writes to worker-1 answers its refusal: the task goes on. worker-2 still waits.
		r.c.board.postSync("user", { text: "@worker-1 a CSV reader", to: ["worker-1"], toOnly: true });
		await until(() => r.notices.length > 1);
		expect(r.notices[1]).toBe(waits(open));
		r.c.board.postSync("user", { text: "@worker-2 none", to: ["worker-2"], toOnly: true });
		await until(() => r.ends.length > 0);
		expect(r.ends[0]).toMatchObject({ outcome: "done" });
		expect(r.asked()).toEqual([]);
	}, 90_000);

	it("gives the task of a member that is gone to another, whose result with its Ref closes it", async () => {
		// With no waits, swarmfs does not start a process again that ended.
		const r = run(["worker-1", "worker-2"], { policy: { resumeDelaysS: [] } });
		todo = {
			"worker-1": [{ call: { tool: "bash", args: { command: "kill -9 $PPID" } } }],
			"worker-2": [
				r.land("writer.py"),
				{ call: result("writer.py writes the rows.") },
				{ when: () => r.asked().length > 0, ...r.land() },
				{ call: result("reader.py reads them too.", { ref: 1 }) },
			],
		};
		await r.c.start();
		await until(() => r.ends.length > 0);
		expect(r.asked().map((e) => e.to)).toEqual([["worker-2"]]);
		expect(r.asked()[0]!.text).toContain(
			"- worker-1 is not running any more, and #1 has no result: worker-2 takes it on, and posts what came of it with kind result and ref 1.",
		);
		expect(r.ends[0]).toMatchObject({ outcome: "done" });
		expect(r.ends[0]!.summary).toMatch(
			/^- @worker-2, #1: reader\.py reads them too\.\n- @worker-2, #2: writer\.py writes the rows\.\n/,
		);
	}, 90_000);

	it("ends, saying what it lacks, when no worker is left to take the task of one that is gone", async () => {
		const r = run(["worker-1", "verifier"], { policy: { resumeDelaysS: [] } });
		todo = { "worker-1": [r.land(), { call: { tool: "bash", args: { command: "kill -9 $PPID" } } }] };
		await r.c.start();
		await until(() => r.ends.length > 0);
		// The verifier is asked for nothing of worker-1's: it only checks.
		expect(r.asked().every((e) => !e.text.includes("takes it on"))).toBe(true);
		expect(r.ends[0]).toMatchObject({ outcome: "stopped" });
		expect(r.ends[0]!.summary).toContain("- @worker-1 is not running any more, and #1 has no result.");
	}, 90_000);

	it("outside a repository, ends with the members' files collected, and at its time limit says what is missing", async () => {
		const done = run(["worker-1"], { git: false });
		todo = {
			"worker-1": [
				{ call: { tool: "bash", args: { command: "echo rows > out.txt" } } },
				{ call: result("out.txt has the rows.") },
			],
		};
		await done.c.start();
		await until(() => done.ends.length > 0);
		expect(done.ends[0]).toMatchObject({
			outcome: "done",
			summary: `- @worker-1, #1: out.txt has the rows.\n\nThe files are in swarm-output/${done.c.runId}/.`,
		});
		expect(readFileSync(join(done.cwd, "swarm-output", done.c.runId, "worker-1", "out.txt"), "utf8")).toBe("rows\n");

		// The test moves this run's clock on, once it waits for the user.
		let skipped = 0;
		const late = run(["worker-1"], {
			git: false,
			policy: { timeLimitMinutes: 60, warnMinutes: 10 },
			monotonic: () => performance.now() + skipped * 60_000,
		});
		todo = { "worker-1": [{ call: says("@user which rows?") }] };
		await late.c.start();
		await until(() => late.notices.length > 0);
		expect(late.ends).toEqual([]);
		skipped = 61;
		await until(() => late.ends.length > 0);
		expect(late.ends[0]).toMatchObject({
			outcome: "stopped",
			summary: "Time limit reached, and this is missing:\n- worker-1 waits for the user's answer to #3.",
		});
		expect(late.posts().some((e) => /^The run is ending/.test(e.text))).toBe(true);
	}, 90_000);

	it("the user's stop is told to nobody as an end of its own", async () => {
		const r = run(["worker-1"]);
		await r.c.start();
		await r.c.stop();
		expect(r.c.results).toMatchObject({ outcome: "stopped" });
		await new Promise((done) => setTimeout(done, 600));
		expect(r.ends).toEqual([]);
	}, 60_000);
});
