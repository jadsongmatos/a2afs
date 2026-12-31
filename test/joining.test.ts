// An agent that joins a run that is going, with real Pi processes and a scripted stub model. Nothing of
// it is there before the user says yes; after that it is a member like those the run started with.
// test/suggestion.test.ts has the rules for suggesting one, without Pi.
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { loadContacts } from "../src/contacts.ts";
import {
	type ControllerOptions,
	type FinishRefusal,
	type RunResults,
	SwarmController,
} from "../src/controller/controller.ts";
import { publicKeyOf } from "../src/identity.ts";
import { checkCard } from "../src/introduction.ts";
import { Client } from "../src/ninep/client.ts";
import { NONE } from "../src/ninep/server.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import { type AgentAsk, type Decision, suggestionText } from "../src/suggestion.ts";
import { sessionPrompt } from "../src/teamwork.ts";
import type { BoardEntry, SwarmPlan } from "../src/types.ts";
import { FUSE } from "./helpers/fuse.ts";
import { copiesSent, type Step, StubModel, type StubRequest, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const PI = { command: process.execPath, args: [CLI] };
const WAIT: Step = { tool: "swarm_wait" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 30_000): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(50);
	}
}

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function project(inGit: boolean): string {
	const cwd = mkdtempSync(join(tmpdir(), "swarm-join-project-"));
	writeFileSync(join(cwd, "README.md"), "hi\n");
	if (!inGit) return cwd;
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "config", "user.email", "t@example.com");
	git(cwd, "config", "user.name", "t");
	git(cwd, "add", ".");
	git(cwd, "commit", "-qm", "init");
	return cwd;
}

function plan(inGit: boolean): SwarmPlan {
	const folder = { kind: "folder" as const };
	return {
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
				workspace: inGit ? { kind: "worktree", branch: "swarm/worker-1" } : folder,
				brief: "Build reader.py",
			},
			{
				id: "verifier",
				role: "verifier",
				workspace: inGit ? { kind: "readonly" } : folder,
				brief: "Verify the work",
			},
			{ id: "monitor", role: "monitor", workspace: { kind: "none" }, brief: "rules" },
		],
	};
}

/** What each test leaves running, stopped after it even when an assertion fails first. */
const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
	for (const stop of cleanup.splice(0).reverse()) await Promise.resolve(stop()).catch(() => {});
});

/** Every path under `root` with a part of its name that is `name` alone, or `name` and a dot. */
function namedAfter(root: string, name: string, at = ""): string[] {
	return readdirSync(join(root, at), { withFileTypes: true }).flatMap((e) => {
		const path = join(at, e.name);
		if (e.name === name || e.name.startsWith(`${name}.`)) return [path];
		return e.isDirectory() ? namedAfter(root, name, path) : [];
	});
}

/** A run of worker-1 and verifier, each with the reply `script` gives it, or else it parks. */
async function run(
	script: (r: StubRequest, c: SwarmController) => Step | undefined,
	opts: Partial<Omit<ControllerOptions, "policy">> & {
		policy?: Partial<SwarmPolicy>;
		inGit?: boolean;
		/** Without a screen, there is no one to ask. */
		screen?: boolean;
	} = {},
) {
	const { policy, inGit = true, screen = true, ...extra } = opts;
	const stub = new StubModel((r) => script(r, c) ?? WAIT);
	const url = await stub.start();
	cleanup.push(() => stub.stop());
	const home = mkdtempSync(join(tmpdir(), "swarm-join-home-"));
	const env = stubAgentEnv(home, url);
	const agentFolder = env.PI_CODING_AGENT_DIR!;
	const cwd = project(inGit);
	/** What the user was asked, and how they answer. */
	const asked: { ask: AgentAsk; signal: AbortSignal; say(d?: Decision): void }[] = [];
	/** The members whose process was started. */
	const started: string[] = [];
	const mentions: BoardEntry[] = [];
	const notices: string[] = [];
	const c: SwarmController = new SwarmController({
		cwd,
		plan: plan(inGit),
		policy: { ...DEFAULT_POLICY, ...policy },
		memberExtension: resolve("src/member.ts"),
		env,
		monitorIntervalMs: 60_000,
		finishGraceMs: 0,
		onNotice: (t) => notices.push(t),
		// No session here: an admitted coordinator turn settles at once.
		onSessionPosts: (e, o) => {
			mentions.push(...e);
			if (o.triggerTurn) setTimeout(() => c.setSessionBusy(false), 0);
		},
		...(screen
			? {
					onSuggestion: (ask: AgentAsk, signal: AbortSignal) =>
						new Promise<Decision | undefined>((say) => {
							asked.push({ ask, signal, say });
							signal.addEventListener("abort", () => say(undefined), { once: true });
						}),
				}
			: {}),
		...extra,
		pi: (m) => {
			started.push(m.id);
			return typeof extra.pi === "function" ? extra.pi(m) : PI;
		},
	});
	cleanup.push(() => c.stop());
	const dial = async (addr: string, uname: string) => {
		const client = await Client.dial(addr, { uname });
		cleanup.push(() => client.close());
		return client;
	};

	/** Where on this host, and in the run, agent `id` is to be found. */
	async function traces(id: string): Promise<string[]> {
		const members = (file: string) => {
			const kept = JSON.parse(readFileSync(join(c.runDir, file), "utf8"));
			return (Array.isArray(kept) ? kept : kept.members).map((m: { id: string }) => m.id);
		};
		const files = async () => {
			const none = await dial(c.addr, NONE);
			const here = [...(await none.readdir("agents")), ...(await none.readdir("contacts"))].map((d) => d.name);
			return [...here, ...(await none.readText("ndb")).split(/\s/)].some((w) => w === id || w === `agent=${id}`);
		};
		const checks: [string, boolean][] = [
			["process", started.includes(id)],
			["roster", c.board.roster.includes(id)],
			["snapshot", c.snapshot().members.some((m) => m.id === id)],
			["plan.json", members("plan.json").includes(id)],
			["members.json", members("members.json").includes(id)],
			["registry", readFileSync(join(agentFolder, "ndb", "presence"), "utf8").includes(`agent=${id} `)],
			["branches", inGit && readFileSync(join(c.runDir, "branches"), "utf8").includes(`/${id}\n`)],
			["files", !c.results && (await files())],
			...[...namedAfter(home, id), ...namedAfter(cwd, id)].map((p): [string, boolean] => [p, true]),
		];
		return checks.filter(([, there]) => there).map(([what]) => what);
	}
	const view = (id: string) => c.snapshot().members.find((m) => m.id === id);
	return {
		c,
		cwd,
		env,
		agentFolder,
		stub,
		asked,
		started,
		mentions,
		notices,
		dial,
		traces,
		view,
		parked: (id: string) => view(id)?.state === "waiting" && /^parked/.test(view(id)!.activity) && view(id)!.wakes > 0,
		/** The board's posts whose text matches. */
		posts: (re: RegExp) => c.board.entries.filter((e) => re.test(e.text)),
		/** The requests `id` made to the model in its n-th turn, from 0. */
		turn: (id: string, n: number) => stub.requests.filter((r) => r.member === id && r.turn === n),
	};
}

const DOCS = {
	id: "docs",
	role: "worker" as const,
	why: "nobody owns the docs",
	brief: "Write DOCS.md, land it, then tell @verifier.",
};

/** The replies of a member's n-th turn, one after another; then it parks. */
const does = (r: StubRequest, member: string, turn: number, steps: Step[]): Step | undefined =>
	r.member === member && r.turn === turn ? steps[r.step] : undefined;

/** What the tools of a turn answered, as its last request to the model has it. */
const results = (rs: StubRequest[]): string => {
	const messages = rs.at(-1)?.messages ?? [];
	const prompt = messages.findLastIndex((m) => m.role === "user");
	return messages
		.slice(prompt)
		.filter((m) => m.role === "tool")
		.map((m) => JSON.stringify(m.content))
		.join("\n");
};

describe("an agent that joins a run", () => {
	it("is nowhere before the user says yes, and then works like one that started the run", async () => {
		const t = await run(
			(r, c) =>
				does(r, "worker-1", 0, [{ tool: "suggest_agent", args: DOCS }]) ??
				does(r, "worker-1", 1, [
					{ tool: "read_board" },
					{ tool: "whois", args: { name: "docs" } },
					{ tool: "bash", args: { command: `git checkout swarm/${c.runId}/docs` } },
					{ tool: "post_message", args: { text: "Welcome, @docs: reader.py has a docstring to start from." } },
				]) ??
				does(r, "docs", 0, [
					{ tool: "read_board" },
					{
						tool: "bash",
						args: {
							command: `cat reader.py && echo '# Docs' > DOCS.md && git add DOCS.md && git commit -qm docs && git push -q . HEAD:${c.branch} && echo landed`,
						},
					},
					{ tool: "post_message", args: { text: "DOCS.md is landed. @verifier please check it", kind: "result" } },
				]) ??
				does(r, "verifier", 1, [
					{ tool: "bash", args: { command: "cat DOCS.md" } },
					{
						tool: "post_message",
						args: {
							text: `@coordinator signed off on ${/Your checkout is now at (\w+)/.exec(r.lastUser)?.[1]}`,
							kind: "result",
						},
					},
				]),
			{ policy: { userPosts: "direct" } },
		);
		await t.c.start();
		// What the team landed before the agent came: it starts from there.
		await until(() => t.parked("worker-1") && t.parked("verifier"), "both parked");
		const wt = join(t.c.runDir, "worktrees", "worker-1");
		writeFileSync(join(wt, "reader.py"), '"""Reads."""\n');
		git(wt, "add", ".");
		git(wt, "commit", "-qm", "reader");
		git(wt, "push", "-q", ".", `HEAD:${t.c.branch}`);
		// Clients that are connected already: a member's like, and the user's shell.
		const early = await t.dial(t.c.addr, NONE);
		const shell = await t.dial(`unix!${t.c.userSocket}`, "user");

		// The question is with the user, and worker-1's turn did not wait for it.
		expect(t.asked.map((a) => a.ask)).toEqual([
			{
				by: "worker-1",
				member: {
					id: "docs",
					role: "worker",
					workspace: { kind: "worktree", branch: `swarm/${t.c.runId}/docs` },
					brief: DOCS.brief,
				},
				why: DOCS.why,
				known: false,
				seq: t.posts(/suggests a new agent/)[0]!.seq,
			},
		]);
		expect(await t.traces("docs")).toEqual([]);

		const wakes = t.view("verifier")!.wakes;
		t.asked[0]!.say({ add: true });
		await until(() => t.posts(/has joined the run/).length > 0, "docs on the team");
		// It is everywhere a member is, for clients that were connected before it came too.
		const there = await t.traces("docs");
		expect(there).toEqual(
			expect.arrayContaining([
				...["process", "roster", "snapshot", "plan.json", "members.json", "registry", "branches", "files"],
				".pi/agent/agents/docs",
				...["worktrees", "scratch"].map((d) => `.pi/swarms/${t.c.runId}/${d}/docs`),
				`.git/refs/heads/swarm/${t.c.runId}/docs`,
			]),
		);
		expect(t.c.board.roster).toEqual(["coordinator", "worker-1", "verifier", "docs", "monitor"]);
		expect((await early.readdir("agents/docs")).map((d) => d.name)).toEqual([
			"card",
			"signed",
			"status",
			"ns",
			"post",
			"ctl",
		]);
		expect(await early.readText("agents/docs/card")).toMatch(/^agent=docs /);
		expect(await early.readText("contacts/docs")).toContain(publicKeyOf("docs", t.env));
		expect(await early.ask("cs", "a2a!docs")).toBe(`${t.c.addr} docs\n`);
		expect((await shell.readdir("agents")).map((d) => d.name)).toContain("docs");
		await shell.writeFile("agents/docs/post", "Please keep it short.\n");

		await until(() => t.mentions.some((e) => e.from === "verifier"), "the sign-off", 60_000);
		await until(() => t.c.idle(), "everyone idle");
		// It has signed its card, which it could not do before it was a member.
		const signed = { agent: "docs", pubkey: publicKeyOf("docs", t.env) };
		expect(checkCard(await early.readText("agents/docs/signed"))).toMatchObject(signed);
		const [brief] = t.c.board.entries.filter((e) => e.kind === "brief" && e.to[0] === "docs");
		const [joined] = t.posts(/has joined the run/);
		expect(brief).toMatchObject({ from: "coordinator", text: DOCS.brief, wake: ["docs"] });
		expect(joined).toMatchObject({
			from: "system",
			to: ["worker-1"],
			ref: t.asked[0]!.ask.seq,
			text: `docs (worker) has joined the run: the user said yes to worker-1's suggestion (#${t.asked[0]!.ask.seq}). Its brief is #${brief!.seq}.`,
		});
		// Its brief names the verifier, and does not wake it: only the work that landed does.
		expect(t.view("verifier")!.wakes).toBe(wakes + 1);

		// The newcomer knows the team, its brief, and what the team landed.
		const [first] = t.turn("docs", 0);
		expect(first!.system).toContain("You are @docs");
		for (const mate of ["@coordinator (coordinator)", "@worker-1 (worker)", "@verifier (verifier)"])
			expect(first!.system).toContain(mate);
		expect(first!.lastUser).toContain(`#${brief!.seq}`);
		const read = results(t.turn("docs", 0));
		for (const e of [t.posts(/suggests a new agent/)[0]!, brief!, joined!]) expect(read).toContain(`#${e.seq} @`);
		expect(read).toContain("Reads.");
		expect(read).toContain("landed");

		// Whoever was there learns it at their next read, and the name works at once.
		const known = results(t.turn("worker-1", 1));
		expect(t.turn("worker-1", 1)[0]!.lastUser).toContain(`#${joined!.seq}`);
		expect(known).toContain(`#${joined!.seq} @system`);
		expect(known).toContain("@docs is in this run");
		expect(known).toContain("@docs is new to you");
		// Its branch is a teammate's for a guard that started before it.
		expect(known).toContain(`Refused: git checkout swarm/${t.c.runId}/docs would move your checkout off your branch`);
		// Both posts for it reach it, at its next turn or as it parks: the one that names it, and the user's.
		const given = () => JSON.stringify(t.stub.requests.filter((r) => r.member === "docs").at(-1)!.messages);
		const forDocs = t.posts(/^Welcome, @docs|^Please keep it short/);
		expect(forDocs.map((e) => [e.from, e.to])).toEqual(
			expect.arrayContaining([
				["user", ["docs"]],
				["worker-1", ["docs"]],
			]),
		);
		await until(() => t.parked("docs") && forDocs.every((e) => given().includes(`#${e.seq}`)), "docs given its posts");
		// Both sides keep each other as contacts.
		const contacts = (id: string) => loadContacts(id, t.env).map((x) => x.name);
		expect(contacts("docs").sort()).toEqual(["coordinator", "monitor", "system", "user", "verifier", "worker-1"]);
		for (const id of ["worker-1", "verifier", "coordinator"]) expect(contacts(id)).toContain("docs");
		expect(loadContacts("worker-1", t.env).find((x) => x.name === "docs")?.runs).toBe(1);

		const r = (await t.c.finish("Done")) as RunResults;
		expect(r).toMatchObject({ outcome: "done", worktrees: { kept: [] } });
		expect(r.members.docs!.costUsd).toBeGreaterThan(0);
		expect(git(t.cwd, "show", `${t.c.branch}:DOCS.md`)).toBe("# Docs");
		expect(existsSync(join(t.c.runDir, "worktrees", "docs"))).toBe(false);
		expect(readFileSync(join(t.agentFolder, "ndb", "presence"), "utf8")).not.toContain("agent=docs");
	}, 120_000);

	it("leaves no trace when the user refuses it, and the agent that suggested it learns why", async () => {
		const refused = { ...DOCS, id: "writer", why: "please" };
		const t = await run(
			(r) =>
				does(r, "worker-1", 0, [
					{ tool: "suggest_agent", args: { ...DOCS, id: "verifier" } },
					{ tool: "suggest_agent", args: { ...DOCS, id: "user" } },
					{ tool: "suggest_agent", args: { ...DOCS, brief: " " } },
					{ tool: "suggest_agent", args: DOCS },
					{ tool: "suggest_agent", args: { ...DOCS, id: "tests", brief: "Write tests" } },
				]) ??
				does(r, "worker-1", 1, [{ tool: "read_board" }, { tool: "suggest_agent", args: refused }]) ??
				undefined,
		);
		await t.c.start();
		await until(() => t.asked.length === 1 && t.parked("worker-1"), "the question");
		const said = results(t.turn("worker-1", 0));
		expect(said).toContain("Refused: @verifier is taken");
		expect(said).toContain("Refused: @user is a name swarmfs uses itself");
		expect(said).toContain("Refused: it needs a brief");
		expect(said).toContain("The user has your suggestion of docs, and decides");
		expect(said).toContain("Refused: the user has one to decide already, docs, from you");
		expect(await t.traces("docs")).toEqual([]);

		t.asked[0]!.say({ add: false, reason: "the README says enough" });
		await until(() => t.turn("worker-1", 1).length > 0 && t.parked("worker-1"), "worker-1 told");
		const [no] = t.posts(/^The user said no/);
		expect(no).toMatchObject({ from: "system", to: ["worker-1"], ref: t.asked[0]!.ask.seq });
		const seq = t.asked[0]!.ask.seq;
		expect(no!.text).toBe(
			`The user said no to a new agent, docs (#${seq}): the README says enough. Go on with the team as it is.`,
		);
		expect(t.turn("worker-1", 1)[0]!.lastUser).toContain(`New posts for you on the swarm board: #${no!.seq}.`);
		// The same work under another name is what the user refused.
		expect(results(t.turn("worker-1", 1))).toContain(`the user refused this one already (#${seq})`);
		expect(t.asked).toHaveLength(1);
		expect(await t.traces("docs")).toEqual([]);
		expect(await t.traces("writer")).toEqual([]);
		const r = await t.c.stop();
		expect(Object.keys(r.members).sort()).toEqual(["coordinator", "verifier", "worker-1"]);
		expect(await t.traces("docs")).toEqual([]);
	}, 60_000);

	it("is refused, with the reason, when there is no screen to ask the user on", async () => {
		const t = await run((r) => does(r, "worker-1", 0, [{ tool: "suggest_agent", args: DOCS }]), { screen: false });
		await t.c.start();
		await until(() => t.parked("worker-1") && t.parked("verifier"), "both parked");
		expect(results(t.turn("worker-1", 0))).toContain(
			"the answer is no: only the user can add an agent, and there is no screen to ask them on",
		);
		expect(t.posts(/suggests/)).toEqual([]);
		expect(await t.traces("docs")).toEqual([]);
		await expect(t.c.suggestions.add(DOCS)).rejects.toThrow("no screen");
	}, 60_000);

	it("is not even offered to the agents when the user's settings say none", async () => {
		const t = await run(() => undefined, { policy: { suggestAgents: 0 } });
		await t.c.start();
		await until(() => t.turn("worker-1", 0).length > 0, "worker-1's request");
		expect(t.turn("worker-1", 0)[0]!.tools.map((x) => x.name)).not.toContain("suggest_agent");
		expect(() => t.c.suggestions.suggest("coordinator", DOCS)).toThrow("takes no suggestions");
	}, 60_000);

	it("comes by the coordinator's suggestion, or the user's own word, and can be stopped and replaced", async () => {
		const t = await run(() => undefined, { policy: { suggestAgents: 1 } });
		await t.c.start();
		await until(() => t.parked("worker-1") && t.parked("verifier"), "both parked");
		t.c.suggestions.suggest("coordinator", DOCS);
		// The user's own goes first, with the coordinator's still open, and does not count as one.
		const own = t.c.suggestions.add({ id: "tests", role: "worker", why: "", brief: "Write the tests" });
		expect(t.asked.map((a) => [a.ask.by, a.ask.member.id])).toEqual([
			["coordinator", "docs"],
			[undefined, "tests"],
		]);
		t.asked[1]!.say({ add: true });
		await own;
		expect(t.posts(/^tests \(worker\) has joined the run: the user added it\. Its brief is #\d+\.$/)).toHaveLength(1);
		expect(t.mentions).toEqual([]);
		t.asked[0]!.say({ add: true, brief: "Write DOCS.md in Portuguese" });
		await until(() => t.mentions.length > 0, "the coordinator woken by the answer");
		expect(t.mentions.map((e) => e.text)).toEqual([
			expect.stringMatching(/^docs \(worker\) has joined .* user edited\.$/),
		]);
		expect(t.notices).toEqual(["tests (worker) has joined the run.", "docs (worker) has joined the run."]);
		// The second knows the first, and has the brief as the user left it.
		await until(() => t.parked("docs") && t.parked("tests"), "both newcomers parked");
		expect(t.turn("docs", 0)[0]!.system).toContain("@tests (worker)");
		expect(t.turn("docs", 0)[0]!.system).toContain("Write DOCS.md in Portuguese");
		expect(sessionPrompt(t.c.facts())).toContain("@docs (worker)");

		await t.c.replace("docs");
		await until(() => t.view("docs")!.wakes === 2 && t.parked("docs"), "docs's fresh session");
		// The first did not know the second, which came later: a new session of its own knows the team as it is now.
		expect(t.turn("tests", 0)[0]!.system).not.toContain("@docs");
		await t.c.replace("tests");
		await until(() => t.view("tests")!.wakes === 2 && t.parked("tests"), "tests's fresh session");
		expect(t.turn("tests", 0).at(-1)!.system).toContain("@docs (worker)");
		expect(await t.c.stopMember("tests")).toBe("Stopped @tests");
		expect(t.view("tests")).toMatchObject({ state: "stopped" });
		const r = await t.c.stop();
		expect(Object.keys(r.members).sort()).toEqual(["coordinator", "docs", "tests", "verifier", "worker-1"]);
	}, 60_000);

	it("does not join a run that is ending: the question goes, and one that is starting is gone again", async () => {
		// The process of "slow" never says that it is up. (Pi's own arguments come after these.)
		const t = await run(() => undefined, {
			pi: (m) => (m.id === "slow" ? { command: "sh", args: ["-c", "exec sleep 60"] } : PI),
		});
		await t.c.start();
		await until(() => t.parked("worker-1") && t.parked("verifier"), "both parked");
		t.c.suggestions.suggest("coordinator", { ...DOCS, id: "slow" });
		t.asked[0]!.say({ add: true });
		await until(() => t.started.includes("slow"), "slow's process");
		t.c.suggestions.suggest("coordinator", DOCS);
		expect([t.c.suggestions.joining, t.c.idle()]).toEqual([["slow"], false]);
		// No member yet: it has a place to work, and is on no list of the team.
		expect(await t.traces("slow")).toEqual(
			expect.arrayContaining(["process", ".pi/agent/agents/slow", `.pi/swarms/${t.c.runId}/worktrees/slow`]),
		);
		expect(t.c.board.roster).not.toContain("slow");
		// The user said yes to it: a finish waits for it, as for any member at work.
		const refusal = (await t.c.finish("Done")) as FinishRefusal;
		expect(refusal.refused).toContain("@slow is still working (it is joining the run).");

		const from = Date.now();
		const r = await t.c.stop();
		expect(Date.now() - from).toBeLessThan(15_000);
		expect(Object.keys(r.members).sort()).toEqual(["coordinator", "verifier", "worker-1"]);
		expect(t.asked[1]!.signal.aborted).toBe(true);
		expect(t.posts(/slow|docs/).map((e) => e.text.replace(/#\d+/g, "#n"))).toEqual([
			"The coordinator suggests a new agent for this run, slow (worker): nobody owns the docs. The user decides.",
			"The coordinator suggests a new agent for this run, docs (worker): nobody owns the docs. The user decides.",
			"docs (#n) is not added: the run is over.",
			"The user said yes to slow (#n), but it could not join the run: the run is over",
		]);
		expect(await t.traces("slow")).toEqual(["process"]);
		expect(await t.traces("docs")).toEqual([]);
		expect(() => t.c.suggestions.suggest("coordinator", DOCS)).toThrow("no agent can join any more: the run is over");
	}, 60_000);

	it("does not join once the time is up, and an open question holds no finish back", async () => {
		let clock = 0;
		const t = await run(() => undefined, { policy: { timeLimitMinutes: 10 }, monotonic: () => clock });
		await t.c.start();
		await until(() => t.parked("worker-1") && t.parked("verifier"), "both parked");
		clock = 4 * 60_000;
		t.c.suggestions.suggest("coordinator", DOCS);
		expect(t.asked[0]!.ask.minutesLeft).toBe(6);
		clock = 10 * 60_000;
		// The time is up already before the monitor's next round, which ends the run.
		expect(() => t.c.suggestions.suggest("worker-1", DOCS)).toThrow("no agent can join any more: the run's time is up");
		t.c.runMonitor();
		expect(t.asked[0]!.signal.aborted).toBe(true);
		expect(t.posts(/^docs \(#\d+\) is not added: the run's time is up\.$/)).toHaveLength(1);
		await expect(t.c.suggestions.add(DOCS)).rejects.toThrow("no agent can join any more: the run's time is up");

		const u = await run(() => undefined);
		await u.c.start();
		await until(() => u.parked("worker-1") && u.parked("verifier"), "both parked");
		u.c.suggestions.suggest("coordinator", DOCS);
		const r = (await u.c.finish("Done", "the user must decide the rest")) as RunResults;
		expect(r.outcome).toBe("done");
		expect(r.earlyFinish?.unmet?.join(" ")).not.toContain("docs");
		expect(u.posts(/^docs \(#\d+\) is not added: the run is over\.$/)).toHaveLength(1);
		expect(await u.traces("docs")).toEqual([]);
	}, 60_000);

	it("may still come to a run that has no other member left, which waits for the user's answer", async () => {
		const t = await run(() => undefined);
		await t.c.start();
		await until(() => t.parked("worker-1") && t.parked("verifier"), "both parked");
		t.c.suggestions.suggest("coordinator", DOCS);
		for (const id of ["worker-1", "verifier"]) await t.c.stopMember(id);
		const asks = async (text: string) => {
			t.c.post({ text });
			return t.c.afterSessionPost();
		};
		expect(await asks("Is anyone there?")).toBeUndefined();
		t.asked[0]!.say({ add: true });
		await until(() => t.parked("docs"), "docs at work");
		expect(await asks("Is anyone there now?")).toBeUndefined();
		await t.c.stopMember("docs");
		expect(await asks("And now?")).toMatchObject({
			endTurn: true,
			note: expect.stringContaining("no worker or verifier is running any more"),
		});
		expect(t.c.results).toMatchObject({ outcome: "stopped" });
	}, 60_000);

	it("leaves nothing when its process does not start, and can be suggested again", async () => {
		let broken = true;
		const t = await run(() => undefined, {
			pi: (m) =>
				broken && !["worker-1", "verifier"].includes(m.id)
					? { command: "sh", args: ["-c", "echo no such model >&2; exit 3"] }
					: PI,
		});
		// One this host knows from earlier runs, and one it does not.
		const old = join(t.agentFolder, "agents", "old");
		mkdirSync(old, { recursive: true });
		writeFileSync(join(old, "SOUL.md"), "I write docs.\n");
		await t.c.start();
		await until(() => t.parked("worker-1") && t.parked("verifier"), "both parked");
		for (const [i, id] of ["docs", "old"].entries()) {
			t.c.suggestions.suggest("coordinator", { ...DOCS, id });
			expect(t.asked[i]!.ask.known).toBe(id === "old");
			t.asked[i]!.say({ add: true });
			await until(() => t.notices.length === i + 1, `the news of ${id}`);
			expect(t.notices[i]).toBe(`${id} could not join the run: pi exited (3): no such model`);
		}
		expect(await t.traces("docs")).toEqual(["process"]);
		expect(readdirSync(old).sort()).toEqual(["SOUL.md", "key", "memory.md", "pubkey"]);
		await until(() => t.mentions.length === 2, "the coordinator told");
		expect(t.mentions[0]!.text).toMatch(
			/^The user said yes to docs \(#\d+\), but it could not join the run: pi exited/,
		);
		expect(t.posts(/exited unexpectedly/)).toEqual([]);

		broken = false;
		t.c.suggestions.suggest("coordinator", DOCS);
		t.asked[2]!.say({ add: true });
		await until(() => t.parked("docs"), "docs at work");
	}, 60_000);
});

describe("a run that an agent joined", () => {
	const signOff = (sha: string): Step => ({
		tool: "post_message",
		args: { text: `@coordinator signed off on ${sha}`, kind: "result" },
	});

	it("needs the sign-off of a verifier that joins late too, and only that one's when the first is gone", async () => {
		const t = await run((r) =>
			["verifier", "check"].includes(r.member) && r.lastUser.includes("Your checkout is now at") && r.step < 2
				? [
						{ tool: "bash", args: { command: "cat README.md" } },
						signOff(/Your checkout is now at (\w+)/.exec(r.lastUser)![1]!),
					][r.step]
				: undefined,
		);
		await t.c.start();
		await until(() => t.parked("worker-1") && t.parked("verifier"), "both parked");
		const wt = join(t.c.runDir, "worktrees", "worker-1");
		const land = (name: string) => {
			writeFileSync(join(wt, name), "x = 1\n");
			git(wt, "add", ".");
			git(wt, "commit", "-qm", name);
			git(wt, "push", "-q", ".", `HEAD:${t.c.branch}`);
			return git(wt, "rev-parse", "--short=7", "HEAD");
		};
		const sha = land("a.py");
		void t.c.suggestions.add({ id: "check", role: "verifier", why: "", brief: "Check what lands" });
		t.asked[0]!.say({ add: true });
		await until(() => t.parked("check"), "check parked");
		// Its checkout was at the team's work from the start, and it signed that off.
		expect(git(join(t.c.runDir, "worktrees", "check"), "rev-parse", "--short=7", "HEAD")).toBe(sha);
		expect(t.c.finishRule()).toBe(
			`Call swarm_finish when @verifier and @check have signed off on a commit of \`${t.c.branch}\`, saying which commit.`,
		);
		expect((await t.c.finishCheck(0)).join("\n")).toMatch(/^@verifier has not signed off on the last commit/);
		// The next commit needs both again.
		land("b.py");
		expect(await t.c.finishCheck(0)).toEqual([
			expect.stringMatching(/^@verifier has not signed off/),
			expect.stringMatching(/^@check has not signed off/),
		]);
		await t.c.stopMember("verifier");
		expect(t.c.finishRule()).toContain("when @check has signed off");
		t.c.post({ text: "@check please check b.py" });
		await until(() => t.view("check")!.wakes === 2 && t.parked("check"), "check's second sign-off");
		expect(((await t.c.finish("Done")) as RunResults).outcome).toBe("done");
	}, 60_000);

	it("works the same outside git: a folder of its own, checked and collected with the others", async () => {
		// Once it has the copies of both, in whichever turn that is, it takes them into its folder and signs off.
		const todo: Step[] = [{ tool: "bash", args: { command: "cat reader.py DOCS.md" } }, signOff("the files")];
		let took = false;
		const check = (r: StubRequest): Step | undefined => {
			const { "worker-1": one, docs } = r.member === "verifier" ? copiesSent(r) : {};
			if (!one || !docs) return undefined;
			if (took) return todo.shift();
			took = true;
			return { tool: "bash", args: { command: `cp ${one}/reader.py ${docs}/DOCS.md .` } };
		};
		const t = await run(
			(r) =>
				does(r, "worker-1", 0, [
					{ tool: "bash", args: { command: "echo 'x = 1' > reader.py" } },
					{ tool: "post_message", args: { text: "@verifier reader.py is there", copy: true } },
					{ tool: "suggest_agent", args: { ...DOCS, brief: "Write DOCS.md, then tell @verifier." } },
				]) ??
				does(r, "docs", 1, [
					{ tool: "bash", args: { command: "echo '# Docs' > DOCS.md" } },
					{
						tool: "post_message",
						args: { text: "DOCS.md is there. @verifier please check it", kind: "result", copy: true },
					},
				]) ??
				check(r),
			{ inGit: false },
		);
		await t.c.start();
		await until(() => t.asked.length === 1 && t.parked("worker-1") && t.parked("verifier"), "the question");
		expect(t.asked[0]!.ask.member.workspace).toEqual({ kind: "folder" });
		expect(await t.traces("docs")).toEqual([]);
		t.asked[0]!.say({ add: true });
		await until(() => t.parked("docs"), "docs parked");
		expect(t.view("docs")).toMatchObject({ workspace: { kind: "folder" } });
		expect(t.turn("docs", 0)[0]!.system).toContain(join(t.c.runDir, "folders", "docs"));
		// A new worker with no work yet holds the finish, as one from the start would.
		expect((await t.c.finishCheck(0)).join("\n")).toContain("@docs's folder is empty.");
		t.c.post({ text: "@docs go on" });
		await until(() => t.mentions.some((e) => e.from === "verifier"), "the sign-off");
		await until(() => t.c.idle(), "everyone idle");
		const r = (await t.c.finish("Done")) as RunResults;
		expect(r).toMatchObject({ outcome: "done", output: { skipped: [] } });
		expect(r.output!.copied.sort()).toEqual([
			"docs/DOCS.md",
			"verifier/DOCS.md",
			"verifier/reader.py",
			"worker-1/reader.py",
		]);
	}, 60_000);

	it.runIf(FUSE)(
		"takes the user's request from a folder that is mounted, and shows the agent there",
		async () => {
			const t = await run(() => undefined, { policy: { userPosts: "direct" } });
			await t.c.start();
			await until(() => t.parked("worker-1") && t.parked("verifier"), "both parked");
			const at = join(mkdtempSync(join(tmpdir(), "swarm-join-mount-")), "swarm");
			await t.c.mount(at);
			// This process serves the files, so only another one may use them, or start in that folder.
			const sh = async (script: string) => (await promisify(execFile)("sh", ["-c", `cd '${at}' && ${script}`])).stdout;
			expect(await sh("ls agents")).toBe("coordinator\nverifier\nworker-1\n");
			// The user asks for one from there too. The question is the same, and the file waits for its answer.
			await sh(`cat > suggest <<'END'\n${suggestionText(DOCS)}\nEND`);
			await until(() => t.asked.length === 1, "the question");
			expect(t.asked[0]!.ask).toMatchObject({ by: "user", member: { id: "docs", brief: DOCS.brief } });
			expect(await t.traces("docs")).toEqual([]);
			const answer = sh("cat suggest");
			t.asked[0]!.say({ add: true });
			expect(await answer).toMatch(/^Answer: yes\n\ndocs \(worker\) has joined the run: the user added it\. /);
			await until(() => t.parked("docs"), "docs parked");
			expect(await sh("ls agents")).toBe("coordinator\ndocs\nverifier\nworker-1\n");
			expect(await sh("cat agents/docs/status")).toMatch(/^agent=docs role=worker state=waiting /);
			await sh("echo 'Short, please.' > agents/docs/post");
			await until(() => t.view("docs")!.wakes === 2, "docs woken by the user's post");
		},
		60_000,
	);
});

describe("the user's own Pi session", () => {
	it("asks the user what its model suggests before anything of it is made, and adds one by command", async () => {
		const stub = new StubModel((r) => {
			if (r.member === "worker-1" && r.turn === 0 && r.step < 2)
				return [{ tool: "read_board" }, { tool: "post_message", args: { text: "@coordinator nobody owns the docs" } }][
					r.step
				]!;
			if (r.member !== "coordinator") return WAIT;
			if (r.lastUser.includes("Plan a swarm") && r.step === 0) {
				const members = plan(true).members.flatMap(({ id, role, brief }) =>
					role === "worker" || role === "verifier" ? [{ id, role, brief }] : [],
				);
				return { tool: "swarm_plan", args: { id: "t", goal: "test goal", members } };
			}
			if (r.lastUser.includes("nobody owns the docs") && r.step === 0) return { tool: "suggest_agent", args: DOCS };
			return { text: "ok" };
		});
		const url = await stub.start();
		cleanup.push(() => stub.stop());
		const home = mkdtempSync(join(tmpdir(), "swarm-join-home-"));
		const cwd = project(true);
		const pi = spawn(
			PI.command,
			[
				...[...PI.args, "--mode", "rpc", "--no-session", "--no-extensions", "-e", resolve("src/index.ts")],
				...["--provider", "huggingface", "--model", "Qwen/Qwen3.8-27B:wafer"],
			],
			{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(home, url) }, stdio: ["pipe", "pipe", "ignore"] },
		);
		cleanup.push(() => pi.kill("SIGKILL"));
		type Rec = { type?: string; method?: string; id?: string; title?: string; options?: string[]; message?: unknown };
		const records: Rec[] = [];
		let buf = "";
		pi.stdout.on("data", (d) => {
			const lines = (buf + d).split("\n");
			buf = lines.pop()!;
			for (const l of lines) records.push(JSON.parse(l));
		});
		const send = (o: object) => pi.stdin.write(`${JSON.stringify(o)}\n`);
		/** The question whose title starts like this, once it is asked. */
		const question = async (title: RegExp) => {
			const asked = () => records.find((r) => r.method === "select" && title.test(r.title!));
			await until(() => asked() !== undefined, `the question ${title}`, 60_000);
			return asked()!;
		};
		const pick = (q: Rec, start: string) =>
			send({ type: "extension_ui_response", id: q.id, value: q.options!.find((o) => o.startsWith(start)) });
		const told = (text: string) =>
			until(() => records.some((r) => r.method === "notify" && String(r.message).startsWith(text)), text, 60_000);
		const made = (id: string) => [...namedAfter(home, id), ...namedAfter(cwd, id)];

		send({ type: "prompt", message: "/swarm test goal" });
		pick(await question(/^Start swarm t\?/), "Start");
		const suggested = await question(/^@coordinator suggests a new agent for this run, @docs \(worker\)\. Add it\?/);
		expect(suggested.title!.endsWith(`Why: ${DOCS.why}\n\nIts brief:\n${DOCS.brief}`)).toBe(true);
		// The coordinator's turn does not wait for the user, and nothing is made while they think.
		await until(() => records.filter((r) => r.type === "agent_settled").length >= 2, "the coordinator's turn over");
		expect(made("docs")).toEqual([]);
		pick(suggested, "Add @docs");
		await told("docs (worker) has joined the run.");
		expect(made("docs")).toEqual(
			expect.arrayContaining([".pi/agent/agents/docs", expect.stringMatching(/^\.pi\/swarms\/.*\/worktrees\/docs$/)]),
		);

		send({ type: "prompt", message: "/swarm add-agent tests worker Write the tests, then tell @verifier." });
		const own = await question(/^Add @tests \(worker\) to this run\?/);
		expect(made("tests")).toEqual([]);
		pick(own, "Add @tests");
		await told("tests (worker) has joined the run.");
		await until(() => ["docs", "tests"].every((id) => stub.count(id) > 0), "both at work");
		expect(stub.requests.find((r) => r.member === "tests")!.system).toContain("@docs (worker)");

		send({ type: "prompt", message: "/swarm stop" });
		await told("Stopped t");
		const [runDir] = readdirSync(join(cwd, ".pi", "swarms")).filter((d) => d.startsWith("t-"));
		const r = JSON.parse(readFileSync(join(cwd, ".pi", "swarms", runDir!, "results.json"), "utf8"));
		expect(Object.keys(r.members).sort()).toEqual(["coordinator", "docs", "tests", "verifier", "worker-1"]);
	}, 120_000);
});
