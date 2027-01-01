// Runs without a coordinator (SwarmPlan.noCoordinator), with real Pi members and a scripted model: the
// members share out the work, and the run ends by itself.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentsUp } from "../src/board/outside.ts";
import { type RunResults, STUCK_WAKES, SwarmController } from "../src/controller/controller.ts";
import { homeOf } from "../src/home.ts";
import { publicKeyOf } from "../src/identity.ts";
import { onDay } from "../src/keys/revoked.ts";
import { parseEntry } from "../src/message.ts";
import { Client } from "../src/ninep/client.ts";
import { buildPlan } from "../src/plan.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import { Registry } from "../src/registry.ts";
import { type BoardEntry, type HostedModel, ZERO_USAGE } from "../src/types.ts";
import { startRun } from "./helpers/run.ts";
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

type Options = {
	git?: boolean;
	policy?: Partial<SwarmPolicy>;
	monotonic?: () => number;
	session?: string;
	userThere?: boolean;
};
/** What the session's agent was given of the board's, and the turn that this starts. */
type Given = { posts: BoardEntry[]; triggerTurn: boolean; resumed?: string };

/**
 * A run with no coordinator, whose monitor looks often. It keeps what the user's session is told. The
 * test is that session: it says when a turn of its starts and ends (setSessionBusy).
 */
function run(team: string[], { git = true, policy, monotonic, session, userThere = false }: Options = {}) {
	const cwd = folder(git);
	const role = (id: string) => (id === "verifier" ? ("verifier" as const) : ("worker" as const));
	const plan = buildPlan(
		{
			id: "csv",
			goal: "Parse CSV",
			members: team.map((id) => ({ id, role: role(id), brief: `The work of ${id}` })),
		},
		MODEL,
		{ git, coordinator: false, ...(session ? { session } : {}) },
	);
	const given: Given[] = [];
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
		userThere,
		onEnd: (r) => ends.push(r),
		onSessionPosts: (posts, turn) => given.push({ posts, ...turn }),
	});
	live.push(c);
	const posts = () => c.board.entries;
	return {
		c,
		cwd,
		given,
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
		// Nobody wrote to the session's agent, so the run started no turn there.
		expect(r.given).toEqual([]);
		// The user gave the briefs, and nobody is a coordinator in it.
		const briefs = r.posts().filter((e) => e.kind === "brief");
		expect(briefs.map((e) => [e.from, ...e.to])).toEqual([
			["user", "worker-1"],
			["user", "worker-2"],
			["user", "verifier"],
		]);
		expect(JSON.stringify(r.posts())).not.toContain("coordinator");
		expect(Object.keys(end!.members).sort()).toEqual(["default", "verifier", "worker-1", "worker-2"]);
		const everyone = ["default", "worker-1", "worker-2", "verifier", "monitor"];
		expect(r.c.snapshot().members.map((m) => m.id)).toEqual(everyone);
		expect(JSON.parse(readFileSync(join(r.c.runDir, "plan.json"), "utf8"))).toMatchObject({ noCoordinator: true });
		const { system } = stub.requests.slice(from).find((x) => x.member === "worker-1")!;
		expect(system).toContain("This run has no coordinator. Your brief comes from the user, who may be away.");
		expect(system).toContain("It ends by itself once every task has its result, the work is signed off");
		expect(system).toContain("@default is the agent of the user's own Pi session.");
	}, 90_000);

	it("has the agent of the user's session in it as any other: its files, its key, and a turn for what is written to it", async () => {
		for (const [session, id] of [
			[undefined, "default"],
			["ana", "ana"],
		] as const) {
			const r = run(["worker-1"], session ? { session } : {});
			todo = {
				"worker-1": [
					{ call: says("tabs or spaces?", { to: [id] }) },
					{ when: () => r.by(id, "message").length > 0, ...r.land() },
					{ call: result("reader.py reads the rows.") },
				],
			};
			// The run starts in a turn that the user began, and what is for the session waits for it to end.
			r.c.setSessionBusy(true);
			await r.c.start();
			await until(() => r.by("worker-1", "message").length > 0);
			await new Promise((done) => setTimeout(done, 600));
			expect(r.given).toEqual([]);

			const fs = await Client.dial(r.c.addr, { uname: "observer" });
			try {
				expect((await fs.readdir("agents")).map((d) => d.name)).toEqual([id, "worker-1"]);
				const own = (await fs.readdir(`agents/${id}`)).map((d) => d.name).sort();
				expect(own).toEqual((await fs.readdir("agents/worker-1")).map((d) => d.name).sort());
				const keyOf = publicKeyOf(id, env)!;
				const card = await fs.readText(`agents/${id}/card`);
				expect(card).toMatch(new RegExp(`^agent=${id} name=${id} version=\\S+ pubkey=${keyOf}\\n`));
				expect(card).toContain("The agent of the user's own Pi session");
				expect(await fs.readText(`agents/${id}/signed`)).toContain(keyOf);
				// Other runs and computers can tell whose session it is.
				const up = agentsUp(Registry.forAgentDir(env.PI_CODING_AGENT_DIR!));
				expect(up.map((a) => [a.id, a.session]).sort()).toEqual(
					[
						[id, true],
						["worker-1", undefined],
					].sort(),
				);
				expect(await fs.readText(`agents/${id}/status`)).toMatch(`agent=${id} role=session state=working cursor=0 `);

				r.c.setSessionBusy(false);
				await until(() => r.given.length > 0);
				expect(r.given).toEqual([{ posts: r.by("worker-1", "message"), triggerTurn: true }]);
				// That turn is the run's: it is charged with it, and does not end before it.
				r.c.setSessionBusy(true);
				r.c.recordSessionUsage({ ...ZERO_USAGE, costUsd: 0.5 });
				expect(r.c.sessionAtWork).toBe(true);
				r.c.post({ text: "@worker-1 tabs", ref: r.by("worker-1", "message")[0]!.seq });
				await until(() => r.by("worker-1", "result").length > 0);
				const mine = r.by(id, "message")[0]!;
				expect(mine.nostr!.pubkey).toBe(keyOf);
				expect(parseEntry(await fs.readText(`board/${mine.seq}`))).toMatchObject({ from: id, to: ["worker-1"] });
			} finally {
				fs.close();
			}
			await new Promise((done) => setTimeout(done, 900));
			expect(r.ends).toEqual([]);
			r.c.setSessionBusy(false);
			await until(() => r.ends.length > 0);
			expect(r.ends[0]).toMatchObject({ outcome: "done", members: { [id]: { costUsd: 0.5, posts: 1 } } });
			expect(r.given).toHaveLength(1);
			// The default agent's SOUL.md and memory.md are the project's: here it has its key alone.
			expect(existsSync(join(homeOf(id, env), "memory.md"))).toBe(id !== "default");
			// It knows the team from now on, as any agent does.
			expect(readFileSync(join(homeOf(id, env), "contacts"), "utf8")).toContain("worker-1");
		}
	}, 120_000);

	it("neither waits for what the user asks their own session, nor counts it, nor starts it again", async () => {
		const r = run(["worker-1"], { policy: { resumeDelaysS: [0.1] } });
		todo = {
			"worker-1": [
				{ call: says("@default are you there?") },
				{ when: () => r.given.length > 1, ...r.land() },
				{ call: result("reader.py reads the rows.") },
			],
		};
		await r.c.start();
		await until(() => r.given.length > 0);
		const [first] = r.given;
		// The model's API cuts the run's own turn short: it is resumed, with its posts.
		r.c.setSessionBusy(true);
		r.c.setSessionBusy(false, "503 the model is overloaded");
		await until(() => r.given.length > 1);
		expect(r.given[1]).toMatchObject({ posts: first!.posts, triggerTurn: true, resumed: expect.any(String) });
		r.c.setSessionBusy(true);
		r.c.recordSessionUsage({ ...ZERO_USAGE, costUsd: 0.25 });
		r.c.setSessionBusy(false);

		// One that the user began, and that has read nothing of the run's, is theirs to begin again.
		r.c.setSessionBusy(true);
		expect(r.c.sessionAtWork).toBe(false);
		r.c.recordSessionUsage({ ...ZERO_USAGE, costUsd: 3 });
		r.c.setSessionBusy(false, "503 the model is overloaded");
		await new Promise((done) => setTimeout(done, 500));
		expect(r.given).toHaveLength(2);

		// And the run ends while another one of theirs is still going.
		r.c.setSessionBusy(true);
		await until(() => r.ends.length > 0);
		r.c.recordSessionUsage({ ...ZERO_USAGE, costUsd: 4 });
		r.c.setSessionBusy(false);
		expect(r.ends[0]).toMatchObject({ outcome: "done" });
		expect(r.c.results!.members.default).toMatchObject({ costUsd: 0.25 });
	}, 90_000);

	it("asks the session's agent once for work that it was given and ended its turn on", async () => {
		const r = run(["worker-1"]);
		todo = {
			"worker-1": [
				r.land(),
				{ call: says("Which rows does the user have open?", { kind: "brief", to: ["default"] }) },
				{ when: () => r.given.length > 2, call: result("reader.py reads the rows.", { ref: 1 }) },
			],
		};
		// Its model says nothing on the board, whatever it is given.
		const turn = async (n: number) => {
			await until(() => r.given.length === n);
			r.c.setSessionBusy(true);
			r.c.setSessionBusy(false);
		};
		await r.c.start();
		await turn(1);
		await turn(2);
		const asked = r.asked().map((e) => [e.to, e.text.split("\n").filter((l) => l.startsWith("- "))]);
		const brief = r.by("worker-1", "brief")[0]!.seq;
		// worker-1's own task waits for that part of it, so it is not asked for anything.
		const lacks = `- #${brief} has no result: default goes on with it, or posts what came of it with kind result and ref ${brief}.`;
		expect(asked).toEqual([[["default"], [lacks]]]);
		// Nothing came of it, so the run cannot go on, and says so.
		await until(() => r.ends.length > 0);
		expect(r.given).toHaveLength(2);
		expect(r.ends[0]).toMatchObject({ outcome: "stopped" });
		expect(r.ends[0]!.summary).toContain(`#${brief} has no result: @default goes on with it`);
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

	it("signs off by what an agent found in work that it was sent a copy of, and not in what it only came across", async () => {
		const r = run(["worker-1", "worker-2", "verifier"], { policy: { resumeDelaysS: [] } });
		const [look] = r.check(() => r.by("worker-1", "result").length > 0, "");
		const [asked, sent] = [
			() => r.posts().some((e) => e.text.includes("may I check it")),
			() => r.posts().some((e) => e.copy !== undefined),
		];
		const from = stub.requests.length;
		todo = {
			// Its handoff wakes the other one, and asks for nothing. Its work is on the team's branch for all to see.
			"worker-1": [
				r.land(),
				{ call: result("reader.py reads the rows, @worker-2.") },
				{ when: asked, call: says("@worker-2 please do", { copy: true }) },
			],
			"worker-2": [
				{ call: result("Nothing to write.") },
				look!,
				{ call: result("It prints 1.", { review: "good", ref: 1 }) },
				{ call: says("@worker-1 may I check it? Then send me a copy") },
				// It first leaves out which work it means, and is told how to say it.
				{ when: sent, call: result("It prints 1.", { review: "good" }) },
				{ call: result("It prints 1.", { review: "good", ref: 1 }) },
			],
			verifier: [{ call: { tool: "bash", args: { command: "kill -9 $PPID" } } }],
		};
		await r.c.start();
		await until(() => r.ends.length > 0);
		// The run had to ask nobody for anything.
		expect(r.asked()).toEqual([]);
		const told = JSON.stringify(stub.requests.slice(from).filter((x) => x.member === "worker-2"));
		expect(told).toContain(
			"Post not sent: @worker-1 has not opened its work to you, and nobody reviews work that is not open to them. Ask @worker-1 to send you a copy",
		);
		expect(told).toContain("Post not sent: this does not say which work you checked.");
		const found = r.by("worker-2", "result").slice(1);
		expect(found).toMatchObject([{ to: ["worker-1"], ref: 1, review: expect.stringMatching(/^good [0-9a-f]{40}$/) }]);
		expect(r.ends[0]).toMatchObject({ outcome: "done" });
		expect(r.ends[0]!.summary).toContain("- @worker-2, #2: Nothing to write.\n");
		expect(r.ends[0]!.summary).toContain("- @worker-2's review of #1 (good): It prints 1.\n");
	}, 90_000);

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
			await until(() => alone.c.snapshot().members.find((m) => m.id === "worker-1")!.state === "working");
			lose("worker-1");
			await until(() => alone.ends.length > 0);
			expect(alone.ends[0]!.outcome).toBe("stopped");
			expect(alone.ends[0]!.cannotGoOn).toMatchObject({
				reason: "no worker or verifier is running any more, so no one can be woken",
				missing: ["@worker-1 is not running any more, and #1 has no result."],
			});

			// The agent of the user's session signs in their own Pi, as they do: the run ends with its key.
			rmSync(revoked.path);
			const ours = run(["worker-1"]);
			todo = { "worker-1": [stuck] };
			await ours.c.start();
			lose("default");
			await until(() => ours.c.results !== undefined);
			expect(ours.c.results).toMatchObject({ outcome: "stopped" });
			expect(ours.c.results!.summary).toMatch(
				/the key of default was revoked.*, and no run goes on without it: \/swarm new-key default makes a new one/,
			);
			expect(ours.notices).toEqual([]);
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

	it("waits for the user who is there when nothing comes of asking, and goes on with what they say", async () => {
		const r = run(["worker-1"], { userThere: true });
		todo = {
			"worker-1": [
				{ call: says("Started") },
				{ when: () => r.by("user", "message").length > 0, ...r.land() },
				{ call: result("reader.py reads the rows.") },
			],
		};
		await r.c.start();
		await until(() => r.notices.length > 0);
		expect(r.notices[0]).toMatch(
			/^Nobody is at work: the run waits\.\n- #1 has no result: [\s\S]*\n\nWrite to an agent by its name, as in @worker-1 …, or end the run with \/swarm stop\.$/,
		);
		expect(r.asked()).toHaveLength(1);
		// The monitor looks again, more than once.
		await new Promise((r) => setTimeout(r, 700));
		expect(r.notices).toHaveLength(1);
		expect(r.ends).toEqual([]);
		r.c.board.postSync("user", { to: ["worker-1"], text: "read it from rows.csv" });
		await until(() => r.ends.length > 0);
		expect(r.ends[0]).toMatchObject({ outcome: "done" });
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
				// It reads the answer, and does nothing with it until it is asked for its part.
				{ when: () => r.asked().length > 0, call: result("writer.py is not needed.") },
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
		expect(r.asked()).toEqual([]);
		// Once it is answered, the question holds nothing: the run asks worker-2, and not the user, for what is missing.
		r.c.board.postSync("user", { text: "@worker-2 none", to: ["worker-2"], toOnly: true });
		await until(() => r.ends.length > 0);
		expect(r.ends[0]).toMatchObject({ outcome: "done" });
		expect(r.asked().map((e) => e.to)).toEqual([["worker-2"]]);
		expect(r.notices).toHaveLength(2);
	}, 90_000);

	it("waits for the answer of an agent outside the run while it may come, and says so once", async () => {
		const dir = env.PI_CODING_AGENT_DIR!;
		const registry = Registry.forAgentDir(dir);
		const other = { dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir }, registry, remove() {} };
		const docs = await startRun(other, ["tester"], { project: "/home/me/docs" });
		const notice = (r: ReturnType<typeof run>) =>
			[
				"Nobody is at work: the run waits.",
				`- worker-1 waits for tester's answer to #${r.by("worker-1", "message")[0]!.seq}, from outside this run.`,
				"",
				"Write to an agent by its name, as in @worker-1 …, or end the run with /swarm stop.",
			].join("\n");
		const asks = (r: ReturnType<typeof run>, when: () => boolean) => {
			todo = {
				"worker-1": [
					{ call: says("@tester which delimiter do I write?") },
					{ when, ...r.land() },
					{ call: result("reader.py reads the rows.") },
				],
			};
			return r.c.start();
		};
		try {
			const r = run(["worker-1"]);
			await asks(r, () => r.by("tester", "message").length > 0);
			await until(() => r.notices.length > 0);
			expect(r.notices).toEqual([notice(r)]);
			// Rounds go by, and nobody is pressed for what waits for the answer.
			const requests = stub.requests.length;
			await new Promise((done) => setTimeout(done, 1200));
			expect([r.notices.length, r.asked(), stub.requests.length]).toEqual([1, [], requests]);
			await docs.member("tester").post({ to: ["worker-1"], text: "a comma" });
			await until(() => r.ends.length > 0);
			expect(r.ends[0]).toMatchObject({ outcome: "done" });
			expect([r.notices.length, r.asked()]).toEqual([1, []]);

			// Once that one's run is over, no answer comes: the run asks worker-1 for its part.
			const late = run(["worker-1"]);
			await asks(late, () => late.asked().length > 0);
			await until(() => late.notices.length > 0);
			expect(late.notices).toEqual([notice(late)]);
			expect(late.asked()).toEqual([]);
			await docs.end();
			await until(() => late.ends.length > 0);
			expect(late.ends[0]).toMatchObject({ outcome: "done" });
			expect(late.asked().map((e) => e.to)).toEqual([["worker-1"]]);
		} finally {
			await docs.end();
		}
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
		// The word that the run ends is for those who work in it.
		const word = late.posts().find((e) => /^The run is ending/.test(e.text));
		expect(word!.to).toEqual(["worker-1"]);
		expect(late.given).toEqual([]);
	}, 90_000);

	it("ends a while after its time limit though a member is still at work, and says what is missing", async () => {
		let skipped = 0;
		const r = run(["worker-1"], {
			policy: { timeLimitMinutes: 60, warnMinutes: 10, finalMinutes: 5 },
			monotonic: () => performance.now() + skipped * 60_000,
		});
		todo = { "worker-1": [{ call: { tool: "bash", args: { command: "sleep 85" } } }] };
		const at = () => r.c.snapshot().members.find((m) => m.id === "worker-1")?.state;
		await r.c.start();
		await until(() => at() === "tool");
		skipped = 61;
		await until(() => r.posts().some((e) => /^The run is ending/.test(e.text)));
		// It has the last minutes to end its turn.
		await new Promise((done) => setTimeout(done, 700));
		expect([at(), r.ends.length]).toEqual(["tool", 0]);
		skipped = 67;
		await until(() => r.ends.length > 0);
		expect(r.ends[0]).toMatchObject({
			outcome: "stopped",
			summary:
				"Time limit reached, and this is missing:\n- worker-1 is still working (a turn is in progress).\n- #1 has no result: worker-1 goes on with it, or posts what came of it with kind result and ref 1.",
		});
	}, 60_000);

	it("the user's stop is told to nobody as an end of its own", async () => {
		const r = run(["worker-1"]);
		await r.c.start();
		await r.c.stop();
		expect(r.c.results).toMatchObject({ outcome: "stopped" });
		await new Promise((done) => setTimeout(done, 600));
		expect(r.ends).toEqual([]);
	}, 60_000);
});
