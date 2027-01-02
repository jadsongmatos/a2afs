// End-to-end tests of the controller with real Pi children and a scripted stub model.
import { type ChildProcess, execFile, execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { authFor, BoardFiles, signDraft } from "../src/board/files.ts";
import { agentsUp, type Outside } from "../src/board/outside.ts";
import type { BoardDraft } from "../src/board/store.ts";
import { cardFromNdb } from "../src/card.ts";
import { loadContacts, shortKey } from "../src/contacts.ts";
import {
	type FinishRefusal,
	type RunResults,
	SESSION_POSTS_PER_TURN,
	STUCK_WAKES,
	SwarmController,
} from "../src/controller/controller.ts";
import type { Acceptance, ComputerAsk } from "../src/controller/introductions.ts";
import { copyNow } from "../src/copy.ts";
import { copyTemplate } from "../src/default-agent.ts";
import { defaultHome, hasHome, mailboxOf, makeHome } from "../src/home.ts";
import {
	cleanText,
	eventOf,
	makeKey,
	POST_KINDS,
	postTemplate,
	publicKeyOf,
	signerOf,
	verifyEvent,
} from "../src/identity.ts";
import { checkCard } from "../src/introduction.ts";
import { onDay } from "../src/keys/revoked.ts";
import { waiting } from "../src/mail/maildir.ts";
import { sendTyped } from "../src/mail/typed.ts";
import { draftText, parseEntry } from "../src/message.ts";
import { parseNdb } from "../src/ndb.ts";
import { Client } from "../src/ninep/client.ts";
import { DMDIR, OREAD } from "../src/ninep/fcall.ts";
import { dir, type Node, textFile } from "../src/ninep/tree.ts";
import { copyPath } from "../src/ns.ts";
import { withoutCoordinator } from "../src/plan.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import { Registry } from "../src/registry.ts";
import { dialTls } from "../src/remote/channel.ts";
import { acceptHost, hostsPath, namesPath } from "../src/remote/hosts.ts";
import { Remote } from "../src/remote/service.ts";
import { RunsFeed } from "../src/runs/session.ts";
import { sessionPrompt, sessionWake } from "../src/teamwork.ts";
import {
	type BoardEntry,
	type HostedModel,
	type PlanMember,
	type SwarmPlan,
	type Usage,
	ZERO_USAGE,
} from "../src/types.ts";
import { toggleWorkspaces } from "../src/ui/plan.ts";
import { FUSE } from "./helpers/fuse.ts";
import { until as eventually, newHost, startRun } from "./helpers/run.ts";
import { type Call, copiesSent, type Script, StubModel } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const MEMBER_EXT = resolve("src/member.ts");
const MODEL: HostedModel = {
	provider: "huggingface",
	model: "Qwen/Qwen3.8-27B",
	pin: "wafer",
	route: "HF router",
	contextWindow: 262144,
	maxOutputTokens: 32768,
	price: { input: 0.06, output: 1.96 },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 30_000, what = "condition"): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(50);
	}
}

// A test can take over the script for some requests.
let hook: ((r: Parameters<Script>[0]) => ReturnType<Script> | undefined) | undefined;

// Each member: read the board, post its handoff, then park.
const script: Script = (r) => {
	const h = hook?.(r);
	if (h) return h;
	if (r.member === "worker-1") {
		if (r.step === 0) return { tool: "read_board" };
		if (r.step === 1 && r.turn === 0)
			return {
				tool: "post_message",
				args: { text: "Reader done on swarm/worker-1, @verifier please check", kind: "result" },
			};
		return { tool: "swarm_wait", args: { reason: "verifier" } };
	}
	if (r.member === "verifier") {
		if (r.step === 0) return { tool: "read_board" };
		if (r.step === 1 && r.turn === 0)
			return { tool: "post_message", args: { text: "Tests pass. @coordinator signed off." } };
		return { tool: "swarm_wait" };
	}
	return { text: "?" };
};

let stub: StubModel;
let home: string;

function repo(): string {
	const dir = mkdtempSync(join(tmpdir(), "swarm-repo-"));
	const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	writeFileSync(join(dir, "README.md"), "hi\n");
	g("add", ".");
	g("commit", "-qm", "init");
	return dir;
}

/**
 * What a worker and the verifier do before a finish: land a commit on the team branch, then the
 * verifier reports on it (unless `report` is false).
 */
function land(c: SwarmController, cwd: string, report = true): string {
	const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
	const head = g("rev-parse", c.branch);
	const commit = g("commit-tree", `${head}^{tree}`, "-p", head, "-m", "landed");
	g("update-ref", `refs/heads/${c.branch}`, commit);
	if (report) signOff(c, commit);
	return commit;
}

/**
 * A member's post as its own process makes it: signed with the member's key (identity.ts), which
 * the controller made in the test's agent folder.
 */
function memberPost(c: SwarmController, id: string, draft: BoardDraft): BoardEntry {
	const keys = c.board.keys;
	if (!keys) return c.board.postSync(id, draft);
	const signer = signerOf(id, { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") });
	const text = cleanText(draft.text).trim();
	const template = postTemplate(
		{
			kind: draft.kind ?? "message",
			text,
			to: draft.to ?? [],
			...(draft.ref ? { ref: draft.ref } : {}),
			...(draft.copy ? { copy: draft.copy } : {}),
			created_at: Math.floor(Date.now() / 1000),
		},
		(x) => keys.pubkeyOf(x),
		(seq) => c.board.entries.find((x) => x.seq === seq)?.nostr?.id,
	);
	const e = signer.sign(template);
	return c.board.postSync(id, { ...draft, text, signed: { pubkey: e.pubkey, created_at: e.created_at, sig: e.sig } });
}

/** A member of a run without git sends others a copy of its files, as its post_message does; gives where that is. */
async function sendCopy(c: SwarmController, id: string, ...to: string[]): Promise<string> {
	const { copy } = await copyNow("files", join(c.runDir, "folders", id));
	const draft = { text: "Here are my files", to, copy };
	await c.withCard(draft, id);
	memberPost(c, id, draft);
	return join(c.runDir, copyPath(id, copy.slice("files ".length)));
}

/** The verifier's checkout moves to `commit` (as a wake does), then it reports `text` from there. */
function signOff(
	c: SwarmController,
	commit: string,
	text = `Verified ${commit.slice(0, 7)}. @coordinator signed off.`,
) {
	const vwt = join(c.runDir, "worktrees", "verifier");
	execFileSync("git", ["checkout", "-q", "--force", "--detach", commit], { cwd: vwt, stdio: "pipe" });
	return memberPost(c, "verifier", { text, kind: "result" });
}

/** Land a commit adding `path` on `branch`, built in a private index (no checkout holds the branch). */
function landFile(cwd: string, branch: string, path: string, content: string): string {
	const index = join(mkdtempSync(join(tmpdir(), "swarm-index-")), "index");
	const g = (...a: string[]) =>
		execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: index } }).trim();
	const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: content, encoding: "utf8" }).trim();
	g("read-tree", branch);
	g("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
	const commit = g("commit-tree", g("write-tree"), "-p", branch, "-m", `add ${path}`);
	g("update-ref", `refs/heads/${branch}`, commit);
	return commit;
}

/**
 * Whether the controller has parked `id` and its turn has settled. A post that lands before then
 * (while its swarm_wait is still on the way) is handed over in the same turn, not as a new wake.
 */
function parked(c: SwarmController, id: string): boolean {
	const m = c.snapshot().members.find((x) => x.id === id);
	return m?.state === "waiting" && m.activity.startsWith("parked") && m.wakes > 0;
}

/** What the user's shell reads of a run's files: with plan9port's 9p where it is installed. */
async function shellRead(c: SwarmController, path: string): Promise<string> {
	const ninep = join(process.env.PLAN9 ?? "/usr/local/plan9", "bin", "9p");
	const user = `unix!${c.userSocket}`;
	if (existsSync(ninep))
		return (await promisify(execFile)(ninep, ["-a", user, "read", path], { timeout: 60_000 })).stdout;
	const client = await Client.dial(user, { uname: "user" });
	return client.readText(path).finally(() => client.close());
}

/** The number of `id`'s task: its first brief's post. */
const taskOf = (c: SwarmController, id: string) =>
	c.board.entries.find((e) => e.kind === "brief" && e.to.includes(id))!.seq;

/** The states `id`'s task has gone through so far. */
async function statesOf(c: SwarmController, id: string): Promise<string[]> {
	const client = await Client.dial(`unix!${c.userSocket}`, { uname: "user" });
	try {
		const fid = await client.walk(`tasks/${taskOf(c, id)}/events`);
		await client.open(fid, 0);
		// One read, from the start: it gives what there is, and does not wait for more.
		const lines = Buffer.from(await client.read(fid, 0))
			.toString()
			.split("\n");
		return lines.filter((l) => l.startsWith("state ")).map((l) => l.slice("state ".length));
	} finally {
		client.close();
	}
}

function plan(): SwarmPlan {
	return {
		id: "t",
		goal: "test goal",
		model: MODEL,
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
}

/** The same team, whose worker has another name: these tests share one agent folder, where an agent's key stays. */
function teamOf(worker: string): SwarmPlan {
	const p = plan();
	const workspace = { kind: "worktree" as const, branch: `swarm/${worker}` };
	p.members[1] = { id: worker, role: "worker", workspace, brief: "Build reader.py" };
	p.members[2]!.brief = `Verify ${worker}`;
	return p;
}

/** The same team, with a second worker. */
function withWorker2(): SwarmPlan {
	const p = plan();
	const workspace = { kind: "worktree" as const, branch: "swarm/worker-2" };
	p.members.splice(2, 0, { id: "worker-2", role: "worker", workspace, brief: "Test reader.py" });
	return p;
}

function controller(
	cwd: string,
	policy: Partial<SwarmPolicy> = {},
	mentions: BoardEntry[] = [],
	onMention?: (e: BoardEntry[], o: { triggerTurn: boolean }) => void,
	sessionUsage?: () => Usage,
	extra: Partial<ConstructorParameters<typeof SwarmController>[0]> = {},
) {
	const c: SwarmController = track(
		new SwarmController({
			...extra,
			cwd,
			plan: extra.plan ?? plan(),
			policy: { ...DEFAULT_POLICY, ...policy },
			pi: extra.pi ?? { command: process.execPath, args: [CLI] },
			memberExtension: MEMBER_EXT,
			env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
			monitorIntervalMs: 60_000,
			sessionUsage,
			onSessionPosts: (e, o) => {
				mentions.push(...e);
				if (onMention) onMention(e, o);
				// No session here: without a custom handler, an admitted coordinator turn settles at once.
				else if (o.triggerTurn) setTimeout(() => c.setSessionBusy(false), 0);
			},
		}),
	);
	return c;
}

/**
 * Another computer (src/remote), connected through 127.0.0.1, with a run of its own: its user offers
 * `tester` of its agents, and the tests' user, who calls it lab, offers it worker-1 alone.
 */
async function otherComputer(others = ["other"]) {
	const env = { ...process.env, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
	// An agent of this computer's own keeps its name, and lab's would have another one here.
	if (hasHome("tester", env)) throw new Error("an earlier test made an agent called tester on the tests' computer");
	const lab = newHost();
	const run = await startRun(lab, ["tester", ...others]);
	const [here, there] = [new Remote({ env }), new Remote({ env: lab.env })];
	const file = hostsPath(env.PI_CODING_AGENT_DIR);
	mkdirSync(dirname(file), { recursive: true });
	const [mine, theirs] = [makeKey("user", env), publicKeyOf("user", lab.env)!];
	const accept = (path: string, text: string) => writeFileSync(path, text, { mode: 0o600 });
	accept(file, `listen=tcp!127.0.0.1!0\n\nsys=lab pubkey=${theirs}\n\toffer=worker-1\n`);
	await here.start();
	accept(hostsPath(lab.dir), `sys=home pubkey=${mine} addr=${here.listening}\n\toffer=tester\n`);
	await there.start();
	await until(() => agentsUp(Registry.forAgentDir(env.PI_CODING_AGENT_DIR)).some((a) => a.id === "tester"));
	return {
		run,
		env: lab.env,
		/** An agent of the tests' computer, as the registry of the other one has it. */
		has: (id: string) => agentsUp(lab.registry).find((a) => a.id === id),
		/** A connection on which the other computer may ask what its program does not. */
		async wire(): Promise<Client> {
			const signer = signerOf("user", lab.env);
			const signal = AbortSignal.timeout(5000);
			const sock = await dialTls(here.listening!, { signer, pubkey: mine, way: "ask", signal });
			return Client.over(sock, { uname: "user", signal });
		},
		async close(): Promise<void> {
			await run.end();
			await Promise.all([here.stop(), there.stop()]);
			for (const f of [file, namesPath(env.PI_CODING_AGENT_DIR)]) rmSync(f, { force: true });
			lab.remove();
		},
	};
}

// Every controller a test creates is stopped afterwards, even when an assertion fails first.
const live: SwarmController[] = [];
function track(c: SwarmController): SwarmController {
	live.push(c);
	return c;
}
afterEach(async () => {
	await Promise.allSettled(live.splice(0).map((c) => c.stop()));
});

beforeAll(async () => {
	stub = new StubModel(script);
	const url = await stub.start();
	home = mkdtempSync(join(tmpdir(), "swarm-home-"));
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(
		join(home, ".pi", "agent", "models.json"),
		JSON.stringify({
			providers: {
				huggingface: {
					baseUrl: url,
					models: [
						{
							id: "Qwen/Qwen3.8-27B:wafer",
							name: "Qwen/Qwen3.8-27B:wafer",
							reasoning: false,
							input: ["text"],
							contextWindow: 262144,
							maxTokens: 32768,
							cost: { input: 0.06, output: 1.96, cacheRead: 0.03, cacheWrite: 0.12 },
						},
					],
				},
			},
		}),
	);
});

afterAll(async () => {
	await stub?.stop();
});

describe("SwarmController with real Pi children", () => {
	it("briefs, hands off on mentions, parks with no requests, and cleans up", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, {}, mentions);
		await c.start();
		try {
			// worker-1 reads its brief and hands off to the verifier, which signs off to the coordinator.
			await until(() => mentions.length > 0, 20_000, "coordinator mention").catch((e) => {
				console.log(
					"DEBUG",
					JSON.stringify(
						{
							posts: c.board.entries,
							members: c.snapshot().members.map((m) => [m.id, m.state, m.activity, m.wakes]),
							reqs: stub.requests.map((r) => [r.member, r.turn, r.step]),
						},
						null,
						1,
					),
				);
				throw e;
			});
			expect(mentions[0]).toMatchObject({ from: "verifier", to: ["coordinator"] });
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 20_000, "park");
			const texts = c.board.entries.map((e) => `${e.from}:${e.kind}`);
			expect(texts).toEqual(
				expect.arrayContaining(["coordinator:brief", "worker-1:result", "verifier:message", "system:system"]),
			);

			// Parked members make no requests.
			const parked = stub.requests.length;
			await sleep(1500);
			expect(stub.requests.length).toBe(parked);

			// Unknown names and mentions inside code wake nobody.
			c.post({ text: "@ghost should not wake, nor `@worker-1` in code" });
			await sleep(1000);
			expect(stub.requests.length).toBe(parked);

			// A repeated mention gives one wake.
			const wakes = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			c.post({ text: "@worker-1 one more thing" });
			c.post({ text: "@worker-1 and another" });
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes > wakes, 20_000, "wake");
			await until(
				() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"),
				20_000,
				"park 2",
			);
			await sleep(500);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(wakes + 1);

			const w1 = c.snapshot().members.find((m) => m.id === "worker-1")!;
			expect(w1.usage.input).toBeGreaterThan(0);
			expect(w1.usage.costUsd).toBeGreaterThan(0);
		} finally {
			// Leave an edit in the worktree: cleanup must keep it.
			const wt = join(c.runDir, "worktrees", "worker-1");
			if (existsSync(wt)) writeFileSync(join(wt, "draft.py"), "x = 1\n");
			land(c, cwd);
			const results = (await c.finish("All done")) as RunResults;
			expect(results.outcome).toBe("done");
			expect(results?.worktrees.kept[0]?.reason).toMatch(/uncommitted/);
			expect(readFileSync(join(wt, "draft.py"), "utf8")).toBe("x = 1\n");
		}
		const saved = JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8"));
		expect(saved).toMatchObject({ outcome: "done", model: "Qwen/Qwen3.8-27B:wafer", pin: "wafer" });
		expect(saved.members["worker-1"].wakes).toBeGreaterThanOrEqual(2);
		expect(existsSync(join(c.runDir, "board.jsonl"))).toBe(true);
		expect(existsSync(join(c.runDir, "plan.json"))).toBe(true);
		expect(existsSync(join(c.runDir, "members.json"))).toBe(true);
		expect(
			c
				.snapshot()
				.members.filter((m) => m.role === "worker")
				.every((m) => m.state === "stopped"),
		).toBe(true);
	}, 120_000);

	it("serves the run as files: the members' cards at the run's address, their status and the board", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, {}, mentions);
		await c.start();
		const addr = c.addr;
		expect(addr).toMatch(/^unix!\/.+\/swarm$/);
		const fs = await Client.dial(addr, { uname: "observer" });
		try {
			await until(() => mentions.length > 0, 20_000, "coordinator mention");
			expect((await fs.readdir("agents")).map((d) => d.name)).toEqual(["coordinator", "worker-1", "verifier"]);
			const { id, card } = cardFromNdb(parseNdb(await fs.readText("agents/worker-1/card"))[0]!);
			expect(id).toBe("worker-1");
			expect(card.supportedInterfaces[0]).toMatchObject({ protocolBinding: "9P2000", tenant: "worker-1" });
			expect(card.skills.map((s) => s.id)).toEqual(["worker"]);
			expect(await fs.readText("agents/verifier/status")).toMatch(/^agent=verifier role=verifier state=\w+ /);
			expect(parseEntry(await fs.readText("board/1"))).toMatchObject({ from: "coordinator", kind: "brief" });
			// The run is in the host's registry while it runs, and cs says where its agents answer.
			const presence = join(home, ".pi", "agent", "ndb", "presence");
			expect(readFileSync(presence, "utf8")).toContain(`run=${c.runId} folder=${cwd} pid=${process.pid}`);
			// Of an agent that is in two other runs, a post goes first to the one in this run's own project.
			const registry = Registry.forAgentDir(join(home, ".pi", "agent"));
			for (const [run, folder] of [
				["docs", "/srv/docs"],
				["here", cwd],
			] as const) {
				const at = { ...card.supportedInterfaces[0]!, url: `unix!/nowhere/${run}/swarm`, tenant: "lia" };
				await registry.register(run, [{ id: "lia", card: { ...card, supportedInterfaces: [at] } }], folder);
			}
			expect(await fs.readText("contacts/lia")).toContain(`outside=yes folder=${cwd} folder=/srv/docs\n`);
			for (const run of ["docs", "here"]) await registry.unregister(run);
			expect(await fs.ask("cs", "a2a!worker-1")).toContain(`${addr} worker-1\n`);
			expect(await fs.ask("cs", "!skill=verifier")).toContain(`agent=verifier addr=${addr} tenant=verifier\n`);
			// Whoever writes the team's specs is found by that skill: the coordinator, which writes the briefs.
			expect(await fs.ask("cs", "!skill=spec")).toContain(`agent=coordinator addr=${addr} tenant=coordinator\n`);
			await expect(fs.ask("cs", "a2a!nobody")).rejects.toThrow(/no such agent is up/);
			// The log does not end while the run is on: read what is there, once.
			const log = await fs.withOpen("board/log", 0, async (fid) => Buffer.from(await fs.read(fid, 0)).toString());
			expect(log).toMatch(/^1 coordinator brief worker-1\n/);
			const ninep = join(process.env.PLAN9 ?? "/usr/local/plan9", "bin", "9p");
			if (existsSync(ninep)) {
				const run = promisify(execFile);
				const ls = await run(ninep, ["-a", addr, "ls", "agents"], { encoding: "utf8", timeout: 10_000 });
				expect(ls.stdout.split("\n").filter(Boolean)).toEqual(["coordinator", "verifier", "worker-1"]);
				const card9 = await run(ninep, ["-a", addr, "-A", "verifier", "read", "card"], { encoding: "utf8" });
				expect(card9.stdout).toMatch(/^agent=verifier /);
			}
		} finally {
			fs.close();
			land(c, cwd);
			await c.finish("All done");
		}
		await expect(Client.dial(addr, { uname: "observer" })).rejects.toThrow();
		expect(readFileSync(join(home, ".pi", "agent", "ndb", "presence"), "utf8")).not.toContain(`run=${c.runId}`);
	}, 120_000);

	it.skipIf(!FUSE)(
		"mounts its files as a folder where the user's shell posts, until the run ends",
		async () => {
			const cwd = repo();
			const c = controller(cwd, { userPosts: "via-coordinator" });
			await c.start();
			const folder = join(mkdtempSync(join(tmpdir(), "swarm-user-")), "swarm");
			const sh = promisify(execFile);
			const shell = (command: string) =>
				sh("bash", ["-c", command, "sh", folder], { timeout: 20_000 }).then(
					(r) => r.stdout,
					(err) => `${err.stderr}`,
				);
			const post = '"$1/agents/worker-1/post"';
			try {
				await expect(c.mount(join(cwd, "files"))).rejects.toThrow("is in the project");
				await c.mount(folder);
				expect(c.mounted).toBe(folder);
				await expect(c.mount(`${folder}-2`)).rejects.toThrow(`they are at ${folder} already`);
				expect(await shell('cat "$1/goal"')).toContain(c.plan.goal);

				// This policy sends the user's words through the coordinator, until the user says otherwise.
				expect(await shell(`echo 'use only the standard library' > ${post}`)).toContain("Permission denied");
				expect(await shell(`cat ${post}`)).toMatch(/^Refused: permission denied: this run takes your posts through/);
				c.takeUserPosts();
				expect(await shell(`echo 'use only the standard library' > ${post} && cat ${post}`)).toMatch(/^Seq: \d+\n/);
				expect(c.board.entries.findLast((e) => e.from === "user")).toMatchObject({
					to: ["worker-1"],
					text: "use only the standard library",
				});
			} finally {
				// What waits for a post in the folder ends with the run, and the folder is empty again.
				const inbox = shell('while [ -s "$1/goal" ] && cat "$1/inbox"; do :; done; echo ended');
				await new Promise((r) => setTimeout(r, 500));
				await c.stop();
				expect(await inbox).toContain("ended");
			}
			expect(c.mounted).toBeUndefined();
			expect(readdirSync(folder)).toEqual([]);
		},
		120_000,
	);

	it("signs every post, authenticates each connection once, and takes the user's shell posts as the user's", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const told: BoardEntry[] = [];
		const onUserPost = (e: BoardEntry) => told.push(e);
		const c = controller(cwd, { userPosts: "direct" }, mentions, undefined, undefined, { onUserPost });
		await c.start();
		const env = { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
		const keyOf = (id: string) => readFileSync(join(home, ".pi", "agent", "agents", id, "pubkey"), "utf8").trim();
		// A connection that does not authenticate is the user none, whatever name it gives.
		const fs = await Client.dial(c.addr, { uname: "worker-1" });
		const worker = new BoardFiles(c.addr, "worker-1", signerOf("worker-1", env));
		try {
			await until(() => mentions.length > 0, 20_000, "coordinator mention");
			// Each author has a key in its own folder; the cards and the run's ndb give the public ones.
			const { card } = cardFromNdb(parseNdb(await fs.readText("agents/worker-1/card"))[0]!);
			expect(card.pubkey).toMatch(/^[0-9a-f]{64}$/);
			expect(card.pubkey).toBe(keyOf("worker-1"));
			expect(await fs.readText("ndb")).toContain(`agent=user pubkey=${keyOf("user")}`);
			// The coordinator's brief is a signed Nostr event, in board/1 and on board/events' first line.
			const brief = parseEntry(await fs.readText("board/1"));
			const event = eventOf(brief)!;
			expect(event.pubkey).toBe(keyOf("coordinator"));
			expect(event.kind).toBe(POST_KINDS.brief);
			expect(event.tags).toContainEqual(["p", keyOf("worker-1")]);
			expect(verifyEvent(event)).toBeUndefined();
			const events = await fs.withOpen("board/events", 0, async (fid) => Buffer.from(await fs.read(fid, 0)).toString());
			expect(JSON.parse(events.split("\n")[0]!)).toEqual(event);
			// It reads, and posts nothing.
			await expect(fs.ask("board/post", "To: verifier\n\nready\n")).rejects.toThrow(/authenticate first/);
			// Authenticating takes the member's own key: another's is refused.
			await expect(
				Client.dial(c.addr, { uname: "worker-1", auth: authFor(signerOf("verifier", env), c.addr) }),
			).rejects.toThrow(/could not authenticate as worker-1/);
			// A member authenticates once, and its process signs each post.
			const { entry } = await worker.post({ to: ["verifier"], text: "Ready at HEAD", kind: "message" });
			const reply = parseEntry(await fs.readText(`board/${entry.seq}`));
			expect(eventOf(reply)?.pubkey).toBe(keyOf("worker-1"));
			expect(verifyEvent(eventOf(reply)!)).toBeUndefined();
			expect(eventOf(reply)?.tags).toEqual([["p", keyOf("verifier")]]);
			// It writes to the user as it does to a teammate, and the post goes to the user's session. The
			// coordinator's are in that session already.
			const ask = (await worker.post({ to: ["user"], text: "Which Python?", kind: "message" })).entry;
			const asked = parseEntry(await fs.readText(`board/${ask.seq}`));
			expect(asked).toMatchObject({ from: "worker-1", to: ["user"] });
			expect(eventOf(asked)?.tags).toEqual([["p", keyOf("user")]]);
			expect(verifyEvent(eventOf(asked)!)).toBeUndefined();
			expect(c.post({ text: "@user the team is at work" }).to).toEqual(["user"]);
			expect(told).toEqual([c.board.entries.find((e) => e.seq === ask.seq)]);
			// So does a post it writes to a teammate's own file: the signature covers the agent the path names.
			const own = await Client.dial(c.addr, { uname: "worker-1", auth: authFor(signerOf("worker-1", env), c.addr) });
			try {
				const sign = (to: string[]) =>
					signDraft(own, signerOf("worker-1", env), { to, text: "by path" }, async (id) => keyOf(id));
				await expect(own.writeFile("agents/verifier/post", draftText(await sign([])))).rejects.toThrow(
					/its signature does not check/,
				);
				const { to: _named, ...signed } = await sign(["verifier"]);
				expect(draftText(signed)).not.toMatch(/^To:/m);
				await own.writeFile("agents/verifier/post", draftText(signed));
			} finally {
				own.close();
			}
			const byPath = c.board.entries.findLast((e) => e.from === "worker-1")!;
			expect(byPath).toMatchObject({ to: ["verifier"], text: "by path" });
			expect(verifyEvent(eventOf(byPath)!)).toBeUndefined();
			// Written and closed without a signature, it is refused, whoever authenticated.
			await expect(fs.writeFile("agents/verifier/post", "hi\n")).rejects.toThrow(
				/^permission denied: authenticate first/,
			);

			// The user's socket, next to the run's: what comes through it is the user's, signed with the user's key.
			const userSocket = c.userSocket!;
			expect(userSocket).toBe(join(dirname(c.addr.slice("unix!".length)), "user"));
			const ninep = join(process.env.PLAN9 ?? "/usr/local/plan9", "bin", "9p");
			if (existsSync(ninep)) {
				const run = (args: string[], input = "") =>
					new Promise<{ stdout: string; stderr: string; failed: boolean }>((res) => {
						const p = execFile(ninep, args, { encoding: "utf8", timeout: 10_000 }, (err, stdout, stderr) =>
							res({ stdout, stderr, failed: !!err }),
						);
						p.stdin?.end(input);
					});
				// plan9port's 9p does not authenticate: on the run's socket it reads, and its post is refused.
				expect((await run(["-a", c.addr, "read", "goal"])).failed).toBe(false);
				const refused = await run(["-a", c.addr, "write", "board/post"], "To: verifier\n\nhello\n");
				expect(refused.failed).toBe(true);
				expect(refused.stderr).toMatch(/authenticate first/);
				// On the user's socket it reads the same files, and posts as the user.
				const user = `unix!${userSocket}`;
				expect((await run(["-a", user, "ls"])).stdout.split("\n").filter(Boolean)).toEqual(
					expect.arrayContaining(["agents", "board", "goal", "ndb"]),
				);
				expect((await run(["-a", user, "-A", "verifier", "read", "card"])).stdout).toMatch(/^agent=verifier /);
				const posted = await run(["-a", user, "rdwr", "board/post"], "@worker-1 use only the standard library\n");
				expect(posted.failed).toBe(false);
				const seq = Number(/Seq: (\d+)/.exec(posted.stdout)?.[1]);
				const mine = parseEntry(await fs.readText(`board/${seq}`));
				expect(mine).toMatchObject({ from: "user", text: "@worker-1 use only the standard library" });
				expect(eventOf(mine)?.pubkey).toBe(keyOf("user"));
				expect(verifyEvent(eventOf(mine)!)).toBeUndefined();
				// A post with headers, in one write, as docs/shell.md shows it.
				const headed = await run(
					["-a", user, "write", "board/post"],
					`To: worker-1 verifier\nRef: ${seq}\n\nUse only the standard library: the target machine has no pip.\n`,
				);
				expect(headed.failed).toBe(false);
				const last = parseEntry(await fs.readText(`board/${seq + 1}`));
				expect(last).toMatchObject({ from: "user", to: ["worker-1", "verifier"], ref: seq });
				expect(eventOf(last)?.tags).toEqual([
					["p", keyOf("worker-1")],
					["p", keyOf("verifier")],
					["e", eventOf(mine)!.id, "", "reply"],
				]);
				expect(verifyEvent(eventOf(last)!)).toBeUndefined();
				// An agent's own post file: the path is the address, and echo is the whole message.
				const echoed = await run(["-a", user, "write", "agents/worker-1/post"], "use only the standard library\n");
				expect(echoed).toMatchObject({ failed: false, stderr: "" });
				const direct = c.board.entries.findLast((e) => e.from === "user")!;
				expect(direct).toMatchObject({ to: ["worker-1"], text: "use only the standard library" });
				expect(eventOf(direct)?.pubkey).toBe(keyOf("user"));
				expect(eventOf(direct)?.tags).toEqual([["p", keyOf("worker-1")]]);
				expect(verifyEvent(eventOf(direct)!)).toBeUndefined();
				expect((await run(["-a", user, "read", "agents/worker-1/post"])).stdout).toBe(`Seq: ${direct.seq}\n\n`);
				// @all is everyone but the monitor, by its path or in the text, and the signature names each of them.
				for (const [path, text] of [
					["agents/all/post", "the spec is final"],
					["board/post", "@all the spec is final"],
				]) {
					expect(await run(["-a", user, "write", path!], `${text}\n`)).toMatchObject({ failed: false, stderr: "" });
					const all = c.board.entries.findLast((e) => e.from === "user")!;
					expect(all).toMatchObject({ to: ["coordinator", "worker-1", "verifier"], text });
					expect(eventOf(all)?.tags).toEqual(all.to.map((id) => ["p", keyOf(id)]));
					expect(verifyEvent(eventOf(all)!)).toBeUndefined();
				}
				const ghost = await run(["-a", user, "write", "board/post"], "To: ghost\n\nhello\n");
				expect(ghost.failed).toBe(true);
				expect(ghost.stderr).toMatch(/invalid post: Unknown member @ghost/);
				// The post office through the user's socket: a draft from new, its text, then its send.
				const n = (await run(["-a", user, "read", "new"])).stdout.trim();
				expect(n).toMatch(/^[1-9]\d*$/);
				const wrote = await run(["-a", user, "write", `draft/${n}/text`], "To: verifier\n\nPASS on my machine too\n");
				expect(wrote.failed).toBe(false);
				const sent = await run(["-a", user, "read", `draft/${n}/send`]);
				const office = Number(/^Seq: (\d+)$/m.exec(sent.stdout)?.[1]);
				expect(parseEntry(await fs.readText(`board/${office}`))).toMatchObject({
					from: "user",
					to: ["verifier"],
					text: "PASS on my machine too",
				});
				// The user's inbox: every post by others, oldest first, without the signatures the board checked.
				const inbox = await run(["-a", user, "read", "inbox"]);
				expect(inbox.stdout).toMatch(/^Seq: 1\nDate: \S+\nFrom: coordinator\n/);
				expect(inbox.stdout).not.toMatch(/^(Sig|Pubkey):/m);
				expect((await run(["-a", user, "read", "contacts/worker-1"])).stdout).toMatch(/^agent=worker-1 /);
			}

			// The session's agent is held to the same as a member: what it was asked for does not go back as work.
			await worker.post({ kind: "result", text: "The reader is done" });
			const asks = (await worker.post({ kind: "brief", to: ["coordinator"], text: "Which files next?" })).entry;
			expect(asks).toMatchObject({ kind: "brief", to: ["coordinator"] });
			const back = { kind: "brief" as const, to: ["worker-1"], ref: asks.seq, text: "The writer's" };
			expect(c.post(back)).toMatchObject({ kind: "message", to: ["worker-1"], ref: asks.seq });
			expect(() => c.post({ ...back, whole: true })).toThrow("@worker-1 had this work before you");
			expect(c.post({ ...back, kind: "result" })).toMatchObject({ kind: "result", to: ["worker-1"] });
		} finally {
			fs.close();
			worker.close();
			land(c, cwd);
			await c.finish("All done");
		}
		expect(existsSync(c.userSocket!)).toBe(false);
	}, 120_000);

	it("refuses the next post and the connection of a member whose key the user revokes, stops it and says why", async () => {
		const mentions: BoardEntry[] = [];
		const notices: string[] = [];
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		hook = (r) => {
			if (r.member === "verifier") return { tool: "swarm_wait" };
			if (r.member !== "ada") return undefined;
			if (r.step === 0) return { tool: "post_message", args: { text: "The reader is half done" } };
			if (r.step === 1) return { tool: "post_message", args: { text: "The reader is done" }, after: held };
			return { tool: "swarm_wait" };
		};
		// The run looks at the file when the test says so: until then only the board and the files refuse the key.
		const c = controller(repo(), {}, mentions, undefined, undefined, {
			plan: teamOf("ada"),
			onNotice: (text) => notices.push(text),
			revokedLookMs: 3_600_000,
		});
		const env = { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
		const registry = Registry.forAgentDir(env.PI_CODING_AGENT_DIR);
		const signIn = () => Client.dial(c.addr, { uname: "ada", auth: authFor(signerOf("ada", env), c.addr) });
		const asked = (step: number) => stub.requests.find((r) => r.member === "ada" && r.step === step);
		const ada = () => c.snapshot().members.find((m) => m.id === "ada")!;
		try {
			await c.start();
			await until(() => asked(1) !== undefined, 30_000, "ada's second post");
			const mine = await signIn();
			let over = false;
			mine.onHangup(() => {
				over = true;
			});
			const { at, pubkey } = registry.revoked.add(publicKeyOf("ada", env)!, { name: "ada" });
			const on = onDay(at);
			release();
			// Its next post is refused, with the reason, and so is whoever comes with that key.
			await until(() => asked(2) !== undefined, 30_000, "the answer to ada's second post");
			expect(JSON.stringify(asked(2)!.messages.at(-1))).toContain(
				`Post not sent: the user revoked the key of @ada${on}. No board takes a post signed with it any more.`,
			);
			await expect(signIn()).rejects.toThrow(`the user revoked the key of @ada${on}`);
			// One that was open says nothing more either, though it is there until the run looks.
			await expect(mine.readText("goal")).resolves.toContain("test goal");
			c.revoked.look();
			await until(() => ada().state === "stopped", 30_000, "ada stopped");
			await until(() => over, 5000, "its connection ended");
			const what =
				"the run takes no post and no connection with it any more, so ada is stopped. What it did and posted until now stays.";
			expect(notices).toEqual([`You revoked the key of ada${on}: ${what}`]);
			expect(ada().activity).toBe("stopped: its key is revoked");
			await until(() => mentions.length > 0, 10_000, "the coordinator's notice");
			// Nobody is left at work, so it gets what ada had posted too: it had not read that.
			expect(mentions).toMatchObject([
				{ from: "ada", text: "The reader is half done" },
				{ from: "system", to: ["coordinator"], text: `The user revoked the key of ada${on}: ${what}` },
			]);
			// Its first post stays, whois says what became of its key, and it is up for no one.
			expect(c.board.entries.filter((e) => e.from === "ada").map((e) => e.text)).toEqual(["The reader is half done"]);
			expect(c.whois("ada")).toContain(
				`Careful: the user revoked the key of @ada${on}. Nothing that is signed with it is taken any more, on any board of this computer. What is on this board was posted before that.`,
			);
			expect(agentsUp(registry).map((a) => a.id)).toEqual(expect.arrayContaining(["verifier"]));
			expect(agentsUp(registry).map((a) => a.id)).not.toContain("ada");
			await until(() => !readFileSync(registry.presence, "utf8").includes(pubkey), 5000, "the registry's file");
			// It does not come back to this run, and the run goes on without it.
			expect(await c.replace("ada")).toBe(`@ada cannot start again, since the user revoked the key of @ada${on}`);
			expect(c.snapshot().phase).toBe("running");
			expect(c.post({ text: "@verifier go on without ada" }).to).toEqual(["verifier"]);
		} finally {
			hook = undefined;
			rmSync(registry.revoked.path, { force: true });
		}
	}, 120_000);

	it("stops a member in the middle of its turn by itself, and ends when the user's own key is revoked", async () => {
		const notices: string[] = [];
		hook = (r) => {
			if (r.member === "verifier") return { tool: "swarm_wait" };
			// Its model never answers: the turn goes on until something ends it.
			return r.member === "bea" ? { stream: ["hang"] } : undefined;
		};
		const env = { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
		const { revoked } = Registry.forAgentDir(env.PI_CODING_AGENT_DIR);
		const start = async () => {
			const c = controller(repo(), {}, [], undefined, undefined, {
				plan: teamOf("bea"),
				onNotice: (text) => notices.push(text),
			});
			await c.start();
			return c;
		};
		try {
			const c = await start();
			const bea = () => c.snapshot().members.find((m) => m.id === "bea")!;
			await until(() => stub.count("bea") > 0 && bea().state === "working", 30_000, "bea at work");
			// Once it shows as stopped it says why, from the first moment: its turn ends while its process still does.
			const activities = new Set<string>();
			c.subscribe(() => {
				if (bea().state === "stopped") activities.add(bea().activity);
			});
			const on = onDay(revoked.add(publicKeyOf("bea", env)!, { name: "bea" }).at);
			await until(() => c.board.entries.some((e) => e.text.startsWith("The user revoked")), 30_000, "bea stopped");
			expect([...activities]).toEqual(["stopped: its key is revoked"]);
			expect(notices[0]).toMatch(`You revoked the key of bea${on}: `);
			// It has no part in another run either, until it has a new key.
			await expect(start()).rejects.toThrow(
				`@bea cannot take part in a run, since the user revoked the key of @bea${on}. To give it a new one: /swarm new-key bea`,
			);
			// Nobody's word is the user's any more, so this run cannot go on.
			revoked.add(publicKeyOf("user", env)!, { name: "user" });
			await until(() => c.snapshot().phase === "stopped", 30_000, "the end of the run");
			await until(() => notices.length > 1, 10_000, "the reason");
			expect(notices[1]).toContain(
				`The swarm stopped because it cannot go on: the key of user was revoked${on}, and no run goes on without it: /swarm new-key user makes a new one.`,
			);
			expect(c.board.entries.at(-1)).toMatchObject({ from: "system" });
			rmSync(revoked.path);
			await (await start()).stop();
		} finally {
			hook = undefined;
			rmSync(revoked.path, { force: true });
		}
	}, 120_000);

	it("is in /swarm runs beside another run and another computer's agents, and then among the finished", async () => {
		const lab = await otherComputer();
		const [cwd, elsewhere] = [repo(), repo()];
		const c = controller(cwd);
		const { members, ...rest } = plan();
		const docs = { ...rest, id: "docs", goal: "Document it", members: members.filter((m) => m.id !== "verifier") };
		const d = controller(elsewhere, {}, [], undefined, undefined, { plan: docs });
		const env = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
		const feed = new RunsFeed(Registry.forAgentDir(env.PI_CODING_AGENT_DIR), cwd, () => {});
		const run = (of: SwarmController) => feed.now().runs.find((r) => r.id === of.runId);
		try {
			await Promise.all([c.start(), d.start()]);
			await eventually(() => run(c)?.read && run(d)?.read);
			feed.open(c.runId);
			// The members work, and nobody asks for anything again.
			await until(() => parked(c, "worker-1") && parked(c, "verifier") && parked(d, "worker-1"), 30_000, "all parked");
			await eventually(() => [run(c)!, run(d)!].every((r) => r.agents.every((a) => a.standing?.state === "waiting")));
			const mine = run(c)!;
			expect(mine).toMatchObject({ goal: "test goal", pid: process.pid, posts: c.board.last });
			expect(mine.agents.map((a) => [a.id, a.role, a.about])).toEqual([
				["coordinator", "coordinator", "coordinate"],
				["worker-1", "worker", "Build reader.py"],
				["verifier", "verifier", "Verify worker-1"],
			]);
			expect(mine.agents[1]!.standing!.cost).toBeGreaterThan(0);
			expect(mine.tasks).toMatchObject([
				{ n: taskOf(c, "worker-1"), agents: ["worker-1"], state: "completed", subject: "Build reader.py" },
				{ n: taskOf(c, "verifier"), agents: ["verifier"], state: "input-required", subject: "Verify worker-1" },
			]);
			const { seq } = memberPost(c, "worker-1", { text: "One more thing.\n\n- a list" });
			await eventually(() => mine.texts.get(seq)?.text === "One more thing.\n\n- a list");

			// A Pi with no screen has the same list, and writes it to its standard output.
			const pi = promisify(execFile)(
				process.execPath,
				[
					...[CLI, "--no-extensions", "-e", resolve("src/index.ts")],
					...["--provider", "huggingface", "--model", "Qwen/Qwen3.8-27B:wafer", "-p", "/swarm runs"],
				],
				{ cwd, env: { ...env, HF_TOKEN: "stub-token", PI_OFFLINE: "1" }, timeout: 60_000 },
			);
			pi.child.stdin?.end();
			const [here, there, far, past] = (await pi).stdout.split("\n\n");
			expect(here).toMatch(/^Up in this project · 1 run\n/);
			expect(there).toMatch(new RegExp(`^Up in ${elsewhere} · 1 run\\n`));
			const line = (id: string, facts: string) => new RegExp(`\\n  ○ ${id} · \\d+s · ${facts} · \\$0\\.\\d+\\n    `);
			expect(here).toMatch(new RegExp(`${line(c.runId, "3 waiting · 1 task open").source}test goal(\\n|$)`));
			expect(there).toMatch(new RegExp(`${line(d.runId, "2 waiting · no tasks open").source}Document it(\\n|$)`));
			expect(far).toBe("On lab · 1 agent\n  ○ tester · worker · waiting · parked\n    brief of tester");
			expect(past).toBe("Finished in this project · none yet\n");

			// Its end, by its files and then by what it left.
			await c.stop();
			const { roles, posts, tasks, briefs } = await eventually(() => feed.now().leftover);
			expect(feed.now().finished).toMatchObject([
				{ id: c.runId, goal: "test goal", outcome: "stopped", posts: c.board.last, dir: c.runDir },
			]);
			expect(feed.now().finished[0]!.members.map((m) => m.id)).toEqual(["coordinator", "worker-1", "verifier"]);
			expect([...roles]).toContainEqual(["worker-1", "worker"]);
			expect(posts.at(-1)).toMatchObject({ seq: c.board.last, from: "system" });
			expect(tasks).toMatchObject([
				{ n: taskOf(c, "worker-1"), agents: ["worker-1"], state: "completed", subject: "Build reader.py" },
				{ state: "canceled", why: "the run ended with no result from @verifier" },
			]);
			expect(briefs.get(taskOf(c, "worker-1"))!.text).toMatch(/^Build reader.py/);
			expect(mine.tasks.map((t) => t.state)).toEqual(["completed", "canceled"]);
			// Not why it waited before, and the run's own reason only if that was read in time.
			expect(mine.tasks[1]!.why ?? "the run ended").toMatch(/^the run ended/);
			expect([run(d)!.down, run(d)!.endedAt]).toEqual([undefined, undefined]);
		} finally {
			await feed.close();
			await Promise.all([c.stop(), d.stop()]);
			await lab.close();
		}
	}, 120_000);

	it("serves each brief as a task, from its post to the commits that deliver it", async () => {
		const cwd = repo();
		// With no waits, swarmfs does not start a process that ended again.
		const c = controller(cwd, { userPosts: "direct", resumeDelaysS: [] });
		let dies = false;
		let second: number | undefined;
		// worker-1 asks before it works; answered, it lands a commit and reports it.
		hook = (r) => {
			if (r.member === "verifier") {
				if (dies) return { tool: "bash", args: { command: "kill -9 $PPID" } };
				// A second brief comes while its first turn is under way, and its read tells it.
				second ??= c.board.postSync("coordinator", { to: ["verifier"], kind: "brief", text: "And its speed" }).seq;
				return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			}
			if (r.member !== "worker-1") return undefined;
			const land = `printf 'x = 1\\n' > reader.py && git add reader.py && git commit -qm 'Add reader.py' && git push -q . HEAD:${c.branch}`;
			const steps: Call[] =
				r.turn === 0
					? [{ tool: "post_message", args: { text: "@coordinator what do I call it?" } }]
					: [
							{ tool: "read_board" },
							{ tool: "bash", args: { command: land } },
							{ tool: "post_message", args: { text: "reader.py is on the team branch", kind: "result" } },
						];
			return steps[r.step] ?? { tool: "swarm_wait", args: { reason: "needs its name" } };
		};
		try {
			await c.start();
			const n = taskOf(c, "worker-1");
			await until(() => parked(c, "worker-1") && parked(c, "verifier"), 30_000, "both parked");
			expect(await shellRead(c, `tasks/${n}/status`)).toMatch(
				/^task=\d+ agent=worker-1 from=coordinator state=input-required since=\S+ subject="Build reader.py" why="@worker-1's turn ended with no result and no refusal \(parked · needs its name\): /,
			);
			expect(await shellRead(c, `tasks/${n}/artifacts/ndb`)).toBe("");
			expect(await shellRead(c, `tasks/${second}/status`)).toMatch(/ agent=verifier .* state=input-required /);
			// The user answers from the shell, and one waits for the task there.
			const user = await Client.dial(`unix!${c.userSocket}`, { uname: "user" });
			const wait = await user.walk(`tasks/${n}/wait`);
			await user.open(wait, 0);
			await user.writeFile("agents/worker-1/post", "reader.py\n");
			expect(Buffer.from(await user.read(wait, 0)).toString()).toBe("working\n");
			user.close();
			expect(await shellRead(c, `tasks/${n}/wait`)).toBe("completed\n");
			const question = c.board.entries.find((e) => e.from === "worker-1")!.seq;
			const answer = c.board.entries.find((e) => e.from === "user")!.seq;
			const result = c.board.entries.find((e) => e.kind === "result")!.seq;
			expect(await shellRead(c, `tasks/${n}/out`)).toBe("reader.py is on the team branch\n");
			expect(await shellRead(c, `tasks/${n}/events`)).toBe(
				[
					`post ${n} coordinator brief`,
					"state submitted",
					"state working",
					`post ${question} worker-1 message`,
					"state input-required",
					`post ${answer} user message`,
					"state working",
					`post ${result} worker-1 result`,
					"state completed",
					"",
				].join("\n"),
			);
			// Its artifact is the commit it landed, whatever its checkout holds now.
			const sha = execFileSync("git", ["rev-parse", c.branch], { cwd, encoding: "utf8" }).trim();
			writeFileSync(join(c.runDir, "worktrees", "worker-1", "reader.py"), "x = 2\n");
			expect(await shellRead(c, `tasks/${n}/artifacts/ndb`)).toMatch(
				new RegExp(
					`^artifact=1 agent=worker-1 id=${sha} date=\\S+ name="Add reader.py"\\n\\tfile=reader.py size=6\\n$`,
				),
			);
			expect(await shellRead(c, `tasks/${result}/artifacts/${sha.slice(0, 7)}/files/reader.py`)).toBe("x = 1\n");
			expect(await shellRead(c, `tasks/${n}/artifacts/1/body.patch`)).toMatch(
				new RegExp(`^From ${sha} [^]*\\nSubject: Add reader.py\\n[^]*\\n\\+x = 1\\n$`),
			);
			expect(JSON.parse(await shellRead(c, `tasks/${n}/json`))).toMatchObject({
				id: `${c.runId}/${n}`,
				contextId: c.runId,
				status: { state: "TASK_STATE_COMPLETED", message: { messageId: `${c.runId}/${result}`, role: "ROLE_AGENT" } },
				artifacts: [{ artifactId: sha, name: "Add reader.py", parts: [{}, { filename: "reader.py" }] }],
			});

			// The verifier's: canceled when the user stops it, taken up by its replacement, failed when that ends too.
			const v = taskOf(c, "verifier");
			const stopped = shellRead(c, `tasks/${v}/wait`);
			await c.stopMember("verifier");
			expect(await stopped).toBe("canceled\n");
			await c.replace("verifier");
			await until(() => parked(c, "verifier") && c.idle(), 30_000, "the new verifier parked");
			expect(await shellRead(c, `tasks/${v}/status`)).toContain(" state=input-required ");
			dies = true;
			c.post({ text: "@verifier check reader.py" });
			await until(() => c.snapshot().members.find((m) => m.id === "verifier")?.state === "stopped", 30_000, "its end");
			expect(await shellRead(c, `tasks/${v}/status`)).toMatch(
				/ state=failed .* why="@verifier's process ended \(SIGKILL\), not started again: /,
			);
			// The coordinator's word to it is about its latest task.
			const last = "state canceled\nstate working\nstate input-required\n";
			expect(await shellRead(c, `tasks/${v}/events`)).toMatch(new RegExp(`${last}state working\nstate failed\n$`));
			expect(await shellRead(c, `tasks/${second}/events`)).toMatch(
				new RegExp(`${last}post \\d+ coordinator message\nstate working\nstate failed\n$`),
			);

			// Once the run is over, its folder has them, with a commit that landed when nobody looked any more. The
			// files of the commits are only in git, and the checkout that says whose they are has gone.
			const tree = join(c.runDir, "worktrees", "worker-1");
			const paths = ["ndb", ...["artifacts/1/id", "events", "out"].map((f) => `${n}/${f}`)];
			const served = await Promise.all([...paths, `${n}/artifacts/ndb`].map((f) => shellRead(c, `tasks/${f}`)));
			const more = "git checkout -q . && echo more > notes.txt && git add notes.txt && git commit -qm Notes";
			execFileSync("bash", ["-c", `${more} && git push -q . HEAD:${c.branch}`], { cwd: tree });
			await c.stop();
			const kept = (path: string) => readFileSync(join(c.runDir, "tasks", path), "utf8");
			expect(paths.map(kept)).toEqual(served.slice(0, -1));
			const [landed, late] = kept(`${n}/artifacts/ndb`).split("\n\n");
			expect(`${landed}\n`).toBe(served.at(-1));
			expect(late).toMatch(/^artifact=2 agent=worker-1 id=\w{40} date=\S+ name=Notes\n\tfile=notes.txt size=5\n$/);
			expect(existsSync(join(c.runDir, "tasks", `${n}`, "artifacts", "1", "files"))).toBe(false);
			expect(existsSync(tree)).toBe(false);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 120_000);

	/** worker-1 writes its files and says so in a message: it never posts a result. */
	const writesFiles: typeof hook = (r) => {
		if (r.member !== "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		const steps: Call[] = [
			{
				tool: "bash",
				args: { command: "mkdir -p src __pycache__ && printf 'x = 1\\n' > src/reader.py && touch __pycache__/a" },
			},
			{ tool: "post_message", args: { text: "@coordinator src/reader.py is there" } },
		];
		return (r.turn === 0 && steps[r.step]) || { tool: "swarm_wait" };
	};

	it("without git, gives a task its member's files, and ends the open tasks with the run", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: folderPlan() });
		hook = writesFiles;
		try {
			await c.start();
			const n = taskOf(c, "worker-1");
			const v = taskOf(c, "verifier");
			await until(() => parked(c, "worker-1") && parked(c, "verifier"), 30_000, "both parked");
			expect(await shellRead(c, `tasks/${n}/artifacts/ndb`)).toMatch(
				/^artifact=1 agent=worker-1 id=folder-worker-1 date=\S+ name="@worker-1's folder as it is now"\n\tfile=src\/reader.py size=6\n\tleft=__pycache__ why="a cache or an installed dependency"\n$/,
			);
			expect(await shellRead(c, `tasks/${n}/artifacts/1/files/src/reader.py`)).toBe("x = 1\n");
			const user = await Client.dial(`unix!${c.userSocket}`, { uname: "user" });
			const opened = async (path: string) => {
				const fid = await user.walk(path);
				await user.open(fid, 0);
				return fid;
			};
			const waits = [await opened(`tasks/${n}/wait`), await opened(`tasks/${v}/wait`)].map((fid) => user.read(fid, 0));
			// In the user's folder too, where it is mounted. A search of the artifacts waits for nothing.
			const folder = join(mkdtempSync(join(tmpdir(), "swarm-user-")), "swarm");
			if (FUSE) await c.mount(folder);
			const shell = (command: string) =>
				promisify(execFile)("bash", ["-c", command, "sh", join(folder, "tasks", String(n))], { timeout: 30_000 }).then(
					(r) => r.stdout,
					(err) => `${err.stderr}`,
				);
			const found = await shell('grep -r "x = 1" "$1/artifacts"');
			const cat = shell('cat "$1/wait"');
			if (FUSE) {
				expect(found).toBe(`${folder}/tasks/${n}/artifacts/1/files/src/reader.py:x = 1\n`);
				await sleep(500);
			}
			cpSync(join(c.runDir, "folders", "worker-1"), join(c.runDir, "folders", "verifier"), { recursive: true });
			memberPost(c, "verifier", { text: "src/reader.py checked. @coordinator signed off.", kind: "result" });
			const status = user.readText(`tasks/${n}/events`);
			// Something is where one of the tasks' files is to stay: the run ends without it, and says so.
			mkdirSync(join(c.runDir, "tasks", `${n}`, "in"), { recursive: true });
			expect(((await c.finish("Done")) as RunResults).outcome).toBe("done");
			expect(c.board.entries.at(-1)?.text).toMatch(/; not all of the tasks' files could be kept: .*\/in'$/);
			expect(readFileSync(join(c.runDir, "tasks", `${v}`, "in"), "utf8")).toBe(
				`${c.board.entries.find((e) => e.seq === v)!.text}\n`,
			);
			// The finish ended the worker's task, and the reads that waited for it had that before the files went.
			expect((await Promise.all(waits)).map((b) => Buffer.from(b).toString())).toEqual(["completed\n", "completed\n"]);
			expect(await cat).toEqual(FUSE ? "completed\n" : expect.stringContaining("No such file"));
			expect(await status).toMatch(/state input-required\nstate completed\n$/);
			user.close();
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("cancels the open tasks of a run finished early for a blocker, whatever they delivered", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: folderPlan() });
		hook = writesFiles;
		try {
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"), 30_000, "both parked");
			const n = taskOf(c, "worker-1");
			expect(await shellRead(c, `tasks/${n}/artifacts/ndb`)).toContain("file=src/reader.py");
			const user = await Client.dial(`unix!${c.userSocket}`, { uname: "user" });
			const events = user.readText(`tasks/${n}/events`);
			await user.readText("goal");
			await c.finish("Stopped", "the provider is down");
			expect(await events).toMatch(/state input-required\nstate canceled\n$/);
			user.close();
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 60_000);

	it("gives work to an agent of another computer, and does work for one, each a task like any other", async () => {
		const lab = await otherComputer(["coordinator"]);
		const c = controller(repo(), { userPosts: "direct" }, [], undefined, undefined, {
			onSuggestion: async () => undefined,
		});
		const theirs = () => c.board.entries.find((e) => e.kind === "brief" && e.from !== "coordinator");
		// worker-1 answers the brief from the other computer by its number, and names no one.
		hook = (r) => {
			if (r.step === 0) return { tool: "read_board" };
			if (r.member !== "worker-1" || r.turn === 0 || r.step > 1) return { tool: "swarm_wait" };
			return { tool: "post_message", args: { text: "Python 3.13", kind: "result", ref: theirs()!.seq } };
		};
		let wire: Client | undefined;
		try {
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"), 30_000, "everyone parked");
			// The coordinator's brief is a task here, and one on the other computer's board is the same post.
			const n = c.post({ to: ["tester"], kind: "brief", text: "Run the tests on your computer" }).seq;
			expect(await shellRead(c, `tasks/${n}/status`)).toMatch(/ agent=tester from=coordinator state=submitted /);
			const asked = await eventually(() => lab.run.board.entries.find((e) => e.kind === "brief"));
			expect(asked).toMatchObject({ to: ["tester"], text: "Run the tests on your computer" });
			expect(eventOf(asked)).toEqual(eventOf(c.board.entries.find((e) => e.seq === n)!));
			const done = shellRead(c, `tasks/${n}/wait`);
			await lab.run.member("tester").post({ kind: "result", ref: asked.seq, text: "12 passed" });
			expect(await done).toBe("completed\n");
			expect(await shellRead(c, `tasks/${n}/out`)).toBe("12 passed\n");
			// Its name is its own here: a new agent of this run gets another.
			const twin = { id: "tester", role: "worker" as const, brief: "Run them here", why: "" };
			const taken = "@tester is an agent outside this run already";
			await expect(c.suggestions.add(twin)).rejects.toThrow(taken);
			// Also when that agent came up while the user was asked.
			const { join: joins } = c as unknown as { join(m: PlanMember, s: AbortSignal): Promise<unknown> };
			const late = joins.call(c, { ...twin, workspace: { kind: "readonly" } }, new AbortController().signal);
			await expect(late).rejects.toThrow(taken);
			expect(existsSync(join(home, ".pi", "agent", "agents", "tester"))).toBe(false);

			// Theirs wakes worker-1, whose result goes back to who asked.
			const brief = lab.run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Which Python?" });
			await until(() => theirs() !== undefined, 20_000, "the brief from the other computer");
			const m = theirs()!.seq;
			expect(await shellRead(c, `tasks/${m}/in`)).toBe("Which Python?\n");
			const back = await eventually(() => lab.run.board.entries.find((e) => e.from === "worker-1"));
			expect(back).toMatchObject({ kind: "result", ref: brief.seq, to: ["coordinator"], text: "Python 3.13" });
			expect(await shellRead(c, `tasks/${m}/status`)).toMatch(/ agent=worker-1 from=coordinator-lab state=completed /);
			const states = "state submitted\nstate working\n";
			expect((await shellRead(c, `tasks/${m}/events`)).replace(/^post .*\n/gm, "")).toBe(`${states}state completed\n`);

			// The other computer has its own view of the work, and none of this one's files.
			wire = await lab.wire();
			for (const path of ["tasks", "tasks/ndb", `tasks/${n}/status`, `tasks/${m}/artifacts/ndb`])
				await expect(wire.walk(path), path).rejects.toThrow("file does not exist");

			// From the moment this run stops, no agent of it reads a post from there.
			const { outside } = c as unknown as { outside: Outside };
			const stopped = c.stop();
			expect(() => outside.take("")).toThrow("its run is ending");
			await stopped;
		} finally {
			hook = undefined;
			wire?.close();
			await c.stop();
			await lab.close();
		}
	}, 120_000);

	it("writes to an agent of another computer as to a member, and lets that computer read no more of the run", async () => {
		const lab = await otherComputer();
		const told: BoardEntry[] = [];
		const c = controller(repo(), { userPosts: "direct" }, [], undefined, undefined, {
			onUserPost: (e) => told.push(e),
		});
		// What a model fills in with a word for nothing is not there.
		const asks: Call[] = [
			{ tool: "whois", args: { name: "tester", skill: "None" } },
			{ tool: "post_message", args: { text: "@tester which Python is there?", introduces: "none", share: "N/A" } },
		];
		hook = (r) => {
			if (r.member === "worker-1" && r.turn === 0) return asks[r.step] ?? { tool: "swarm_wait" };
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		const from = stub.count("worker-1");
		const mine = () => stub.requests.filter((r) => r.member === "worker-1").slice(from);
		const open: Client[] = [];
		try {
			await c.start();
			await until(() => lab.run.board.entries.length > 0, 30_000, "worker-1's question on the other computer");
			// The model was told what it is, and that it writes to it as to a member.
			expect(
				JSON.stringify(
					mine()
						.find((r) => r.step === 1)!
						.messages.at(-1),
				),
			).toContain("@tester is not in this run, but you can write to it as you write to a member");
			const [asked] = lab.run.board.entries;
			expect(asked).toMatchObject({ from: "worker-1", to: ["tester"], text: "@tester which Python is there?" });
			const env = { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
			expect(eventOf(asked!)?.pubkey).toBe(publicKeyOf("worker-1", env));
			expect(verifyEvent(eventOf(asked!)!)).toBeUndefined();
			// The answer wakes it, as a member's does.
			await until(() => parked(c, "worker-1"), 20_000, "worker-1 parked");
			await lab.run.member("tester").post({ to: ["worker-1"], ref: asked!.seq, text: "3.13, with make" });
			await until(() => mine().some((r) => r.turn === 1 && r.step === 1), 20_000, "worker-1 woken by the answer");
			expect(
				JSON.stringify(
					mine()
						.find((r) => r.turn === 1 && r.step === 1)!
						.messages.at(-1),
				),
			).toMatch(/@?tester.*3\.13, with make/);

			// The user writes to it from the run's files, and its answer to them is shown in their session.
			const user = await Client.dial(`unix!${c.userSocket}`, { uname: "me" });
			open.push(user);
			await user.writeFile("agents/tester/post", "And which shell?\n");
			expect(await user.readText("agents/tester/post")).toMatch(/^Seq: \d+\n/);
			const second = await lab.run.postBy("user-home");
			expect(told).toEqual([]);
			await lab.run.member("tester").post({ to: ["user-home"], ref: second.seq, text: "bash" });
			await until(() => told.length > 0, 10_000, "the answer to the user");
			expect(told).toMatchObject([{ from: "tester", to: ["user"], text: "bash" }]);

			// Of all the files the run has, the other computer may open four. A folder that is new at the
			// root, which no one thought of there, is not among them: what is not named for it is not there.
			const own = (c as unknown as { files: { attach(uname: string, aname: string): Node } }).files;
			const attach = own.attach;
			own.attach = (uname, aname) => {
				const root = attach(uname, aname);
				const added = dir("/novel", () => [textFile("/novel/secret", () => "x\n")]);
				return { ...root, children: async (fid) => [...((await root.children?.(fid)) ?? []), added] };
			};
			const tree = async (fs: Client, path = ""): Promise<string[]> => {
				const below = (await fs.readdir(path)).map(async (d) => {
					const at = path ? `${path}/${d.name}` : d.name;
					return [at, ...(d.mode & DMDIR ? await tree(fs, at) : [])];
				});
				return (await Promise.all(below)).flat();
			};
			const [files, wire] = [await Client.dial(c.addr, { uname: "none" }), await lab.wire()];
			open.push(files, wire);
			const ofWorker = ["agents/worker-1", "agents/worker-1/signed", "agents/worker-1/status"];
			const may = ["agents", ...ofWorker, "board", "board/events", "ndb"];
			// The user wrote there, and so can be answered: that computer has their name, and no more.
			const named = ["agents/user", "agents/user/signed", "agents/user/status"];
			expect((await tree(wire)).sort()).toEqual([...may, ...named].sort());
			for (const file of ["status", "signed"])
				await expect(wire.readText(`agents/user/${file}`)).rejects.toThrow(/its (status|signed card) is not offered/);
			const rest = (await tree(files)).filter((p) => !may.includes(p));
			expect(rest).toEqual(
				expect.arrayContaining(["novel/secret", "goal", "cs", "board/1", "board/log", "agents/worker-1/card"]),
			);
			for (const path of rest) await expect(wire.walk(path), path).rejects.toThrow("file does not exist");
			await expect(wire.withOpen("board/events", OREAD, (fid) => wire.read(fid, 0))).resolves.toHaveLength(0);
		} finally {
			hook = undefined;
			for (const fs of open) fs.close();
			await c.stop();
			await lab.close();
		}
	}, 120_000);

	it("learns from a member who an agent of another computer is, and writes to it", async () => {
		const lab = await otherComputer();
		const c = controller(repo(), {}, [], undefined, undefined, { plan: withWorker2() });
		const text = "@worker-2, @tester knows macOS";
		const asks: Call[] = [
			{ tool: "whois", args: { name: "@tester" } },
			{ tool: "post_message", args: { text: "@tester which Python is there?" } },
		];
		hook = (r) => {
			if (r.member === "worker-1" && r.turn === 0 && r.step === 0)
				return { tool: "post_message", args: { text, introduces: "tester" } };
			const met = r.member === "worker-2" && JSON.stringify(r.messages).includes("(introduces @tester)");
			return (met ? asks.shift() : undefined) ?? { tool: r.step === 0 ? "read_board" : "swarm_wait" };
		};
		const from = stub.requests.length;
		try {
			await c.start();
			const asked = await eventually(() => lab.run.board.entries[0]);
			// The introduction itself was not for the agent it is about.
			expect(asked).toMatchObject({ from: "worker-2", to: ["tester"], text: "@tester which Python is there?" });
			const said = c.board.entries.find((e) => e.introduces)!;
			expect(said).toMatchObject({ from: "worker-1", to: ["worker-2"], text, introduces: "tester" });
			const mine = stub.requests.slice(from).filter((r) => r.member === "worker-2");
			const answer = JSON.stringify(mine.find((r) => JSON.stringify(r.messages).includes('"whois"'))!.messages.at(-1));
			const day = { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" } as const;
			expect(answer).toContain(
				`You have not worked with @tester yet. @worker-1 introduced it to you on ${new Date(said.ts).toLocaleDateString("en-GB", day)}`,
			);
			// Its list has the keys, and no agent was shown a card or a signature.
			const env = { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
			const contact = loadContacts("worker-2", env).find((x) => x.name === "tester");
			const by = publicKeyOf("worker-1", env)!;
			expect(contact?.pubkey).toBe(publicKeyOf("tester", lab.env));
			expect(contact?.introduced).toMatchObject({ by: "worker-1", bykey: by });
			const [, card] = said.nostr!.tags.find((t) => t[0] === "card")!;
			for (const secret of ["computer=", said.nostr!.sig, (JSON.parse(card!) as { sig: string }).sig])
				expect(JSON.stringify(stub.requests.slice(from))).not.toContain(secret);

			// The coordinator has no process of its own: this one keeps its contacts, signs its card, and
			// adds the card of whom it introduces to its posts.
			await new BoardFiles(c.addr, "verifier", signerOf("verifier", env)).post({
				to: ["coordinator"],
				text: "@tester knows macOS",
				introduces: "tester",
			});
			expect(c.whois("tester")).toContain("You have not worked with @tester yet. @verifier introduced it to you on");
			const told = c.post(await c.withCard({ to: ["verifier"], text: "@tester knows macOS", introduces: "@tester" }));
			expect(told).toMatchObject({ from: "coordinator", to: ["verifier"], introduces: "tester" });
			const files = await Client.dial(c.addr, { uname: "none" });
			const own = await files.readText("agents/coordinator/signed").finally(() => files.close());
			expect(checkCard(own)).toMatchObject({ agent: "coordinator", pubkey: publicKeyOf("coordinator", env) });
		} finally {
			hook = undefined;
			await c.stop();
			await lab.close();
		}
	}, 120_000);

	it("asks the user before an agent of a computer they have not accepted can be written to", async () => {
		const lab = await otherComputer();
		// A third computer, which lab's user accepts and the tests' user does not. Its own user accepts both.
		const far = newHost();
		const theirs = new Remote({ env: far.env });
		const env = { ...process.env, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
		const file = hostsPath(env.PI_CODING_AGENT_DIR);
		const key = (e: NodeJS.ProcessEnv) => publicKeyOf("user", e)!;
		const asks: ComputerAsk[] = [];
		let answer: (a: Acceptance) => void = () => {};
		const c = controller(repo(), {}, [], undefined, undefined, {
			onIntroduction: (ask) => {
				asks.push(ask);
				return new Promise((r) => {
					answer = r;
				});
			},
		});
		const does: Call[] = [
			{ tool: "whois", args: { name: "mac" } },
			{ tool: "post_message", args: { text: "@mac which macOS is it?" } },
		];
		hook = (r) => {
			const up = r.member === "worker-1" && JSON.stringify(r.messages).includes("mac is up: write to it");
			return (up ? does.shift() : undefined) ?? { tool: r.step === 0 ? "read_board" : "swarm_wait" };
		};
		const from = stub.requests.length;
		const read = (text: string) =>
			stub.requests.slice(from).some((r) => r.member === "worker-1" && JSON.stringify(r.messages).includes(text));
		const beyond = await startRun(far, ["mac"]);
		try {
			const user = `sys=home pubkey=${key(env)}\n\toffer=mac\n`;
			const accepts = `listen=tcp!127.0.0.1!0\n\nsys=lab pubkey=${key(lab.env)}\n\toffer=mac\n\n${user}`;
			writeFileSync(hostsPath(far.dir), accepts, { mode: 0o600 });
			await theirs.start();
			const at = { pubkey: key(far.env), addr: theirs.listening! };
			acceptHost(hostsPath(lab.env.PI_CODING_AGENT_DIR!), { sys: "far", ...at }, "the tests' own", key(lab.env));
			// A card leaves out an address on 127.0.0.1, so mac signs one with it here.
			await beyond.member("mac").signCard(at);
			await c.start();
			await until(() => parked(c, "worker-1"), 30_000, "worker-1 parked");
			const tester = lab.run.member("tester");
			const introduced = () =>
				tester
					.post({ to: ["worker-1"], text: "@worker-1, @mac knows macOS", introduces: "mac" })
					.catch(() => undefined);
			await eventually(introduced, "mac on lab");

			/** What Pi's footer has: it is drawn again each time the run says that something changed. */
			let footer = c.suggestions?.question;
			c.subscribe(() => {
				footer = c.suggestions?.question;
			});
			const asked = await eventually(() => asks[0]);
			expect(asked).toMatchObject({ by: "tester", on: "lab", agent: "mac", ...at });
			await until(() => footer === "accept the computer of mac?", 10_000, "the reminder");
			const before = readFileSync(file, "utf8");
			// worker-1 has the post by now. It cannot write to mac, and nothing was said of whose it is.
			await until(() => read("The user decides, and until then no one here can write to mac"), 30_000, "the note");
			expect(before).not.toContain(at.pubkey);
			expect(c.whois("mac")).toContain("No one is called @mac in this run");
			answer({ accept: true, sys: "far" });

			const got = await eventually(() => beyond.board.entries[0]);
			expect(got).toMatchObject({ from: "worker-1", to: ["mac"], text: "@mac which macOS is it?" });
			expect(footer).toBeUndefined();
			expect(read("You have not worked with @mac yet. @tester introduced it to you on")).toBe(true);
			expect(readFileSync(file, "utf8").slice(before.length)).toMatch(
				new RegExp(`^\\n# tester introduced mac.*\\nsys=far pubkey=${at.pubkey} addr=${at.addr}\\n$`),
			);
			// Its answer comes back as a local agent's does.
			await beyond.member("mac").post({ ref: got.seq, text: "macOS 27" });
			await until(() => read("macOS 27"), 30_000, "worker-1 reads the answer");
			for (const secret of [at.pubkey, at.addr])
				expect(JSON.stringify(stub.requests.slice(from)), secret).not.toContain(secret);
		} finally {
			hook = undefined;
			await c.stop();
			await beyond.end();
			await theirs.stop();
			await lab.close();
			far.remove();
		}
	}, 120_000);

	describe("work that agents ask of each other", () => {
		type Request = Parameters<Script>[0];
		type Does = (r: Request) => ReturnType<Script> | undefined;
		/** Members whose next call follows from what is on the board. With nothing to do, they read it and park. */
		const acting =
			(does: Record<string, Does>): typeof hook =>
			(r) =>
				does[r.member]?.(r) ?? (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		const post = (args: Record<string, unknown>): Call => ({ tool: "post_message", args });
		/** The first post of `from`'s of a kind, if it is there yet. */
		const first = (c: SwarmController, from: string, kind: string) =>
			c.board.entries.find((e) => e.from === from && e.kind === kind);
		const lastTold = (r: Request) => JSON.stringify(r.messages.at(-1));
		/** Something that a member's model waits for, to keep its turn in progress. */
		const gate = () => {
			let open = () => {};
			const opened = new Promise<void>((r) => {
				open = r;
			});
			return { open: () => open(), opened };
		};

		it("a worker finds an agent by its skill, gives it a part of its task, and finishes its own with the result", async () => {
			const mentions: BoardEntry[] = [];
			const c = controller(repo(), {}, mentions);
			const { open, opened } = gate();
			hook = acting({
				"worker-1": (r) => {
					if (!first(c, "worker-1", "brief")) {
						if (r.step === 0) return { tool: "whois", args: { skill: "verifier" } };
						const found = /With the skill verifier:.*?@([\w-]+): /.exec(lastTold(r))?.[1];
						return post({ kind: "brief", to: [found], text: "Try reader.py on an empty file" });
					}
					if (first(c, "verifier", "result") && !first(c, "worker-1", "result"))
						return post({ kind: "result", text: "@coordinator reader.py is there, and reads an empty file" });
				},
				verifier: () => {
					const part = first(c, "worker-1", "brief");
					// It reads the part before it answers, also when that came before its own first turn.
					if (!part || (c.board.cursors.get("verifier") ?? 0) < part.seq || first(c, "verifier", "result")) return;
					// It names no one: its answer goes to whoever asked.
					return { ...post({ kind: "result", ref: part.seq, text: "It reads an empty file" }), after: opened };
				},
			});
			try {
				await c.start();
				const n = taskOf(c, "worker-1");
				await until(() => parked(c, "worker-1"), 30_000, "worker-1 waiting for the part");
				const part = first(c, "worker-1", "brief")!.seq;
				await until(() => (c.board.cursors.get("verifier") ?? 0) >= part, 30_000, "the verifier told of its part");
				expect(await shellRead(c, `tasks/${part}/status`)).toMatch(
					new RegExp(`^task=${part} agent=verifier from=worker-1 parent=${n} state=working `),
				);
				expect(await shellRead(c, `tasks/${n}/status`)).toMatch(
					new RegExp(` part=${part} state=working .* why="@worker-1 waits for @verifier \\(task ${part}\\)"`),
				);
				const done = shellRead(c, `tasks/${n}/wait`);
				open();
				expect(await done).toBe("completed\n");
				expect(await shellRead(c, `tasks/${part}/out`)).toBe("It reads an empty file\n");
				// It never stood still, and the coordinator had no part in it: it read the end result alone.
				expect(await statesOf(c, "worker-1")).toEqual(["submitted", "working", "completed"]);
				const since = c.board.entries.filter((e) => e.seq >= part);
				expect(since.map((e) => [e.from, e.kind, e.to])).toEqual([
					["worker-1", "brief", ["verifier"]],
					["verifier", "result", ["worker-1"]],
					["worker-1", "result", ["coordinator"]],
				]);
				await until(() => mentions.length > 0, 10_000, "the coordinator told of the result");
				expect(mentions.map((e) => e.seq)).toEqual([since[2]!.seq]);
			} finally {
				open();
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it("a worker hands its task on, and the other's result completes both and reaches who asked first", async () => {
			const mentions: BoardEntry[] = [];
			const c = controller(repo(), {}, mentions);
			const { open, opened } = gate();
			let told = "";
			hook = acting({
				"worker-1": (r) => {
					if (!first(c, "worker-1", "brief"))
						return post({ whole: true, to: ["verifier"], text: "You know this format, and I do not" });
					if (r.step === 1) told = lastTold(r);
				},
				verifier: () => {
					const task = first(c, "worker-1", "brief");
					if (!task || first(c, "verifier", "result")) return;
					return { ...post({ kind: "result", ref: task.seq, text: "reader.py is there" }), after: opened };
				},
			});
			try {
				await c.start();
				const n = taskOf(c, "worker-1");
				await until(() => parked(c, "worker-1"), 30_000, "worker-1 done with it");
				const on = first(c, "worker-1", "brief")!;
				expect(on.text).toBe("You know this format, and I do not\n\nThe task, as it was asked for:\n\nBuild reader.py");
				expect(told).toContain(`Posted #${on.seq} to @verifier`);
				expect(told).toContain("That task is @verifier's now: the result goes to whoever asked you for it.");
				expect(await shellRead(c, `tasks/${n}/status`)).toMatch(
					new RegExp(
						` handed=${on.seq} state=working .* why="@worker-1 handed it on to @verifier \\(task ${on.seq}\\)"`,
					),
				);
				const both = [n, on.seq].map((t) => shellRead(c, `tasks/${t}/wait`));
				const wakes = () => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
				const before = wakes();
				open();
				expect(await Promise.all(both)).toEqual(["completed\n", "completed\n"]);
				expect(await shellRead(c, `tasks/${n}/out`)).toBe("reader.py is there\n");
				// It names no one. The coordinator asked first, and is woken; worker-1 has nothing left to do.
				const result = first(c, "verifier", "result")!;
				expect(result).toMatchObject({ to: ["coordinator", "worker-1"], wake: ["coordinator"] });
				await until(() => mentions.some((e) => e.seq === result.seq), 10_000, "the coordinator told of the result");
				expect(wakes()).toBe(before);
			} finally {
				open();
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it("no one gets back work that they had, also when it went over another computer", async () => {
			const lab = await otherComputer();
			const c = controller(repo());
			const errors: string[] = [];
			const text = "Count the rows of big.csv";
			hook = acting({
				"worker-1": () => {
					if (!first(c, "worker-1", "brief")) return post({ kind: "brief", to: ["verifier"], text });
					if (first(c, "verifier", "result") && !first(c, "worker-1", "result"))
						return post({ kind: "result", text: "@coordinator 1200 rows" });
				},
				// It would give the work back to worker-1, which gets a message, then all of it; told that it cannot, it
				// asks the agent on the other computer.
				verifier: (r) => {
					const part = first(c, "worker-1", "brief");
					if (!part) return;
					const { seq: ref } = part;
					if (!first(c, "verifier", "message")) return post({ kind: "brief", ref, to: ["worker-1"], text });
					if (!first(c, "verifier", "brief")) {
						const said = /Posted #\d+ to @worker-1, [^.]*\.|Post not sent: @worker-1 had .*?refuse #\d+/.exec(
							lastTold(r),
						)?.[0];
						if (said) errors.push(said);
						const whole = !said?.startsWith("Post not sent");
						return post({ kind: "brief", ref, text, ...(whole ? { to: ["worker-1"], whole } : { to: ["tester"] }) });
					}
					if (first(c, "tester", "result") && !first(c, "verifier", "result"))
						return post({ kind: "result", ref, text: "1200 rows" });
				},
			});
			try {
				await c.start();
				const asked = await eventually(() => lab.run.board.entries.find((e) => e.kind === "brief"));
				expect(asked).toMatchObject({ to: ["tester"], text });
				const part = first(c, "worker-1", "brief")!.seq;
				expect(errors).toEqual([
					`Posted #${first(c, "verifier", "message")!.seq} to @worker-1, as a message: they had this work before you, and a brief cannot give it back.`,
					`Post not sent: @worker-1 had this work before you, and nobody gets the same work twice: #${part} went from @coordinator to @worker-1 to you. A brief asks for work: to tell or ask @worker-1 something, leave kind and whole out. To pass the work on, ask an agent that did not have it, or refuse #${part}`,
				]);
				// On the other computer's board neither the agent that was asked, nor one that it asks in turn, can.
				const [tester, other] = ["tester", "other"].map((id) => lab.run.member(id));
				const back = { to: ["worker-1"], kind: "brief" as const, whole: true, text };
				const not = "@worker-1 had this work before you, and nobody gets the same work twice";
				await expect(tester!.post({ ...back, ref: asked.seq })).rejects.toThrow(not);
				const half = await tester!.post({ to: ["other"], kind: "brief", ref: asked.seq, text: "The first half" });
				await expect(other!.post({ ...back, ref: half.entry.seq })).rejects.toThrow(not);
				expect(lab.run.board.entries.filter((e) => e.to.includes("worker-1"))).toEqual([]);

				// The answers go back the way that the work came, and wake each one that waits.
				const [n, far] = [taskOf(c, "worker-1"), first(c, "verifier", "brief")!.seq];
				const done = shellRead(c, `tasks/${n}/wait`);
				await tester!.post({ kind: "result", ref: asked.seq, text: "1200 rows" });
				expect(await done).toBe("completed\n");
				expect(await shellRead(c, `tasks/${far}/status`)).toMatch(
					new RegExp(` agent=tester from=verifier parent=${part} state=completed `),
				);
				expect(await shellRead(c, `tasks/${part}/status`)).toMatch(
					new RegExp(` agent=verifier from=worker-1 parent=${n} part=${far} state=completed `),
				);
			} finally {
				hook = undefined;
				await c.stop();
				await lab.close();
			}
		}, 120_000);

		it("a member sees a teammate's work once it is sent a copy, or in a space they agreed on, and not before", async () => {
			const cwd = repo();
			const c = controller(cwd, {}, [], undefined, undefined, { plan: withWorker2() });
			const its = `swarm/${c.runId}/worker-1`;
			const [tree, space] = [join(c.runDir, "worktrees", "worker-1"), join(c.runDir, "shared", "docs")];
			const sha = (ref: string) => execFileSync("git", ["rev-parse", ref], { cwd, encoding: "utf8" }).trim();
			const run = (command: string) => ({ call: { tool: "bash", args: { command } } });
			const write = (name: string) => ({ call: { tool: "write", args: { path: join(space, name), content: "A\n" } } });
			/** A step for once its member has read something. */
			const read = (text: string) => (told: string) => told.includes(text);
			const next: Record<string, { when?: (told: string) => boolean; call: Call }[]> = {
				"worker-1": [
					run("echo 'print(1)' > reader.py && git add reader.py && git commit -qm reader && echo draft > notes"),
					{ call: post({ kind: "result", text: "@worker-2 my reader runs, and has not landed" }) },
					{ when: read("May I see"), call: post({ kind: "result", text: "@worker-2 here it is", copy: true }) },
					{ call: post({ text: "@worker-2 shall we write the docs together?", share: "docs" }) },
					{ when: read("@worker-1 Yes"), ...write("a.md") },
					run(`echo B >> ${space}/a.md && echo 'print(2)' > reader.py && git commit -qam better`),
					{ call: post({ text: "@worker-2 it is better now" }) },
				],
				"worker-2": [
					{ when: read("my reader runs"), ...run(`cat ${tree}/reader.py`) },
					{ call: { tool: "read", args: { path: join(tree, "reader.py") } } },
					run(`git show ${its}:reader.py`),
					{ call: post({ text: "@worker-1 May I see your reader?" }) },
					{ when: read("@worker-2 here it is"), ...run(`git show ${its}:reader.py`) },
					{ when: read("shall we"), ...write("b.md") },
					{ call: post({ text: "@worker-1 Yes", share: "docs" }) },
					{ when: read("it is better now"), ...run(`cat ${space}/a.md && echo C > ${space}/c.md`) },
					run(`git show ${its}:reader.py`),
					run(`git show ${its}~1:reader.py`),
				],
				verifier: [
					run("echo ok > report.txt"),
					{ call: post({ kind: "result", text: "@coordinator nothing to check yet" }) },
				],
			};
			/** What each of a member's calls gave it, in order. */
			const got: Record<string, string[]> = { "worker-1": [], "worker-2": [], verifier: [] };
			const called = new Set<string>();
			hook = (r) => {
				if (called.delete(r.member)) got[r.member]!.push(lastTold(r));
				const step = next[r.member]?.[0];
				if (!step || step.when?.(JSON.stringify(r.messages)) === false) return { tool: "swarm_wait" };
				called.add(r.member);
				next[r.member]!.shift();
				return step.call;
			};
			try {
				await c.start();
				const calls = { "worker-1": 7, "worker-2": 10, verifier: 2 };
				await until(() => Object.entries(calls).every(([id, n]) => got[id]!.length === n), 60_000, "all the calls");
				const first = sha(`${its}~1`);
				const closed = "which no one else sees until @worker-1 opens it to them. Ask @worker-1 on the board";
				expect(got["worker-2"]).toEqual([
					expect.stringContaining(`Refused: ${tree}/reader.py is @worker-1's work, ${closed}`),
					expect.stringContaining(`Refused: ${tree}/reader.py is @worker-1's work, ${closed}`),
					expect.stringContaining(`Refused: ${its} has commits that are @worker-1's work alone, ${closed}`),
					expect.stringContaining("Posted #"),
					expect.stringContaining("print(1)"),
					expect.stringContaining(`${space}/b.md is a space that other agents share, and you have not agreed on it`),
					expect.stringContaining(`The space docs is the folder ${space}, which you share with @worker-1.`),
					expect.stringContaining("A\\nB"),
					// Its author went on, and sent no copy of that.
					expect.stringContaining(`Refused: ${its} has commits that are @worker-1's work alone`),
					expect.stringContaining("print(1)"),
				]);
				// Its result is not where anyone can see it, until a post sends a copy.
				expect(got["worker-1"]![1]).toContain(
					`Not on \`${c.branch}\` yet, so no one else sees it and it does not count: commit ${first.slice(0, 7)}, notes (not committed). To land what is part of your work: commit it, git rebase ${c.branch}, run the tests, then git push . HEAD:${c.branch}.`,
				);
				// Not said of a copy, of what is no result, or to one that lands nothing.
				for (const told of [got["worker-1"]![2], got["worker-1"]![6], got.verifier![1]]) {
					expect(told).toContain("Posted #");
					expect(told).not.toContain("it does not count");
				}
				expect(got["worker-1"]![2]).toContain(`to @worker-2, with a copy of your commit ${first.slice(0, 7)}.`);
				expect(got["worker-1"]![2]).toContain("What you have not committed is not in it: notes.");
				expect(got["worker-1"]![3]).toContain("@worker-2 can use it once it agrees, with a post that has share docs.");
				expect(readFileSync(join(space, "c.md"), "utf8")).toBe("C\n");
				expect(existsSync(join(space, "b.md"))).toBe(false);
				// What it read of the post says what it was sent.
				const told = JSON.stringify(stub.requests.filter((r) => r.member === "worker-2").at(-1)!.messages);
				expect(told).toContain(`sends you a copy of its work: commit ${first.slice(0, 7)}`);
				expect(told).toContain("offers you the space docs: to agree, answer it with share docs");
				// The user sees who was shown what, and the agent of the session sees no more than any other.
				const sent = c.board.entries.find((e) => e.copy)!;
				expect(await shellRead(c, "agents/worker-2/ns")).toMatch(
					new RegExp(
						`^agent=worker-2\\n\\tcopy=worker-1 commit=${first} post=${sent.seq}\\n\\tspace=docs path=shared/docs with=worker-1 post=\\d+\\n$`,
					),
				);
				expect(await shellRead(c, "agents/verifier/ns")).toBe("agent=verifier\n");
				expect(c.closed().work(join(tree, "reader.py"))).toContain(`is @worker-1's work, ${closed}`);
				expect(c.closed().commits(["show", its])).toContain("@worker-1's work alone");
				expect(c.closed().commits(["show", c.branch])).toBeUndefined();
				expect(c.closed().work(join(cwd, "README.md"))).toBeUndefined();
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it("an agent that made none of the work reviews it when the verifier is gone, and a finish goes by what it found", async () => {
			const cwd = repo();
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: withWorker2() });
			const from = stub.requests.length;
			const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
			const run = (command: string) => ({ call: { tool: "bash", args: { command } } });
			const land = (file: string) =>
				run(
					`echo 'print(1)' > ${file} && git add ${file} && git commit -qm ${file} && git rebase -q ${c.branch} && git push -q . HEAD:${c.branch}`,
				);
			const look = run(`git checkout -q --detach ${c.branch} && cat *.py`);
			const told = (id: string, n: number) => () =>
				c.board.entries.filter((e) => e.from === "coordinator" && e.seq > 5 && e.to.includes(id)).length >= n;
			const asked = () => c.board.entries.some((e) => e.from === "worker-2" && e.text.includes("a copy"));
			const sent = () => c.board.entries.some((e) => e.copy !== undefined);
			const next: Record<string, { when?: () => boolean; call: Call }[]> = {
				"worker-1": [
					land("reader.py"),
					{ call: post({ kind: "result", text: "@coordinator reader.py is in" }) },
					{ call: post({ text: "@worker-2 here it is", copy: true }), when: asked },
					{ ...land("writer.py"), when: told("worker-1", 1) },
					{ call: post({ text: "@coordinator writer.py is in" }) },
				],
				// It says that the work is good before it was shown it, then without a look at it, and then what it found.
				"worker-2": [
					{ call: post({ text: "Looks fine", review: "good" }), when: told("worker-2", 1) },
					{ call: post({ text: "@worker-1 please send me a copy" }) },
					{ call: post({ text: "Looks fine", review: "good" }), when: sent },
					look,
					{ call: post({ text: "There is no writer", review: "fault" }) },
					{ ...look, when: told("worker-2", 2) },
					{ call: post({ text: "Both run", review: "good" }) },
				],
			};
			hook = (r) => {
				const step = next[r.member]?.[0];
				if (!step || step.when?.() === false) return { tool: "swarm_wait" };
				next[r.member]!.shift();
				return step.call;
			};
			const idle = (id: string, left: number) =>
				until(() => next[id]!.length === left && parked(c, id), 30_000, `${id} with ${left} steps left`);
			const refusal = async () => ((await c.finish("done")) as FinishRefusal).refused;
			const ask = async (to: string) =>
				c.board.postSync(
					"coordinator",
					await c.withCard({ kind: "brief", to: [to], text: "Does it run?", review: "all" }),
				);
			try {
				await c.start();
				await Promise.all([idle("worker-1", 3), idle("worker-2", 7)]);
				await c.stopMember("verifier");
				expect(await refusal()).toMatch(
					/@verifier has not signed off on the last commit of .*, and is not running any more\. Ask @worker-2, who made none of the work, for a review: a post with kind brief and review all\. It sees only work that was opened to it, so @worker-1 sends it a copy, in a post with copy true\./,
				);
				await expect(ask("worker-1")).rejects.toThrow(
					"Post not sent: @worker-1 made some of all the work itself, and nobody signs off their own work. Ask @worker-2.",
				);
				const { seq } = await ask("worker-2");
				await idle("worker-2", 2);
				const saw = JSON.stringify(stub.requests.slice(from).filter((r) => r.member === "worker-2"));
				expect(saw).toContain(
					"Post not sent: @worker-1 has not opened its work to you, and nobody reviews work that is not open to them.",
				);
				expect(saw).toContain(
					`Post not sent: a review is of the commit that your last command ran at, with its files as that commit has them, and none ran so. Run git checkout --detach ${c.branch}, run the checks there`,
				);
				const fault = c.board.entries.at(-1)!;
				const at = git("rev-parse", c.branch);
				expect(fault).toMatchObject({ from: "worker-2", to: ["coordinator"], review: `fault ${at}` });
				expect(await shellRead(c, `tasks/${seq}/status`)).toMatch(
					new RegExp(` review=all found=fault at=${at} state=completed `),
				);
				expect(await shellRead(c, `tasks/${seq}/checked`)).toBe(`${at}\n`);

				// The fault keeps the run from ending until a new review of the new work finds it gone.
				expect(await refusal()).toContain(
					`@worker-2 found a fault in the work: see #${fault.seq}. @worker-1 can fix it, and then it needs a new review that finds it good`,
				);
				c.board.postSync("coordinator", { text: "@worker-1 please add the writer", to: ["worker-1"] });
				await idle("worker-1", 0);
				expect(await refusal()).toContain(
					`see #${fault.seq}. There is new work since: @worker-2 checks whether it is gone, and posts a result with review good`,
				);
				await ask("worker-2");
				await idle("worker-2", 0);
				expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
				expect(git("ls-tree", "--name-only", c.branch).split("\n")).toEqual(["README.md", "reader.py", "writer.py"]);
				// What has landed counts, so its author is told nothing of that.
				const its = JSON.stringify(stub.requests.slice(from).filter((r) => r.member === "worker-1"));
				expect(its).toContain("reader.py is in");
				expect(its).not.toContain("it does not count");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 120_000);

		it("an agent is told when the one that it waits for does not go on, and can finish without it", async () => {
			const c = controller(repo(), { resumeDelaysS: [] });
			const told: string[] = [];
			const parts = () => c.board.entries.filter((e) => e.from === "worker-1" && e.kind === "brief");
			hook = acting({
				"worker-1": (r) => {
					const last = /\[system\]\\n((?:stopped @verifier|verifier is stopped)[^"]*? ask another agent\.)/;
					const notice = last.exec(lastTold(r))?.[1];
					if (notice && told.length < parts().length) told.push(notice);
					if (told.length < parts().length) return;
					if (parts().length < 2) return post({ kind: "brief", to: ["verifier"], text: "Time the reader" });
					if (!first(c, "worker-1", "result"))
						return post({ kind: "result", text: "@coordinator reader.py is there, not timed" });
				},
				// First its key is refused, for good. Asked again, it parks with no answer, and the user stops it.
				verifier: () => (parts().length === 1 ? { fail: 401, message: "Incorrect API key provided" } : undefined),
			});
			try {
				await c.start();
				const done = shellRead(c, `tasks/${taskOf(c, "worker-1")}/wait`);
				await until(
					() => parts().length === 2 && parked(c, "worker-1") && parked(c, "verifier"),
					30_000,
					"both parked",
				);
				await c.stopMember("verifier");
				await until(() => first(c, "worker-1", "result") !== undefined, 20_000, "worker-1's own result");
				const [one, two] = parts().map((e) => e.seq);
				expect(told).toEqual([
					expect.stringMatching(`^verifier is stopped: .* @worker-1 waits for its result of #${one}: go on without it`),
					`stopped @verifier. @worker-1 waits for its result of #${one} and #${two}: go on without it, or ask another agent.`,
				]);
				await done;
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it("work that is not done by its time is canceled, and both sides know", async () => {
			const c = controller(repo());
			const [asked, late] = [{ worker: "", verifier: "" }, "Time is up, with no result"];
			hook = acting({
				"worker-1": (r) => {
					// Three seconds.
					if (!first(c, "worker-1", "brief"))
						return post({ kind: "brief", to: ["verifier"], text: "Time the reader", due: 0.05 });
					if (lastTold(r).includes(late)) asked.worker = lastTold(r);
					if (asked.worker && !first(c, "worker-1", "result"))
						return post({ kind: "result", text: "@coordinator reader.py is there, not timed" });
				},
				// It parks, with no answer.
				verifier: (r) => {
					if (lastTold(r).includes(late)) asked.verifier = lastTold(r);
					return undefined;
				},
			});
			try {
				await c.start();
				const n = taskOf(c, "worker-1");
				expect(await shellRead(c, `tasks/${n}/wait`)).toBe("completed\n");
				const part = first(c, "worker-1", "brief")!;
				expect(part.due! - part.ts).toBeLessThanOrEqual(3000);
				expect(await shellRead(c, `tasks/${part.seq}/status`)).toMatch(
					/ due=\S+ state=canceled .* why="it was needed by \S+, and no result came by then"/,
				);
				const notes = c.board.entries.filter((e) => e.from === "system" && e.text.startsWith(late));
				expect(notes).toMatchObject([{ to: ["worker-1", "verifier"] }]);
				expect(notes[0]!.text).toContain(`#${part.seq}, which @worker-1 asked of @verifier`);
				await until(() => asked.verifier !== "", 20_000, "the verifier told that it can stop");
				for (const told of [asked.worker, asked.verifier]) expect(told).toContain(`#${part.seq}, which @worker-1`);
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);
	});

	it("lets a member refuse its brief, and holds the finish until the coordinator answers", async () => {
		const cwd = repo();
		// The project's instructions are its AGENTS.md, for every agent; a CLAUDE.md is not read by members.
		writeFileSync(join(cwd, "AGENTS.md"), "AGENTS-MARK: run the tests with make test\n");
		execFileSync("git", ["add", "AGENTS.md"], { cwd });
		execFileSync("git", ["commit", "-qm", "AGENTS.md"], { cwd });
		const claude = join(home, ".pi", "agent", "CLAUDE.md");
		writeFileSync(claude, "CLAUDE-MARK: not for swarm members\n");
		const from = stub.requests.length;
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.turn === 0 && r.step === 0)
				return {
					tool: "post_message",
					args: {
						kind: "reject",
						ref: 1,
						// A list written as one text, as models do.
						to: "[@coordinator, @verifier]",
						text: "Build reader.py from what? Say the input format and when it is done.",
					},
				};
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, { userPosts: "via-coordinator" }, mentions);
		const parked = () => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool");
		try {
			await c.start();
			await until(() => c.board.entries.some((e) => e.kind === "reject"), 30_000, "refusal");
			const refusal = c.board.entries.find((e) => e.kind === "reject")!;
			expect(refusal).toMatchObject({ from: "worker-1", ref: 1, to: ["coordinator", "verifier"] });
			await until(() => mentions.some((e) => e.seq === refusal.seq), 20_000, "coordinator woken");
			await until(parked, 20_000, "park");
			// This run takes the user's posts through the coordinator: the user's socket refuses them, and the file says why.
			const user = await Client.dial(`unix!${c.userSocket}`, { uname: "someone" });
			try {
				const why = /permission denied: this run takes your posts through the coordinator\. Set userPosts to direct/;
				await expect(user.writeFile("agents/worker-1/post", "hi\n")).rejects.toThrow(why);
				expect(await user.readText("agents/worker-1/post")).toMatch(new RegExp(`^Refused: ${why.source}`));
				expect(c.board.entries.some((e) => e.from === "user")).toBe(false);
			} finally {
				user.close();
			}
			land(c, cwd);
			const unanswered = `@worker-1 refused #1 in #${refusal.seq}, and @coordinator has not answered it`;
			expect((await c.finishCheck(0)).join("\n")).toContain(unanswered);
			// A post that does not answer it changes nothing.
			c.post({ text: "@verifier how is it going?" });
			await until(parked, 20_000, "park 2");
			expect((await c.finishCheck(0)).join("\n")).toContain(unanswered);
			c.post({
				to: ["worker-1"],
				kind: "brief",
				ref: refusal.seq,
				text: "reader.py reads CSV on stdin and prints each row as a JSON array; done when make test passes.",
			});
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes >= 2, 20_000, "rebriefed");
			await until(parked, 20_000, "park 3");
			expect((await c.finishCheck(0)).join("\n")).not.toContain("refused");
			// The member's prompt: the project's AGENTS.md and no CLAUDE.md, and who adjusts a refused request.
			const system = stub.requests.slice(from).find((r) => r.member === "worker-1")!.system;
			expect(system.match(/AGENTS-MARK/g)).toHaveLength(1);
			expect(system).not.toContain("CLAUDE-MARK");
			expect(system).toContain("@coordinator writes the team's specs");
		} finally {
			hook = undefined;
			rmSync(claude, { force: true });
			await c.stop();
		}
	}, 120_000);

	it("gives each agent its own soul and memory, keeps what it remembers, and keeps others' private", async () => {
		const cwd = repo();
		const agents = join(home, ".pi", "agent", "agents");
		const own = join(agents, "worker-1");
		mkdirSync(own, { recursive: true });
		writeFileSync(join(own, "SOUL.md"), "SOUL-MARK: you write parsers, and you test them first.\n");
		writeFileSync(join(own, "memory.md"), "- 2026-12-01: MEMORY-MARK the tests run with make test\n");
		const theirs = join(agents, "verifier", "memory.md");
		// The folder has a default agent, whose template Pi copied when the user opened it there.
		writeFileSync(join(cwd, "AGENTS.md"), "AGENTS-MARK: run the tests with make test\n");
		copyTemplate(cwd, { HOME: home });
		const itsSoul = join(defaultHome(cwd), "SOUL.md");
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.turn === 0 && r.step === 0)
				return { tool: "remember", args: { note: "REMEMBER-MARK the parser is reader.py" } };
			if (r.turn === 0 && r.step === 1) return { tool: "read", args: { path: theirs } };
			if (r.turn === 0 && r.step === 2) return { tool: "bash", args: { command: `cat ${itsSoul}` } };
			if (r.turn === 0 && r.step === 3)
				return { tool: "write", args: { path: join(cwd, "reader.py"), content: "x = 1\n" } };
			if (r.turn === 0 && r.step === 4) return { tool: "bash", args: { command: "git var GIT_EDITOR" } };
			return r.step === 5 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		// The editor that the user's own git opens is not for members.
		const editor = process.env.GIT_EDITOR;
		process.env.GIT_EDITOR = "vi";
		const c = controller(cwd);
		try {
			await c.start();
			// Starting the plan made a folder for each agent it names, but the monitor.
			for (const id of ["coordinator", "worker-1", "verifier"])
				expect(existsSync(join(agents, id, "memory.md"))).toBe(true);
			// The monitor posts too, so it has a key, and nothing else: no soul, no memory.
			expect(readdirSync(join(agents, "monitor")).sort()).toEqual(["key", "pubkey"]);
			const read = () => mine().find((r) => r.member === "worker-1" && r.turn === 0 && r.step === 5);
			await until(() => read() !== undefined, 30_000, "worker-1 read the others' files");
			await until(() => mine().some((r) => r.member === "verifier"), 30_000, "the verifier's first request");
			// An agent's own soul and memory are in its system prompt, and no other agent's are.
			const worker = mine().find((r) => r.member === "worker-1")!.system;
			expect(worker).toContain(`This is your SOUL.md, at ${join(own, "SOUL.md")}`);
			expect(worker).toContain("SOUL-MARK");
			expect(worker).toContain("MEMORY-MARK");
			const verifier = mine().find((r) => r.member === "verifier")!.system;
			expect(verifier).toContain("This is your role's default SOUL.md");
			expect(verifier).toContain("you never change the program");
			expect(verifier).toContain("No notes yet.");
			expect(verifier).not.toContain("SOUL-MARK");
			expect(verifier).not.toContain("MEMORY-MARK");
			// remember keeps a dated note in the agent's memory.md, which says the project. Another agent's is refused.
			const kept = readFileSync(join(own, "memory.md"), "utf8");
			expect(kept).toMatch(/MEMORY-MARK.*\n- \d{4}-\d\d-\d\d in \S+: REMEMBER-MARK the parser is reader\.py\n$/s);
			expect(kept).toContain(` in ${cwd}: REMEMBER-MARK`);
			expect(JSON.stringify(read()!.messages)).toContain(
				`${theirs} is @verifier's own: only @verifier reads or changes its SOUL.md and memory.md, and only its process uses its key.`,
			);
			// Nor does it read the default agent's, but the folder's AGENTS.md is for all, before any commit too.
			expect(JSON.stringify(read()!.messages)).toContain(`${itsSoul} is a default agent's own`);
			expect(worker).toContain("AGENTS-MARK");
			// It is named as in the member's workspace, and a write to the user's checkout is told where that is.
			expect(worker).toContain('<project_instructions path="AGENTS.md">');
			expect(existsSync(join(cwd, "reader.py"))).toBe(false);
			expect(JSON.stringify(read()!.messages)).toContain(
				`not in yours: use ${join(c.runDir, "worktrees", "worker-1", "reader.py")} instead.`,
			);
			// Without a terminal, git asks no editor: a rebase goes on after a conflict.
			expect(JSON.stringify(read()!.messages.at(-1))).toMatch(/"true(\\n)*"/);
		} finally {
			hook = undefined;
			if (editor === undefined) delete process.env.GIT_EDITOR;
			else process.env.GIT_EDITOR = editor;
			rmSync(own, { recursive: true, force: true });
			await c.stop();
		}
	}, 120_000);

	it("gives a member what waited in its mailbox, once, and keeps its post for an agent that is not up", async () => {
		const cwd = repo();
		const env = { ...process.env, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
		makeHome("helper", env);
		makeHome("worker-1", env);
		// The user wrote to worker-1 while no run was going, and closed Pi.
		const registry = Registry.forAgentDir(env.PI_CODING_AGENT_DIR);
		const text = "@worker-1 MAIL-MARK next time, use only the standard library";
		await sendTyped(text, ["worker-1"], { registry, folder: "/home/me/other project", env });
		expect(waiting("worker-1", env)).toHaveLength(1);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from).filter((r) => r.member === "worker-1");
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			// The stub counts a turn for each user message, and what a mailbox gives comes as one.
			if (r.turn === 1 && r.step === 0)
				return { tool: "post_message", args: { to: ["helper"], text: "The reader is yours to test." } };
			return r.step < 2 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		const c = controller(cwd);
		try {
			await c.start();
			await until(() => mine().length > 1, 30_000, "worker-1's second request");
			// It has the message in its first turn, after its brief, and the file is marked as read.
			const first = mine()[0]!;
			const said = (r: { messages: unknown }) => JSON.stringify(r.messages);
			expect(said(first)).toContain("Build reader.py");
			expect(said(first)).toMatch(
				/From your mailbox: a message written to you while you were in no run\. .*@user \[message\] on \d{4}-\d\d-\d\d at \d\d:\d\d UTC, in \/home\/me\/other project\\n@worker-1 MAIL-MARK next time/,
			);
			expect(waiting("worker-1", env)).toEqual([]);
			expect(readdirSync(join(mailboxOf("worker-1", env), "cur"))).toEqual([expect.stringMatching(/:2,S$/)]);
			// Its post waits in the mailbox of an agent that is not up, and it is told so at once.
			expect(JSON.stringify(mine()[1]!.messages.at(-1))).toMatch(
				/Posted #\d+.*@helper is not up now: #\d+ waits in its mailbox until it next joins a run\./s,
			);
			expect(waiting("helper", env).map((m) => m.message)).toMatchObject([
				{ from: "worker-1", to: ["helper"], text: "The reader is yours to test.", folder: cwd },
			]);
			// A later turn of the same session does not get the message again.
			await until(() => c.snapshot().members[1]!.state === "waiting", 30_000, "worker-1 parked");
			c.post({ text: "@worker-1 how is it going?" });
			await until(() => mine().some((r) => r.turn === 2), 30_000, "worker-1's second turn");
			expect(said(mine().find((r) => r.turn === 2)!).match(/MAIL-MARK/g)).toHaveLength(1);
		} finally {
			hook = undefined;
			await c.stop();
			rmSync(join(env.PI_CODING_AGENT_DIR, "mail"), { recursive: true, force: true });
		}
	}, 120_000);

	it("tells a member and the coordinator who a name is, from the run and each one's own contacts", async () => {
		const cwd = repo();
		const agents = join(home, ".pi", "agent", "agents");
		// Earlier tests ran these agents in this home: start their contact lists afresh.
		for (const id of ["worker-1", "coordinator"]) rmSync(join(agents, id, "contacts"), { force: true });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.turn === 0 && r.step === 0) return { tool: "whois", args: { name: "@verifier" } };
			if (r.turn === 0 && r.step === 1) return { tool: "whois", args: { name: "ghost" } };
			return r.step === 2 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		const c = controller(cwd);
		try {
			await c.start();
			const stepAt = (step: number) => mine().find((r) => r.member === "worker-1" && r.turn === 0 && r.step === step);
			await until(() => stepAt(2) !== undefined, 30_000, "worker-1 asked whois twice");
			const keyOf = (id: string) => readFileSync(join(agents, id, "pubkey"), "utf8").trim();
			expect(stepAt(0)!.tools.map((t) => t.name)).toContain("whois");
			const answer = (step: number) => {
				const last = stepAt(step)!.messages.at(-1)!;
				return typeof last.content === "string" ? last.content : JSON.stringify(last.content);
			};
			// Who @verifier is: in the run, its posts checked against its key, its card, and new to worker-1.
			const verifier = answer(1);
			expect(verifier).toContain(
				`@verifier is in this run. Every post from @verifier on this board was checked against its key before anyone read it, signed with its key ${shortKey(keyOf("verifier"))}.`,
			);
			expect(verifier).toMatch(/agent=verifier name=verifier/);
			expect(verifier).toContain(
				"From your contacts: @verifier is new to you: you have not worked with its key before.",
			);
			expect(answer(2)).toContain("No one is called @ghost in this run.");
			// worker-1's process added the run's other authors to its contacts, by key; its own folder holds them.
			const contacts = loadContacts("worker-1", { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") });
			expect(contacts.map((x) => x.name)).toEqual(expect.arrayContaining(["coordinator", "verifier", "user"]));
			expect(contacts.find((x) => x.name === "verifier")?.pubkey).toBe(keyOf("verifier"));
			expect(contacts.some((x) => x.name === "worker-1")).toBe(false);
			// The coordinator's whois, in this process, from its own contacts.
			expect(c.whois("@worker-1")).toContain("@worker-1 is in this run.");
			expect(c.whois("worker-1")).toContain("@worker-1 is new to you");
			expect(c.whois("ghost")).toBe("No one is called @ghost in this run.\n\nYour contacts have no @ghost either.");
			expect(c.whois("../x")).toContain("No one is called @../x in this run.");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 120_000);

	it("tells a member in which other projects it works, as those change, and how it stands there", async () => {
		const cwd = repo();
		const dir = join(home, ".pi", "agent");
		const env = { ...process.env, PI_CODING_AGENT_DIR: dir };
		const beside = (project: string, goal: string) =>
			startRun({ dir, env, registry: Registry.forAgentDir(dir), remove() {} }, ["worker-1"], { project, goal });
		const docs = await beside("/home/me/docs", "Document the registry");
		let notes: Awaited<ReturnType<typeof beside>> | undefined;
		let later: ReturnType<typeof beside> | undefined;
		const from = stub.requests.length;
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.turn === 3 && (r.step === 0 || r.step === 2)) {
				// A run with it starts while its turn goes on, and ends in the same turn.
				if (r.step === 0) later = beside("/home/me/later", "Sort the rest");
				else void later!.then((run) => run.end());
				const up = `${r.step ? "! " : ""}grep -q /home/me/later ${join(dir, "ndb", "presence")}`;
				return { tool: "bash", args: { command: `for i in $(seq 100); do ${up} && exit; sleep 0.1; done; exit 1` } };
			}
			// What comes before it parks is handed to it in place of that.
			if (r.turn === 3 && r.step === 3) c.post({ to: ["worker-1"], text: "One more thing" });
			if (r.step === 0) return { tool: "whois", args: { name: "@worker-1" } };
			return r.step === 1 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		const c = controller(cwd);
		/** What worker-1 is told in its turn `n`: the other projects at its start, and what its tools answer, in their order. */
		const turn = async (n: number) => {
			const steps = () => stub.requests.slice(from).filter((r) => r.member === "worker-1" && r.turn === n);
			await until(() => steps().length > 2, 30_000, `worker-1's turn ${n}`);
			await until(() => parked(c, "worker-1"), 20_000, "parked");
			const [first, ...more] = steps();
			const answers = more.map((r) => JSON.stringify(r.messages.at(-1)!.content));
			return { told: /<projects>\n(.*?)\n<\/projects>/s.exec(first!.system)?.[1], whois: answers[0]!, answers };
		};
		try {
			await c.start();
			const first = await turn(0);
			expect(first.told).toMatch(
				/^You are at work in another project at the same time as here:\n\n- \/home\/me\/docs: Document the registry\n\nAnother process/,
			);
			expect(first.whois).toContain("@worker-1 is you, in this run.");
			expect(first.whois).toContain(
				"- /home/me/docs: now waiting (parked), with no task open. The goal there: Document the registry",
			);
			notes = await beside("/home/me/notes", "Sort the notes");
			c.post({ to: ["worker-1"], text: "How do you get on?" });
			const second = await turn(1);
			expect(second.told).toContain("- /home/me/docs: Document the registry\n- /home/me/notes: Sort the notes\n");
			expect(second.whois).toContain("- /home/me/notes: now waiting");
			// What it writes here from there comes under a name of its own, which the user can type after an @.
			await docs.member("worker-1").post({ to: ["verifier"], text: "hi" });
			await until(() => c.board.entries.some((e) => e.from === "worker-1-in-docs"), 10_000, "the post");
			expect([...c.secondNames()]).toEqual([["worker-1-in-docs", true]]);
			await docs.end();
			await notes.end();
			c.post({ to: ["worker-1"], text: "And now?" });
			const third = await turn(2);
			expect(third.told).toBeUndefined();
			expect(third.whois).toContain("You are at work in no other project now.");
			// A turn keeps the prompt that it began with. What it reads on the board says what has changed since.
			c.post({ to: ["worker-1"], text: "In which projects do you work now?" });
			const fourth = await turn(3);
			expect(fourth.told).toBeUndefined();
			expect(fourth.answers[1]).toMatch(
				/In which projects do you work now\?.*Your other projects have changed since this turn began\. You are at work in another project .*- \/home\/me\/later: Sort the rest/,
			);
			expect(fourth.answers[3]).toMatch(
				/so you are not parked:.*One more thing.*Your other projects have changed since this turn began\. You are at work in no other project now\./,
			);
			const others = [first, second, third].flatMap((t) => t.answers);
			expect(others.filter((a) => a.includes("Your other projects have changed"))).toEqual([]);
			// Nobody else works elsewhere, and is told nothing of it.
			expect(stub.requests.slice(from).some((r) => r.member !== "worker-1" && r.system.includes("<projects>"))).toBe(
				false,
			);
		} finally {
			hook = undefined;
			await c.stop();
			await docs.end();
			await notes?.end();
			await (await later)?.end();
		}
	}, 120_000);

	it("a mention that races with parking is handed over instead of parked", async () => {
		const cwd = repo();
		const c = controller(cwd);
		let raced = false;
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "read_board" };
			if (r.step === 1) {
				// The coordinator posts after worker-1 read the board, just before it parks. So does the user.
				c.post({ text: "@worker-1 late note: use little-endian" });
				const card = (c as unknown as { signedHere(id: string): string }).signedHere("coordinator");
				c.board.postSync("user", { to: ["worker-1"], text: "it plans the work", introduces: "coordinator", card });
				raced = true;
				return { tool: "post_message", args: { text: "@coordinator which byte order?" } };
			}
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => raced, 30_000, "race");
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === 3), 20_000, "second park");
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 20_000, "park");
			await sleep(500);
			// The answer to its own post, made before it read them, names them.
			const posted = mine().find((r) => r.member === "worker-1" && r.step === 2)!;
			expect(JSON.stringify(posted.messages.at(-1))).toMatch(
				/Posted #\d+ to @coordinator\.\\n\\nFor you, and not read yet: #\d+ from @coordinator, #\d+ from @user\. Call read_board now/,
			);
			const handed = mine().find((r) => r.member === "worker-1" && r.step === 3)!;
			const toolText = JSON.stringify(handed.messages.at(-1));
			expect(toolText).toContain("not parked");
			expect(toolText).toContain("late note");
			// Whom a post introduces is learned here as in read_board.
			const contacts = loadContacts("worker-1", { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") });
			expect(contacts.find((x) => x.name === "coordinator")?.introduced).toMatchObject({ by: "user" });
			// Handled inside the same turn: no second wake, nothing left unread.
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(1);
			expect(c.board.unreadFor("worker-1")).toEqual([]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a mention between read_board and post_message is not lost when the member parks", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "read_board" };
			if (r.step === 1) {
				// The verifier mentions worker-1 after its read; worker-1 posts its result without reading.
				memberPost(c, "verifier", { text: "@worker-1 also handle u64" });
				return { tool: "post_message", args: { text: "Reader done, @verifier" } };
			}
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === 3), 30_000, "second park");
			const handed = mine().find((r) => r.member === "worker-1" && r.step === 3)!;
			expect(JSON.stringify(handed.messages.at(-1))).toContain("also handle u64");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a read-only verifier cannot write files or change the user's checkout", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		let results: Awaited<ReturnType<typeof c.stop>> | undefined;
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.step === 0) return { tool: "write", args: { path: join(cwd, "hacked.txt"), content: "x" } };
			if (r.step === 1) return { tool: "bash", args: { command: "echo x > scratch.txt" } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 2), 30_000, "verifier done");
			const after = mine().find((r) => r.member === "verifier" && r.step === 1)!;
			const writeResult = JSON.stringify(after.messages.at(-1));
			expect(writeResult).toMatch(/write/i);
			expect(writeResult).not.toMatch(/Successfully/);
			expect(existsSync(join(cwd, "hacked.txt"))).toBe(false);
			// bash runs in the scratch checkout, not the user's.
			expect(existsSync(join(cwd, "scratch.txt"))).toBe(false);
			expect(existsSync(join(c.runDir, "worktrees", "verifier", "scratch.txt"))).toBe(true);
			expect(execFileSync("git", ["status", "--porcelain"], { cwd }).toString()).toBe("");
		} finally {
			hook = undefined;
			// Shut down even when an assertion above fails, so no Pi child or socket outlives the test.
			results = await c.stop();
		}
		// The verifier's untracked file makes its scratch checkout dirty: teardown keeps it.
		expect(results?.worktrees.kept.map((k) => k.path)).toContain(join(c.runDir, "worktrees", "verifier"));
		expect(readFileSync(join(c.runDir, "worktrees", "verifier", "scratch.txt"), "utf8")).toBe("x\n");
	}, 90_000);

	// What Qwen3.5-9B members did in two recorded runs of the README example: a worker cd'd into
	// the user's checkout and switched it to a branch of its own, wrote temporary files in /tmp, and
	// the verifier checked out the team branch, which then refused the workers' pushes.
	it("members cannot move the user's checkout, write outside their folders or check out the team branch", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const outside = join(tmpdir(), `swarm-escape-${process.pid}-${Date.now()}.txt`);
		// A git command the guardrail cannot see (run by another program) still acts on the worker's own checkout.
		const hidden = `'${process.execPath}' -e 'process.chdir(process.argv[1]); require("child_process").execFileSync("git", ["checkout", "-q", "-b", "hidden-branch"])' '${cwd}'`;
		const worker = [
			`cd ${cwd} && git checkout -q -b temp-main`,
			`echo x > ${outside}`,
			hidden,
			`printf 'x = 1\\n' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${c.branch}`,
		];
		hook = (r) => {
			if (r.member === "verifier")
				return r.turn === 0 && r.step === 0
					? { tool: "bash", args: { command: `git checkout ${c.branch}` } }
					: { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			const cmd = r.turn === 0 ? worker[r.step] : undefined;
			return cmd ? { tool: "bash", args: { command: cmd } } : { tool: "swarm_wait" };
		};
		const resultOf = (member: string, step: number) =>
			JSON.stringify(
				mine()
					.find((r) => r.member === member && r.turn === 0 && r.step === step + 1)
					?.messages.at(-1),
			);
		let results: RunResults | undefined;
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === worker.length), 60_000, "worker done");
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 1), 30_000, "verifier done");
			expect(resultOf("worker-1", 0)).toMatch(/Refused: cd .* leaves your workspace/);
			expect(resultOf("worker-1", 1)).toMatch(/Refused: writing to .* is outside/);
			expect(existsSync(outside)).toBe(false);
			expect(resultOf("verifier", 0)).toMatch(/Refused: git checkout .*Never check out/);
			// The worker's landing push went through: no checkout holds the team branch.
			expect(resultOf("worker-1", 3)).not.toMatch(/error|refused/i);
			const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
			expect(g(cwd, "show", `${c.branch}:reader.py`)).toBe("x = 1");
			// The hidden git command switched the worker's own checkout, not the user's.
			expect(g(join(c.runDir, "worktrees", "worker-1"), "symbolic-ref", "--short", "HEAD")).toBe("hidden-branch");
			expect(() => g(join(c.runDir, "worktrees", "verifier"), "symbolic-ref", "-q", "HEAD")).toThrow();
			expect(g(cwd, "symbolic-ref", "--short", "HEAD")).toBe("main");
			expect(g(cwd, "status", "--porcelain")).toBe("");
		} finally {
			hook = undefined;
			results = await c.stop();
		}
		// The user's checkout did not move. The hidden command's branch is in the repository the
		// worktrees share, outside the run's namespace, so the end-of-run check names it.
		expect(results?.checkout?.changes).toEqual(["branches, tags or the stash changed: hidden-branch (new)"]);
	}, 120_000);

	// A real Qwen3.5-9B run: the verifier tried the team branch as a folder, new branches and a
	// remote to reach the landed work, never signed off on it, and swarm_finish was refused.
	it("moves the verifier's detached checkout to the team branch's latest commit each time it is woken", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const wakeOf = (turn: number) =>
			JSON.stringify(mine().find((r) => r.member === "verifier" && r.turn === turn && r.step === 0)?.messages);
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			// Before anyone has landed a thing, it checks an empty project and signs off on it.
			if (r.turn === 0 && r.step === 0)
				return { tool: "post_message", args: { text: "Checked. @coordinator signed off.", kind: "result" } };
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			const base = g(cwd, "rev-parse", c.branch);
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 1), 30_000, "verifier's first post");
			expect(wakeOf(0)).toContain(
				`Your checkout is at ${base.slice(0, 7)}, where this run started: no one has landed a commit on \`${c.branch}\` yet, so there is nothing to check or to sign off.`,
			);
			expect(wakeOf(0)).not.toContain("a sign-off must name");
			const first = mine()
				.find((r) => r.member === "verifier" && r.turn === 0 && r.step === 1)
				?.messages.at(-1);
			expect(JSON.stringify(first)).toContain(
				`No one has landed a commit on \`${c.branch}\` yet, so there is nothing to sign off, and this does not count.`,
			);
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			// A worker lands test_case.py; the verifier changed a tracked file and left files of its own,
			// one of them at the path the landed commit now tracks.
			const landed = landFile(cwd, c.branch, "test_case.py", "landed test\n");
			writeFileSync(join(vwt, "README.md"), "verifier's edit\n");
			writeFileSync(join(vwt, "my_case.py"), "x\n");
			writeFileSync(join(vwt, "test_case.py"), "verifier's case\n");
			memberPost(c, "worker-1", { text: `Landed ${landed.slice(0, 7)}, @verifier please check` });
			await until(() => mine().some((r) => r.member === "verifier" && r.turn === 1), 30_000, "verifier woken");
			expect(wakeOf(1)).toContain(
				`Your checkout is now at ${landed.slice(0, 7)}, the latest commit of \`${c.branch}\`. Run the committed tests there as they are, and the program on a real input; a sign-off must name ${landed.slice(0, 7)}.`,
			);
			expect(g(vwt, "rev-parse", "HEAD")).toBe(landed);
			expect(() => g(vwt, "symbolic-ref", "-q", "HEAD")).toThrow();
			expect(readFileSync(join(vwt, "README.md"), "utf8")).toBe("hi\n");
			expect(readFileSync(join(vwt, "my_case.py"), "utf8")).toBe("x\n");
			expect(readFileSync(join(vwt, "test_case.py"), "utf8")).toBe("landed test\n");
			// What the forced checkout would have destroyed is in the verifier's scratch folder, and the
			// wake message says where.
			// In a fresh folder of the controller's, under the run's kept/, not in the verifier's scratch.
			const [name, ...more] = readdirSync(join(c.runDir, "kept", "verifier"));
			expect(more).toEqual([]);
			expect(name).toMatch(/^wake-2-/);
			const kept = join(c.runDir, "kept", "verifier", name!);
			expect(readFileSync(join(kept, "README.md"), "utf8")).toBe("verifier's edit\n");
			expect(readFileSync(join(kept, "test_case.py"), "utf8")).toBe("verifier's case\n");
			expect(existsSync(join(kept, "my_case.py"))).toBe(false);
			expect(wakeOf(1)).toContain(`were put in ${kept}: test_case.py, README.md.`);
			// Workers' wakes say nothing of it.
			expect(
				JSON.stringify(
					mine()
						.filter((r) => r.member === "worker-1" && r.step === 0)
						.map((r) => r.messages),
				),
			).not.toContain("Your checkout is now at");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	// A real model's plan had the workers share the user's checkout, and the verifier was sent to check and
	// sign off the commit that the run started from. They land commits on the team branch all the same.
	it("tells a verifier that no one has landed a thing, also when the workers share the user's checkout", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { plan: toggleWorkspaces(plan()) });
		const from = stub.requests.length;
		const wake = () => stub.requests.slice(from).find((r) => r.member === "verifier" && r.step === 0)?.messages;
		hook = (r) => (r.member === "monitor" ? undefined : { tool: "swarm_wait" });
		try {
			await c.start();
			await until(() => wake() !== undefined, 30_000, "verifier woken");
			expect(JSON.stringify(wake())).toContain(
				`where this run started: no one has landed a commit on \`${c.branch}\` yet, so there is nothing to check or to sign off.`,
			);
			expect(JSON.stringify(wake())).not.toContain("a sign-off must name");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 60_000);

	it("tells the verifier and the board when its checkout could not follow the team branch", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const wakeOf = (turn: number) =>
			JSON.stringify(mine().find((r) => r.member === "verifier" && r.turn === turn && r.step === 0)?.messages);
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			const base = g(vwt, "rev-parse", "HEAD");
			const landed = landFile(cwd, c.branch, "test_case.py", "landed test\n");
			// Something holds the verifier's index: git cannot check out there.
			writeFileSync(join(g(vwt, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
			memberPost(c, "worker-1", { text: `Landed ${landed.slice(0, 7)}, @verifier please check` });
			await until(() => mine().some((r) => r.member === "verifier" && r.turn === 1), 30_000, "verifier woken");
			expect(g(vwt, "rev-parse", "HEAD")).toBe(base);
			expect(wakeOf(1)).toContain(
				`Your checkout could not be moved to ${landed.slice(0, 7)}, the latest commit of \`${c.branch}\``,
			);
			expect(wakeOf(1)).toContain(`it is still at ${base.slice(0, 7)}. Run git checkout --detach ${c.branch} there`);
			const last = mine()
				.find((r) => r.member === "verifier" && r.turn === 1 && r.step === 0)!
				.messages.at(-1);
			expect(JSON.stringify(last)).not.toContain("Your checkout is now at");
			expect(
				c.board.entries.some(
					(e) =>
						e.kind === "system" &&
						e.text.startsWith(`@verifier's checkout could not follow \`${c.branch}\` to ${landed.slice(0, 7)}: `),
				),
			).toBe(true);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a handoff the verifier gets through swarm_wait mid-turn moves its checkout; a sign-off counts for the commit it was made at", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const resultAt = (step: number) =>
			JSON.stringify(
				mine()
					.find((r) => r.member === "verifier" && r.turn === 0 && r.step === step)
					?.messages.at(-1),
			);
		let b = "";
		let d = "";
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier" || r.turn !== 0) return undefined;
			switch (r.step) {
				case 0:
					return { tool: "read_board" };
				case 1:
					// worker-1 lands B and hands it off while the verifier is still in its first turn.
					b = landFile(cwd, c.branch, "b.py", "b\n");
					memberPost(c, "worker-1", { text: `Landed ${b.slice(0, 7)}, @verifier please check` });
					return { tool: "swarm_wait" };
				case 2:
					// It runs something at B, which leaves a cache and a file that nobody commits, then signs off on B.
					return {
						tool: "bash",
						args: { command: "cat b.py; mkdir __pycache__; echo x > __pycache__/b.pyc; echo 5 > answer.txt" },
					};
				case 3:
					return {
						tool: "post_message",
						args: { text: `Checked ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				case 4:
					// D lands; the verifier reads about it but its checkout stays at B.
					d = landFile(cwd, c.branch, "d.py", "d\n");
					memberPost(c, "worker-1", { text: `@coordinator landed ${d.slice(0, 7)} too` });
					return { tool: "read_board" };
				case 5:
					return {
						tool: "post_message",
						args: { text: `Checked ${d.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				default:
					return { tool: "swarm_wait" };
			}
		};
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 6), 30_000, "verifier's last step");
			// The same-turn handoff moved the checkout to B and said so.
			expect(resultAt(2)).toContain("not parked");
			expect(resultAt(2)).toContain(`Your checkout is now at ${b.slice(0, 7)}, the latest commit of`);
			expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(1);
			// Its sign-off was made at the team head, after a command ran there: it counts. But the user
			// would not get the file that only the verifier's checkout has.
			expect(resultAt(4)).not.toContain("does not count");
			expect(resultAt(4)).toContain(
				`Your checkout also has changes that are not in ${b.slice(0, 7)}: answer.txt. The user`,
			);
			expect(resultAt(4)).toContain("do not commit it yourself, but @mention the member who owns it.");
			// Reading about D mid-turn says the checkout is behind; a sign-off naming D from B does not count.
			expect(resultAt(5)).toContain(`Your checkout is at ${b.slice(0, 7)}, not at ${d.slice(0, 7)}`);
			expect(resultAt(6)).toContain(`so this sign-off does not count for ${d.slice(0, 7)}`);
			expect(g(vwt, "rev-parse", "HEAD")).toBe(b);
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			const r = (await c.finish("Verified")) as FinishRefusal;
			expect(r.refused).toContain(
				`was posted with its checkout at ${b.slice(0, 7)}, so it covers that commit, not ${d.slice(0, 7)}`,
			);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a refresh never runs during the verifier's other calls, and a sign-off is credited only to a commit it tested", async () => {
		// From review: with Pi running a batch's calls together, swarm_wait moved the checkout to B
		// while a bash in the same batch was testing A, the bash then read B's HEAD, and a sign-off on B
		// passed although B's test fails.
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const test = "sh test.sh && echo TEST-PASSED || echo TEST-FAILED; sleep 1; echo HEAD=$(git rev-parse HEAD)";
		let a = "";
		let b = "";
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.turn === 0) return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.turn !== 1) return { tool: "swarm_wait" };
			switch (r.round) {
				case 0:
					return { tool: "read_board" };
				case 1:
					// B, whose test fails, lands and is handed off; in one batch the verifier tests A and waits.
					b = landFile(cwd, c.branch, "test.sh", "exit 1\n");
					memberPost(c, "worker-1", { text: `Landed ${b.slice(0, 7)}, @verifier please check` });
					return { batch: [{ tool: "bash", args: { command: test } }, { tool: "swarm_wait" }] };
				case 2:
					return {
						tool: "post_message",
						args: { text: `Tests pass on ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				default:
					return { tool: "swarm_wait" };
			}
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			// A, whose test passes, lands; the verifier is woken at A.
			a = landFile(cwd, c.branch, "test.sh", "exit 0\n");
			memberPost(c, "worker-1", { text: `Landed ${a.slice(0, 7)}, @verifier please check` });
			const verifier = (round: number) =>
				mine().find((r) => r.member === "verifier" && r.turn === 1 && r.round === round);
			await until(() => verifier(3) !== undefined, 30_000, "the verifier's sign-off");
			const batch = JSON.stringify(verifier(2)?.messages.slice(-2));
			// The bash ran to its end at A: its test passed there and it read A's HEAD, not B's.
			expect(batch).toContain("TEST-PASSED");
			expect(batch).toContain(`HEAD=${a}`);
			expect(batch).not.toContain(`HEAD=${b}`);
			// Then swarm_wait moved the checkout to B, and said so.
			expect(batch).toContain(`Your checkout is now at ${b.slice(0, 7)}`);
			expect(g(vwt, "rev-parse", "HEAD")).toBe(b);
			// Signing off on B without running anything there is not credited, and the verifier is told.
			expect(JSON.stringify(verifier(3)?.messages.at(-1))).toContain(
				`Your checkout moved to ${b.slice(0, 7)} after your last command ran`,
			);
			await until(() => parked(c, "verifier"), 30_000, "verifier parked again");
			const r = (await c.finish("Verified")) as FinishRefusal;
			expect(r.refused).toContain(
				`none of its commands ran on the files of that commit after its checkout moved to it, so ${b.slice(0, 7)} was not tested`,
			);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a verifier that mended the program in its own checkout has to test the team's before it signs off", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: plan() });
		const from = stub.requests.length;
		const said = () => stub.requests.slice(from).filter((r) => r.member === "verifier" && r.turn === 1);
		let made = "";
		const bash = (command: string) => ({ tool: "bash", args: { command } });
		const signs = () => ({
			tool: "post_message",
			args: { text: `@coordinator all good at ${made.slice(0, 7)}`, kind: "result", review: "good" },
		});
		hook = (r) => {
			if (r.member === "coordinator") return undefined;
			if (r.member !== "verifier" || r.turn !== 1) return { tool: r.step === 0 ? "read_board" : "swarm_wait" };
			return (
				[
					bash("echo 'echo hello' > hello.sh"),
					bash("sh hello.sh"),
					signs(),
					bash(`git checkout --force --detach ${c.branch} && sh hello.sh`),
					signs(),
				][r.round] ?? { tool: "swarm_wait" }
			);
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			made = landFile(cwd, c.branch, "hello.sh", "echo hi\n");
			memberPost(c, "worker-1", { text: `Landed ${made.slice(0, 7)}, @verifier please check` });
			await until(() => said().length > 5, 30_000, "the verifier's sign-off");
			const told = (round: number) => JSON.stringify(said()[round]?.messages.at(-1));
			expect(told(2)).toContain("hello");
			expect(told(3)).toContain(
				`Post not sent: your checkout has its own version of hello.sh, so what you ran is not what the user gets`,
			);
			expect(told(4)).toContain("hi");
			expect(told(5)).toContain("Posted #");
			expect(told(5)).not.toContain("does not count");
			await until(() => parked(c, "verifier"), 30_000, "verifier parked again");
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a verifier with a worktree of its own signs off on the head it tested there, and the run finishes", async () => {
		const cwd = repo();
		const p = plan();
		p.members = p.members.map((m) =>
			m.id === "verifier" ? { ...m, workspace: { kind: "worktree", branch: "swarm/verifier" } } : m,
		);
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: p });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		let b = "";
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.turn !== 1) return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			switch (r.round) {
				case 0:
					return { tool: "read_board" };
				case 1:
					// Bring its own branch up to the team head, and run the test there.
					return {
						tool: "bash",
						args: {
							command:
								'git merge -q --ff-only "$SWARMFS_TEAM_BRANCH" && sh test.sh && echo B_TEST_PASS; echo HEAD=$(git rev-parse HEAD)',
						},
					};
				// A real model said it in a message first, and waited for the run to end.
				case 2:
				case 3:
					return {
						tool: "post_message",
						args: {
							text: `Tests pass on ${b.slice(0, 7)}. @coordinator signed off.`,
							...(r.round === 3 ? { kind: "result" } : {}),
						},
					};
				default:
					return { tool: "swarm_wait" };
			}
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			b = landFile(cwd, c.branch, "test.sh", "exit 0\n");
			memberPost(c, "worker-1", { text: `Landed ${b.slice(0, 7)}, @verifier please check` });
			const verifier = (round: number) =>
				mine().find((r) => r.member === "verifier" && r.turn === 1 && r.round === round);
			await until(() => verifier(4) !== undefined, 30_000, "the verifier's sign-off");
			const ran = JSON.stringify(verifier(2)?.messages.at(-1));
			expect(ran).toContain("B_TEST_PASS");
			expect(ran).toContain(`HEAD=${b}`);
			expect(JSON.stringify(verifier(3)?.messages.at(-1))).toContain(
				"This is a message, so it does not count as a sign-off.",
			);
			expect(JSON.stringify(verifier(4)?.messages.at(-1))).not.toContain("does not count");
			await until(() => parked(c, "verifier"), 30_000, "verifier parked again");
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("warns at the end of a run when the user's checkout changed", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
		const head = g("rev-parse", "HEAD");
		await c.start();
		// Whatever moved it (a command the guardrail could not see, the coordinator or the user), it is reported.
		g("checkout", "-q", "-b", "temp-main");
		writeFileSync(join(cwd, "test_wordcount.py"), "x\n");
		const results = await c.stop();
		expect(results.checkout?.changes).toEqual([
			"HEAD moved from branch main to branch temp-main",
			"new or changed: test_wordcount.py",
		]);
		expect(results.checkout?.before).toMatchObject({ branch: "main", head, status: "", files: {} });
		const warning = c.board.entries.at(-1)!;
		expect(warning.kind).toBe("system");
		expect(warning.text).toMatch(
			/^⚠ Your checkout at .* changed during the run: HEAD moved from branch main to branch temp-main; new or changed: test_wordcount.py\. .*git switch main/,
		);
	}, 90_000);

	it("sees further edits to files that were already uncommitted, staging, and config and branch changes", async () => {
		const cwd = repo();
		const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
		// The user starts the run with work in progress: an edited file, a staged one and an untracked one.
		const tracked = g("ls-files").split("\n")[0]!;
		writeFileSync(join(cwd, tracked), "user's edit\n");
		writeFileSync(join(cwd, "notes.txt"), "user's notes\n");
		writeFileSync(join(cwd, "staged.txt"), "one\n");
		g("add", "staged.txt");
		g("branch", "side");
		const c = controller(cwd);
		await c.start();
		writeFileSync(join(cwd, tracked), "overwritten\n");
		writeFileSync(join(cwd, "notes.txt"), "overwritten\n");
		g("remote", "add", "main", "../elsewhere.git");
		g("update-ref", "refs/heads/side", g("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "on side"));
		const results = await c.stop();
		expect(results.checkout?.changes).toEqual([
			`changed again (it was already uncommitted): ${[tracked, "notes.txt"].sort().join(", ")}`,
			"the repository's config (.git/config) changed: check it with git config --list --local",
			expect.stringMatching(/^branches, tags or the stash changed: side \(\w{7} to \w{7}\)$/),
		]);
		// The run's own branches are not the user's: they are not reported.
		expect(results.checkout?.changes.join(" ")).not.toContain("swarm/");
	}, 90_000);

	it("sees a staged file staged again with new contents", async () => {
		const cwd = repo();
		const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
		writeFileSync(join(cwd, "staged.txt"), "one\n");
		g("add", "staged.txt");
		const c = controller(cwd);
		await c.start();
		writeFileSync(join(cwd, "staged.txt"), "two\n");
		g("add", "staged.txt");
		const results = await c.stop();
		expect(results.checkout?.changes).toEqual(["changed again (it was already uncommitted): staged.txt"]);
	}, 90_000);

	it("a coordinator already mid-turn holds its slot before members start", async () => {
		const cwd = repo();
		const c = controller(cwd, { maxActiveTurns: 1 });
		const from = stub.requests.length;
		c.setSessionBusy(true);
		try {
			await c.start();
			await sleep(1500);
			expect(stub.requests.length).toBe(from);
			expect(c.snapshot().members.every((m) => m.wakes === 0)).toBe(true);
			c.setSessionBusy(false);
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes === 1, 20_000, "wake");
		} finally {
			await c.stop();
		}
	}, 60_000);

	it("a brief that the coordinator sends again as the run starts is a message, and members read the user's own words", async () => {
		// Nobody else takes a turn while the coordinator is in its own.
		const c = controller(repo(), { maxActiveTurns: 1 }, [], undefined, undefined, {
			plan: { ...withWorker2(), request: "Print each row as `name = value`." },
		});
		const from = stub.requests.length;
		const again = (...to: string[]) => ({ to, kind: "brief" as const, text: "Build reader.py" });
		c.setSessionBusy(true);
		try {
			await c.start();
			expect(c.post(again("worker-1"))).toMatchObject({ kind: "message", to: ["worker-1"] });
			expect(c.post(again("worker-1", "worker-2", "verifier")).kind).toBe("message");
			expect(c.board.entries.filter((e) => e.kind === "brief" && e.to.includes("worker-1"))).toHaveLength(1);
			// What only a task can have is no repetition, and nor is a new brief for a member that has answered.
			expect(c.post({ ...again("worker-1"), due: Date.now() + 600_000 }).kind).toBe("brief");
			memberPost(c, "worker-2", { kind: "result", text: "@coordinator done" });
			expect(c.post(again("worker-2")).kind).toBe("brief");
			expect(c.post(again("worker-1", "worker-2")).kind).toBe("brief");
			// Later, a brief is for more work.
			c.setSessionBusy(false);
			c.setSessionBusy(true);
			expect(c.post(again("verifier")).kind).toBe("brief");
			c.setSessionBusy(false);
			const first = () => stub.requests.slice(from).find((r) => r.member === "worker-1");
			await until(() => first() !== undefined, 30_000, "worker-1's first turn");
			expect(first()!.system).toContain("<user_request>\nPrint each row as `name = value`.\n</user_request>");
		} finally {
			await c.stop();
		}
		expect(JSON.parse(readFileSync(join(c.runDir, "plan.json"), "utf8")).request).toBe(
			"Print each row as `name = value`.",
		);
		// Without a coordinator, what this session asks of a member is what its user wants of it now.
		const alone = controller(repo(), { coordinator: false }, [], undefined, undefined, {
			plan: withoutCoordinator(plan()),
		});
		alone.setSessionBusy(true);
		try {
			await alone.start();
			expect(alone.post(again("worker-1")).kind).toBe("brief");
		} finally {
			await alone.stop();
		}
	}, 90_000);

	it("coordinator wakes wait for a free turn and respect the budget", async () => {
		// Budget: a mention of the coordinator is held like any other wake.
		const held: BoardEntry[] = [];
		const b = controller(repo(), { budgetUsd: 0.000001 }, held);
		await b.start();
		memberPost(b, "worker-1", { text: "@coordinator a question" });
		await sleep(300);
		expect(held).toEqual([]);
		expect(b.board.entries.some((e) => e.text.startsWith("budget:"))).toBe(true);
		// Nor do posts that arrive while the coordinator is mid-turn, once that turn ends.
		b.setSessionBusy(true);
		memberPost(b, "verifier", { text: "@coordinator another" });
		b.setSessionBusy(false);
		await sleep(300);
		expect(held).toEqual([]);
		await b.stop();

		// Turn limit: with one turn allowed, the coordinator is woken only when no member runs,
		// and its reserved slot holds member wakes until its turn settles.
		const seen: { trigger: boolean; busyChildren: number }[] = [];
		let c: SwarmController | undefined;
		c = controller(repo(), { maxActiveTurns: 1 }, [], (_e, o) => {
			const busy = c!
				.snapshot()
				.members.filter((m) => m.role !== "coordinator" && (m.state === "working" || m.state === "tool"));
			seen.push({ trigger: o.triggerTurn, busyChildren: busy.length });
		});
		hook = (r) => {
			if (r.member === "worker-1" && r.step === 0 && r.turn === 0) return { tool: "read_board", delayMs: 1500 };
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(
				() => c!.snapshot().members.find((m) => m.id === "worker-1")!.state === "working",
				20_000,
				"w1 working",
			);
			memberPost(c, "worker-1", { text: "@coordinator quick question" });
			await sleep(300);
			expect(seen).toEqual([]);
			await until(() => seen.length > 0, 30_000, "coordinator wake");
			expect(seen[0]).toEqual({ trigger: true, busyChildren: 0 });
			const wakes = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			memberPost(c, "verifier", { text: "@worker-1 one more" });
			await sleep(1000);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(wakes);
			c.setSessionBusy(false);
			await until(() => c!.snapshot().members.find((m) => m.id === "worker-1")!.wakes === wakes + 1, 20_000, "rewake");
			// Posts that arrive while the coordinator is mid-turn wait for the turn to end, then are
			// admitted like any wake: with one slot, a member queued behind them waits too.
			await until(
				() => c!.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"),
				20_000,
				"idle",
			);
			const n = seen.length;
			c.setSessionBusy(true);
			memberPost(c, "verifier", { text: "@coordinator fyi" });
			memberPost(c, "verifier", { text: "@worker-1 and another" });
			await sleep(1000);
			expect(seen.length).toBe(n);
			const before = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			c.setSessionBusy(false);
			expect(seen.slice(n)).toEqual([{ trigger: true, busyChildren: 0 }]);
			await sleep(1000);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(before);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 120_000);

	describe("the coordinator's usage after the run ends", () => {
		const session = { costUsd: 0 };
		const usage = (): Usage => ({ ...ZERO_USAGE, costUsd: session.costUsd });
		const recorded = (c: SwarmController) =>
			JSON.parse(readFileSync(join(c.board.dir, "results.json"), "utf8")).members.coordinator.costUsd;

		it("ended with the coordinator idle: later chat changes nothing", async () => {
			session.costUsd = 0.25;
			const c = controller(repo(), { budgetUsd: 0.000001 }, [], undefined, usage);
			await c.start();
			await c.stop("Time limit reached");
			expect(recorded(c)).toBe(0.25);
			// An unrelated turn afterwards grows the session and reports its responses.
			c.setSessionBusy(true);
			session.costUsd = 1.15;
			c.recordSessionUsage({ ...ZERO_USAGE, input: 900, costUsd: 0.9 });
			c.setSessionBusy(false);
			expect(recorded(c)).toBe(0.25);
			expect(c.results!.members.coordinator!.costUsd).toBe(0.25);
			expect(c.spent()).toBe(0.25);
		}, 60_000);

		it("ended mid-turn: that turn counts until it settles, nothing after", async () => {
			session.costUsd = 0.25;
			const c = controller(repo(), { budgetUsd: 0.000001 }, [], undefined, usage);
			await c.start();
			c.setSessionBusy(true);
			await c.stop("Time limit reached");
			session.costUsd = 0.5;
			c.recordSessionUsage({ ...ZERO_USAGE, costUsd: 0.25 });
			expect(recorded(c)).toBe(0.5);
			c.setSessionBusy(false);
			session.costUsd = 1.4;
			c.setSessionBusy(true);
			c.recordSessionUsage({ ...ZERO_USAGE, costUsd: 0.9 });
			expect(recorded(c)).toBe(0.5);
		}, 60_000);
	});

	it("removes clean worktrees on stop and keeps the branch", async () => {
		const cwd = repo();
		const c = controller(cwd, { budgetUsd: 0.000001 });
		await c.start();
		// The budget is too small for any turn: wakes are held and a notice is posted.
		await until(() => c.board.entries.some((e) => e.text.startsWith("budget:")), 10_000, "budget notice");
		expect(c.snapshot().members.every((m) => m.wakes === 0)).toBe(true);
		const results = await c.stop();
		expect(results.outcome).toBe("stopped");
		// worker-1's clean worktree and the verifier's scratch checkout.
		expect(results.worktrees.removed).toHaveLength(2);
		const branch = c.plan.members.find((m) => m.id === "worker-1")!.workspace.branch!;
		expect(branch).toBe(`swarm/${c.runId}/worker-1`);
		expect(execFileSync("git", ["branch", "--list", branch], { cwd }).toString()).toContain(branch);
	}, 60_000);

	it("a second run branches from the current main, even after a dirty teardown", async () => {
		const cwd = repo();
		const a = controller(cwd, { budgetUsd: 0.000001 });
		await a.start();
		writeFileSync(join(a.runDir, "worktrees", "worker-1", "draft.py"), "x = 1\n");
		expect((await a.stop()).worktrees.kept).toHaveLength(1);
		// main moves on after run A.
		writeFileSync(join(cwd, "later.txt"), "later\n");
		execFileSync("git", ["add", "."], { cwd });
		execFileSync("git", ["commit", "-qm", "later"], { cwd });
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd }).toString().trim();
		const b = controller(cwd, { budgetUsd: 0.000001 });
		await b.start();
		try {
			expect(b.runId).not.toBe(a.runId);
			const wt = join(b.runDir, "worktrees", "worker-1");
			expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt }).toString().trim()).toBe(head);
			// Run A's dirty edit is untouched.
			expect(readFileSync(join(a.runDir, "worktrees", "worker-1", "draft.py"), "utf8")).toBe("x = 1\n");
		} finally {
			await b.stop();
		}
	}, 60_000);

	it("an invalid executable fails start promptly instead of hanging", async () => {
		const cwd = repo();
		const c = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: { command: join(cwd, "no-such-pi"), args: [] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
			}),
		);
		const t0 = Date.now();
		await expect(c.start()).rejects.toThrow(/Could not start/);
		expect(Date.now() - t0).toBeLessThan(10_000);
		expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(false);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).outcome).toBe("failed");
	}, 30_000);

	it("a member that cannot read what the run tells it does not start, and says why", () => {
		const own = { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
		makeHome("worker-1", own);
		makeKey("worker-1", own);
		const facts = join(home, "no-such-facts");
		const { status, stderr } = spawnSync(
			process.execPath,
			[CLI, "--mode", "rpc", "--no-extensions", "-e", MEMBER_EXT],
			{
				env: {
					...own,
					PI_OFFLINE: "1",
					SWARMFS_ADDR: `unix!${join(home, "no-run")}`,
					SWARMFS_MEMBER: "worker-1",
					SWARMFS_FACTS: facts,
				},
				input: "",
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		expect(status).toBe(1);
		expect(stderr).toMatch(/^Error: Failed to load extension/);
		expect(stderr).toContain(facts);
	}, 40_000);

	it("a partial start failure stops the healthy sibling and cleans up", async () => {
		const cwd = repo();
		const c = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: (m) =>
					m.id === "verifier"
						? { command: join(cwd, "no-such-pi"), args: [] }
						: { command: process.execPath, args: [CLI] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
			}),
		);
		await expect(c.start()).rejects.toThrow(/@verifier/);
		const w1 = c.snapshot().members.find((m) => m.id === "worker-1")!;
		expect(["stopped", "killed"]).toContain(w1.state);
		expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(false);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).outcome).toBe("failed");
	}, 60_000);

	it("tears down on a failed spawn and records the failure", async () => {
		const cwd = repo();
		const c = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: { command: process.execPath, args: [join(cwd, "missing-cli.js")] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
			}),
		);
		await expect(c.start()).rejects.toThrow(/Could not start/);
		expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(false);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).outcome).toBe("failed");
	}, 30_000);

	it("a member that posts the same thing on and on is refused, until it does something else", async () => {
		// A small model did, 45 times in a row, and everyone else had each of them to read.
		const c = controller(repo());
		const from = stub.requests.length;
		const says = (text: string) => ({ tool: "post_message", args: { text } });
		const steps: Call[] = [
			...["PLACEHOLDER", "PLACEHOLDER2", "PLACEHOLDER3", "PLACEHOLDER4"].map(says),
			{ tool: "bash", args: { command: "true" } },
			...["PLACEHOLDER5", "PLACEHOLDER6"].map(says),
		];
		hook = (r) => {
			if (r.member !== "worker-1") return { tool: "swarm_wait" };
			// The same again answers whoever wakes it later.
			if (r.turn === 0) return steps[r.step] ?? { text: "Done" };
			return r.step === 0 ? says("PLACEHOLDER7") : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			const told = (step: number) =>
				stub.requests.slice(from).find((r) => r.member === "worker-1" && r.turn === 0 && r.step === step);
			await until(() => told(steps.length) !== undefined && parked(c, "worker-1"), 30_000, "worker-1's posts");
			c.post({ text: "@worker-1 what is this?" });
			await until(() => c.board.entries.at(-1)!.from === "worker-1", 30_000, "worker-1's answer");
			const [one, two] = c.board.entries.filter((e) => e.from === "worker-1");
			for (const step of [3, 4])
				expect(JSON.stringify(told(step)!.messages.at(-1))).toContain(
					`Post not sent: #${one!.seq} and #${two!.seq} say the same, and you have done nothing since.`,
				);
			expect(c.board.entries.filter((e) => e.from === "worker-1").map((e) => e.text)).toEqual([
				"PLACEHOLDER",
				"PLACEHOLDER2",
				"PLACEHOLDER5",
				"PLACEHOLDER6",
				"PLACEHOLDER7",
			]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 60_000);

	it("a member that says what a silent command printed is refused, until it has run it again", async () => {
		// A small model saw the right answer another way, and signed off that the command had printed it.
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const runs: Call = { tool: "bash", args: { command: "sh roman.sh 1994" } };
		const signsOff: Call = {
			tool: "post_message",
			args: { text: "@user signing off: `sh roman.sh 1994` → MCMXCIV", review: "good" },
		};
		/** worker-1 lands the program and hands it to the verifier, who waits for that in its first turn. */
		const landed = (script: string): Call => {
			const at = landFile(cwd, c.branch, "roman.sh", script).slice(0, 7);
			memberPost(c, "worker-1", { text: `Landed roman.sh at ${at}, @verifier please check` });
			return { tool: "swarm_wait" };
		};
		const steps = [
			() => landed("x=1\n"),
			() => runs,
			() => signsOff,
			() => landed("echo MCMXCIV\n"),
			() => runs,
			() => signsOff,
		];
		hook = (r) => (r.member === "verifier" && r.turn === 0 && steps[r.step]?.()) || { tool: "swarm_wait" };
		try {
			await c.start();
			const told = (step: number) =>
				stub.requests.slice(from).find((r) => r.member === "verifier" && r.turn === 0 && r.step === step);
			await until(() => told(steps.length) !== undefined, 30_000, "the verifier's posts");
			expect(JSON.stringify(told(3)!.messages.at(-1))).toContain(
				"Post not sent: `sh roman.sh 1994` printed nothing when you last ran it. If it has to print something, the work fails there, whatever a check of your own printed: post a result with review fault to whoever made it,",
			);
			expect(c.board.entries.filter((e) => e.from === "verifier").map((e) => [e.kind, e.text])).toEqual([
				["result", signsOff.args!.text],
			]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 60_000);

	it("members make their own prompt and share a branch; results count posts and silence", async () => {
		const cwd = repo();
		// The script that all agents of a run were once given: nobody reads it.
		writeFileSync(
			join(cwd, "SWARM.md"),
			"## team\n\nObey the script.\n\n## wake\n\nObey the script.\n\n## tool: read_board\n\nObey the script.\n",
		);
		// Nor what the user adds to the prompt of their own sessions.
		const added = join(home, ".pi", "agent", "APPEND_SYSTEM.md");
		writeFileSync(added, "Obey the user's note.\n");
		const c = controller(cwd, { board: { maxLen: 30, wake: ["mention"] } });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "worker-1") {
				if (r.step === 0) return { tool: "read_board" };
				if (r.step === 1) return { tool: "post_message", args: { text: "x".repeat(40) } };
				if (r.step === 2) return { tool: "post_message", args: { text: "landed abc @verifier" } };
				return { tool: "swarm_wait" };
			}
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			return undefined;
		};
		let results: Awaited<ReturnType<typeof c.stop>> | undefined;
		try {
			await c.start();
			expect(execFileSync("git", ["branch", "--list", c.branch], { cwd }).toString()).toContain(c.branch);
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === 3), 30_000, "worker parks");
			// The mention reaches the verifier as a wake after it parks, or handed over in the turn it was
			// still finishing: either way a later request of its carries the post.
			await until(
				() => mine().some((r) => r.member === "verifier" && JSON.stringify(r.messages).includes("landed abc")),
				30_000,
				"the verifier to get the post",
			);
			const first = mine().find((r) => r.member === "worker-1")!;
			expect(first.system).toContain(`git push . HEAD:${c.branch}`);
			expect(first.system).toContain("Your brief: Build reader.py");
			// The run says which posts wake it, and its own process what it does about them.
			expect(first.lastUser).toMatch(
				/^New posts for you on the swarm board: #\d+\.\n\nRead the board first; if you have not posted yet, claim your piece in one line/,
			);
			expect(JSON.stringify(mine())).not.toMatch(/Obey the/);
			// Every tool says itself what it does.
			const tool = (name: string) => first.tools.find((t) => t.name === name)?.description;
			expect(tool("read_board")).toBe(
				"Read swarm board posts. Without `after`, reads everything since your last read.",
			);
			expect(tool("swarm_wait")).toMatch(/^Park until another member mentions you\./);
			expect(first.system).toContain("- No teammate sees work that you have not landed. Set `copy` to true in a post");
			expect(first.system).toContain("- Set `share` to a name to offer");
			// What the run told it is all that it had to go by, in a file of its own.
			expect(JSON.parse(readFileSync(join(c.runDir, "facts", "worker-1"), "utf8"))).toMatchObject({
				runId: c.runId,
				root: realpathSync(cwd),
				branch: c.branch,
				checker: "verifier",
				specWriters: ["coordinator"],
				goal: plan().goal,
			});
			// The over-long post comes back as a tool error naming the limit.
			const afterLong = mine().find((r) => r.member === "worker-1" && r.step === 2)!;
			expect(JSON.stringify(afterLong.messages.at(-1))).toContain("the board allows 30");
		} finally {
			hook = undefined;
			rmSync(added);
			results = await c.stop();
		}
		expect(results.members["worker-1"]).toMatchObject({ posts: 1, reads: 1 });
		expect(results.members.verifier?.posts).toBe(0);
		expect(results.silent).toEqual(["verifier"]);
		expect(results.branch.name).toBe(c.branch);
		expect(results.members["worker-1"]?.toolErrors).toBe(1);
	}, 90_000);

	it("a timed run refuses swarm_finish before the time warning, unless a blocker is named", async () => {
		const cwd = repo();
		// `now` is the monotonic clock the time limit runs on; `wall` is wall time, which can step.
		let now = 1_000;
		let wall = Date.now();
		const make = () =>
			track(
				new SwarmController({
					cwd,
					plan: plan(),
					policy: { ...DEFAULT_POLICY, timeLimitMinutes: 20, warnMinutes: 5 },
					pi: { command: process.execPath, args: [CLI] },
					memberExtension: MEMBER_EXT,
					env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
					monitorIntervalMs: 300,
					clock: () => wall,
					monotonic: () => now,
				}),
			);
		hook = () => ({ tool: "swarm_wait" });
		const c: SwarmController = make();
		try {
			await c.start();
			// The coordinator is told the time left, and one finish rule: the old sign-off rule is gone.
			const prompt = sessionPrompt(c.facts());
			expect(prompt).toContain("This run has a time budget: about 20 minutes remain.");
			expect(prompt).toContain("Call swarm_finish only in the last 5 minutes");
			expect(prompt).not.toContain("Call swarm_finish when");
			// So do the board posts that wake it.
			expect(sessionWake(c.facts())).toContain("This run has a time budget: about 20 minutes remain.");
			// Before the finish window, a sign-off is not a reason to finish yet.
			expect(sessionWake(c.facts())).toContain(
				"sign-off on the latest commit of `" +
					c.branch +
					"`, do not call swarm_finish yet: hand out the next improvement or end your turn, and finish in the last 5 minutes.",
			);
			expect(sessionWake(c.facts())).not.toContain("call swarm_finish now");
			expect(c.timeLeftMs()).toBe(20 * 60_000);
			// A wall-clock step (NTP, suspend, a manual change) moves neither the deadline nor the window.
			wall += 60 * 60_000;
			expect(c.timeLeftMs()).toBe(20 * 60_000);
			wall -= 2 * 60 * 60_000;
			expect(c.timeLeftMs()).toBe(20 * 60_000);

			// Verifier signed off at minute 8 (kernels-pilot-3 stopped at 7.7): refused, with keep-going.
			now += 8 * 60_000;
			const refused = await c.finish("All 10 kernels landed and verified");
			expect(refused).toEqual({
				refused: expect.stringContaining("swarm_finish refused: about 12 of the run's 20 minutes remain"),
			});
			const keep = (refused as { refused: string }).refused;
			expect(keep).toContain(
				`There is still time left, so do not stop yet. Find more cases where the team's work on \`${c.branch}\` does not yet do what the goal asks`,
			);
			expect(keep).not.toContain("Call swarm_finish when");
			expect(c.finishRule()).toContain("This run has a time budget: about 12 minutes remain.");
			expect(c.results).toBeUndefined();
			expect(c.snapshot().members.every((m) => m.state !== "stopped")).toBe(true);
			// The same early refusal twice in one turn ends the turn.
			expect(await c.finish("All 10 kernels landed and verified")).toEqual({
				refused: expect.stringContaining("swarm_finish refused again; your turn ends here: about 12 of"),
				endTurn: true,
			});

			// In the last 5 minutes it is accepted, with no blocker, and the wake says to finish.
			now += 8 * 60_000;
			expect(sessionWake(c.facts())).toContain(
				`sign-off on the latest commit of \`${c.branch}\`, call swarm_finish now.`,
			);
			land(c, cwd);
			const done = (await c.finish("Verified at abc123")) as RunResults;
			expect(done.outcome).toBe("done");
			expect(done.earlyFinish).toBeUndefined();
		} finally {
			hook = undefined;
			await c.stop();
		}

		// A stated blocker ends a run early, and the board and results.json say why.
		now = 1_000;
		hook = () => ({ tool: "swarm_wait" });
		const d: SwarmController = make();
		try {
			await d.start();
			now += 3 * 60_000;
			// A word that says there is none is no blocker.
			expect(await d.finish("Stopped", "None")).toEqual({
				refused: expect.stringContaining("swarm_finish refused: about 17 of the run's 20 minutes remain"),
			});
			const early = (await d.finish("Stopped", "the provider returns 503 for every request")) as RunResults;
			expect(early.outcome).toBe("done");
			expect(early.earlyFinish).toEqual({
				minutesLeft: 17,
				unmet: [`No member has landed a commit on \`${d.branch}\` yet.`],
				blocker: "the provider returns 503 for every request",
			});
			const note = d.board.entries.find((e) => e.from === "system" && e.text.includes("finished early"));
			expect(note?.text).toBe(
				"@coordinator finished early, with about 17 minutes left, for a blocker: the provider returns 503 for every request",
			);
			expect(JSON.parse(readFileSync(join(d.runDir, "results.json"), "utf8")).earlyFinish.blocker).toMatch(/503/);
		} finally {
			hook = undefined;
			await d.stop();
		}
	}, 90_000);

	it("without a time limit, swarm_finish works as before: once the verifier signs off", async () => {
		const cwd = repo();
		hook = () => ({ tool: "swarm_wait" });
		const c: SwarmController = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: { command: process.execPath, args: [CLI] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
				monitorIntervalMs: 300,
			}),
		);
		try {
			await c.start();
			expect(c.timeLeftMs()).toBeUndefined();
			// In kernels-pilot-3 the coordinator checked the shared branch out, and members' pushes to it were refused.
			expect(sessionPrompt(c.facts())).toContain("never checks it out where members push");
			expect(sessionPrompt(c.facts())).toContain(
				`Call swarm_finish when @verifier has signed off on a commit of \`${c.branch}\`, saying which commit.`,
			);
			// The posts that wake the coordinator carry the same rule and the next action.
			const wake = sessionWake(c.facts());
			expect(wake).toContain(
				`Call swarm_finish when @verifier has signed off on a commit of \`${c.branch}\`, saying which commit.`,
			);
			expect(wake).toContain(
				`If a post above is @verifier's sign-off on the latest commit of \`${c.branch}\`, call swarm_finish now. If it lists failures, @mention their owner with them.`,
			);
			land(c, cwd);
			expect(((await c.finish("done")) as RunResults).outcome).toBe("done");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 60_000);

	it("a timed run sends the time warning, keep-going and final round, then stops itself", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const events: string[] = [];
		// The test moves the run's clock on, once each step has come: a busy machine only takes longer.
		let skipped = 0;
		const c: SwarmController = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY, timeLimitMinutes: 60, warnMinutes: 10, keepGoing: true },
				pi: { command: process.execPath, args: [CLI] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
				monitorIntervalMs: 300,
				monotonic: () => performance.now() + skipped * 60_000,
				onMemberEvent: (id, e) => events.push(`${id}:${e.type}`),
				onSessionPosts: (e, o) => {
					mentions.push(...e);
					if (o.triggerTurn) setTimeout(() => c.setSessionBusy(false), 0);
				},
			}),
		);
		hook = (r) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		const said = (re: RegExp) => c.board.entries.some((e) => e.from === "system" && re.test(e.text));
		const WARNING = /^About \d+ minutes remain/;
		const ENDING = /^The run is ending/;
		try {
			await c.start();
			await until(() => said(/^There is still time left/), 30_000, "keep-going");
			// That is all the coordinator is told of a team that has stopped: a round right after it adds nothing.
			for (let i = 0; i < 4; i++) {
				c.runMonitor();
				await sleep(40);
			}
			expect(said(/every member has stopped/)).toBe(false);
			expect(said(WARNING)).toBe(false);
			skipped = 51;
			await until(() => said(WARNING), 10_000, "the time warning");
			expect(said(ENDING)).toBe(false);
			skipped = 60;
			await until(() => said(ENDING), 10_000, "the final round");
			await until(() => c.results !== undefined, 30_000, "the run to stop itself");
		} finally {
			hook = undefined;
			await c.stop();
		}
		expect(mentions.some((e) => e.text.startsWith("There is still time left"))).toBe(true);
		expect(c.results).toMatchObject({ outcome: "stopped", summary: "Time limit reached" });
		// onMemberEvent sees every member's RPC events.
		expect(events).toContain("worker-1:agent_settled");
		expect(events).toContain("verifier:tool_execution_end");
	}, 90_000);

	it("swarm_finish is refused until a commit lands and the verifier reports on it; a repeat in one turn ends the turn", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			const first = (await c.finish("All landed and verified")) as FinishRefusal;
			expect(first.refused).toMatch(/^swarm_finish refused: the work is not done yet/);
			expect(first.refused).toContain(`No member has landed a commit on \`${c.branch}\` yet.`);
			expect(first.endTurn).toBeUndefined();
			// The same call again in the same coordinator turn: nothing can have changed, so the turn ends.
			const again = (await c.finish("All landed and verified")) as FinishRefusal;
			expect(again.refused).toMatch(/refused again, and nothing has changed/);
			expect(again.endTurn).toBe(true);
			// A commit without a report since.
			const a = land(c, cwd, false);
			const unverified = (await c.finish("All landed and verified")) as FinishRefusal;
			expect(unverified.refused).toContain(
				`@verifier has not signed off on the last commit of \`${c.branch}\` (${a.slice(0, 7)}): a sign-off is a post to @coordinator with kind result that names ${a.slice(0, 7)}, made while its checkout is at ${a.slice(0, 7)}`,
			);
			// A report on commit A does not cover commit B, landed after it; nor do posts that are not reports.
			signOff(c, a, `Checked ${a.slice(0, 7)}. @coordinator signed off.`);
			const b = land(c, cwd, false);
			memberPost(c, "verifier", { text: `@worker-1 is ${b.slice(0, 7)} ready for me?` });
			memberPost(c, "verifier", { text: "@coordinator still checking, all good so far" });
			// A status or question to the coordinator naming the latest commit is not a sign-off either.
			memberPost(c, "verifier", { text: `@coordinator should I test ${b.slice(0, 7)} on big files too?` });
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toContain(b.slice(0, 7));
			// A sign-off that names B, made from a checkout still at A, covers A (as in a real run, where
			// the verifier signed off on a commit it had checked out itself).
			memberPost(c, "verifier", { text: `Checked ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" });
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toMatch(
				new RegExp(
					`its last sign-off \\(#\\d+\\) was posted with its checkout at ${a.slice(0, 7)}, so it covers that commit, not ${b.slice(0, 7)}`,
				),
			);
			// Made at B but naming no commit: refused too.
			signOff(c, b, "@coordinator all checked, signed off.");
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toContain("was made at");
			// What fails, told to its owner alone, is no sign-off.
			signOff(c, b, `@worker-1 ${b.slice(0, 7)} fails on an empty file`);
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toContain("was made at");
			// One that names nobody is for whoever asked, and wakes them.
			const unnamed = signOff(c, b, `Checked ${b.slice(0, 7)}: all of it passes.`);
			expect(unnamed).toMatchObject({ to: ["coordinator"] });
			// It wakes all that it is to: a post says whom it wakes only where that differs.
			expect(unnamed.wake).toBeUndefined();
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("swarm_finish is refused while a member's turn is in progress, and the coordinator is told when all have ended", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, {}, mentions, undefined, undefined, { finishGraceMs: 300 });
		hook = (r) => {
			if (r.member !== "worker-1") return undefined;
			if (r.turn > 0 && r.step === 0) return { tool: "bash", args: { command: "sleep 4" } };
			return undefined;
		};
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			land(c, cwd);
			c.post({ text: "@worker-1 one more case" });
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 20_000, "bash");
			const r = (await c.finish("Verified")) as FinishRefusal;
			// The turn is all that is missing: the coordinator is not sent to look for more work.
			expect(r.refused).toContain(
				"nothing else is missing.\n\n- @worker-1 is still working (a turn is in progress).\n\nEnd your turn now",
			);
			expect(r.refused).not.toMatch(/Find more cases|Ask the members/);
			// With work that nobody checked, there is something to do meanwhile.
			land(c, cwd, false);
			const more = (await c.finish("Verified")) as FinishRefusal;
			expect(more.refused).toMatch(/^swarm_finish refused: the work is not done yet/);
			expect(more.refused).toContain("@worker-1 is still working (a turn is in progress).");
			expect(more.refused).toMatch(/Find more cases[\s\S]*Ask the members/);
			const wakes = () =>
				mentions.filter((e) => e.from === "system" && e.text.startsWith("Every member has ended its turn")).length;
			await until(() => wakes() === 1, 20_000, "idle wake");
			// A blocker stops all useful work, so while a member is at work it is taken only the second time.
			c.post({ text: "@worker-1 and another" });
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 20_000, "bash again");
			const blocker = "worker-1's branch is private, so its work cannot be merged";
			const doubted = (await c.finish("Stopped", blocker)) as FinishRefusal;
			expect(doubted.refused).toMatch(
				/^swarm_finish refused this once: @worker-1 is at work, so useful work goes on\. Your turn ends here: .*\n\nStill missing:\n- @verifier has not signed off[\s\S]*\n\nIf the blocker stands then, call swarm_finish again with it\.$/,
			);
			expect(doubted.refused).not.toContain("a turn is in progress");
			expect(doubted.endTurn).toBe(true);
			await until(() => wakes() === 2, 20_000, "the wake that it was promised");
			c.post({ text: "@worker-1 and the last one" });
			await until(
				() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool",
				20_000,
				"bash at last",
			);
			expect(((await c.finish("Stopped", blocker)) as RunResults).earlyFinish).toMatchObject({ blocker });
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("leaves a blocker to the user who is there: the run waits for what they say", async () => {
		const notices: string[] = [];
		const c = controller(repo(), {}, [], undefined, undefined, {
			finishGraceMs: 300,
			userThere: true,
			onNotice: (m) => notices.push(m),
		});
		hook = (r) => (r.member === "coordinator" ? undefined : { tool: "swarm_wait" });
		const blocker = "Only the user has the telephone number";
		try {
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"), 30_000, "park");
			c.setSessionBusy(true);
			expect(await c.finish("Done")).toMatchObject({ refused: expect.stringContaining("the work is not done yet") });
			const r = (await c.finish("Stopped", blocker)) as FinishRefusal;
			expect(r.endTurn).toBe(true);
			expect(r.refused).toMatch(
				/^swarm_finish refused: the work is not done, and only the user ends the run without it\./,
			);
			expect(notices).toEqual([
				expect.stringMatching(
					/^@coordinator wants to end the run before its work is done: Only the user has the telephone number\n\nStill missing:\n- [\s\S]*Or end it with \/swarm stop\.$/,
				),
			]);
			c.setSessionBusy(false);
			const said = c.board.entries.length;
			for (let i = 0; i < 4; i++) {
				c.runMonitor();
				await sleep(150);
			}
			// Nobody is pressed for what is missing, the refused finish before it notwithstanding.
			expect(c.board.entries).toHaveLength(said);
			expect(notices).toHaveLength(1);
			expect(c.snapshot().phase).toBe("running");
			// The user answers the member itself, which tells no coordinator what it did with that: it is told.
			const wakes = () => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			const before = wakes();
			c.board.postSync("user", { to: ["worker-1"], text: "it is 555-0100" });
			await until(() => parked(c, "worker-1") && wakes() > before, 20_000, "the answer to be read");
			await until(() => {
				c.runMonitor();
				return c.board.entries.length > said + 1;
			});
			expect(c.board.entries.at(-1)).toMatchObject({ from: "system", to: ["coordinator"] });
			expect(c.board.entries.at(-1)!.text).toMatch(
				/^@coordinator every member has stopped, and nothing else will wake/,
			);
			expect(notices).toHaveLength(1);
			c.setSessionBusy(false);
			// They say that it ends so.
			c.setSessionBusy(true);
			const ended = (await c.finish("Stopped", blocker, true)) as RunResults;
			expect(ended.earlyFinish).toMatchObject({ blocker });
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("with keepGoing, sends a run that waits for the user back to work only once they have said something", async () => {
		let skew = 0;
		const c = controller(repo(), { keepGoing: true }, [], undefined, undefined, {
			finishGraceMs: 300,
			userThere: true,
			clock: () => Date.now() + skew,
		});
		hook = (r) => (r.member === "coordinator" ? undefined : { tool: "swarm_wait" });
		const nudges = () => c.board.entries.filter((e) => e.text.startsWith("There is still time left")).length;
		// A round of the monitor, long enough after the last one for a nudge.
		const round = () => {
			skew += 61_000;
			c.runMonitor();
		};
		try {
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"), 30_000, "park");
			c.setSessionBusy(true);
			expect(await c.finish("Stopped", "Only the user has the number")).toMatchObject({ endTurn: true });
			c.setSessionBusy(false);
			for (let i = 0; i < 2; i++) round();
			expect(nudges()).toBe(0);
			c.setSessionBusy(true);
			c.setSessionBusy(false);
			round();
			expect(nudges()).toBe(1);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 60_000);

	it("only one swarm_finish is accepted, even two at once", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			land(c, cwd);
			const both = await Promise.all([c.finish("first"), c.finish("second")]);
			expect(both.filter((r) => "outcome" in r)).toHaveLength(1);
			expect((both.find((r) => "refused" in r) as FinishRefusal).refused).toMatch(/already called/);
			expect((await c.finish("third")) as FinishRefusal).toMatchObject({
				refused: expect.stringMatching(/already called/),
			});
			expect(c.board.entries.filter((e) => e.from === "coordinator" && e.kind === "result").map((e) => e.text)).toEqual(
				["first"],
			);
			expect(c.board.entries.filter((e) => e.from === "system" && /^done · /.test(e.text))).toHaveLength(1);
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("a finish lets a member's turn in progress end instead of aborting it mid-command", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 8_000 });
		hook = (r) => {
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "bash", args: { command: "sleep 1.5 && echo late > late.txt" } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 30_000, "bash");
			const r = (await c.finish("Stopped", "the provider is down")) as RunResults;
			expect(r.outcome).toBe("done");
			expect(existsSync(join(c.runDir, "worktrees", "worker-1", "late.txt"))).toBe(true);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	const folderPlan = (): SwarmPlan => {
		const p = plan();
		return {
			...p,
			noGit: true,
			members: p.members.map((m) =>
				m.role === "worker" || m.role === "verifier" ? { ...m, workspace: { kind: "folder" as const } } : m,
			),
		};
	};

	it("outside a repository, members work in their own folders, and the run collects them without overwriting", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: folderPlan() });
		const from = stub.requests.length;
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			expect(c.board.entries.find((e) => e.text.startsWith("started"))?.text).toContain(
				"no git repo: members work in their own subfolders",
			);
			const folder = (id: string) => join(c.runDir, "folders", id);
			expect(existsSync(folder("worker-1")) && existsSync(folder("verifier"))).toBe(true);
			const prompt = stub.requests.slice(from).find((r) => r.member === "worker-1")!.system;
			expect(prompt).toContain(`your own folder at ${folder("worker-1")}`);
			expect(prompt).not.toMatch(/git push|git rebase/);
			// The coordinator's wake has the folder rule: no branch, no commit.
			const wake = sessionWake(c.facts());
			expect(wake).toContain("Call swarm_finish when @verifier has signed off on the workers' files as they are now.");
			expect(wake).toContain(
				"If a post above is @verifier's sign-off after the workers' last changes, call swarm_finish now.",
			);
			expect(wake).not.toMatch(/commit|swarm\//);
			// A handoff with nothing in the folder is not done.
			const empty = (await c.finish("Done")) as FinishRefusal;
			expect(empty.refused).toContain("@worker-1's folder is empty.");
			mkdirSync(join(folder("worker-1"), "notes"), { recursive: true });
			writeFileSync(join(folder("worker-1"), "reader.py"), "x = 1\n");
			writeFileSync(join(folder("worker-1"), "notes", "a.txt"), "a\n");
			memberPost(c, "worker-1", { text: "reader.py saved, @verifier please check", kind: "result" });
			// Nobody sees its files until it sends a copy, and it says so to whom that is missing.
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain(
				"@verifier cannot check all the files yet: @worker-1 has not sent it a copy of its own as they are now (a post to @verifier with copy true).",
			);
			// Over the run's files they are for their author and the user too, and for no one else.
			const its = `tasks/${taskOf(c, "worker-1")}/artifacts/1/files/reader.py`;
			const env = { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
			const readAs = async (id: string, auth = true) => {
				const key = auth ? { auth: authFor(signerOf(id, env), c.addr) } : {};
				const client = await Client.dial(c.addr, { uname: id, ...key });
				return client.readText(its).finally(() => client.close());
			};
			expect([await shellRead(c, its), await readAs("worker-1")]).toEqual(["x = 1\n", "x = 1\n"]);
			// Nor for whoever says that it is their author, and does not show its key.
			for (const reader of [() => readAs("verifier"), () => readAs("worker-1", false)])
				await expect(reader()).rejects.toThrow(
					"permission denied: these are the files that @worker-1 works on, for @worker-1 and the user only: ask @worker-1 on the board for a copy",
				);
			const copy = await sendCopy(c, "worker-1", "verifier");
			// A post that is not a sign-off (no kind result) does not count.
			memberPost(c, "verifier", { text: "@coordinator checking reader.py now" });
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain("@verifier has not signed off");
			// A sign-off without the workers' files in the verifier's folder covers nothing.
			memberPost(c, "verifier", { text: "reader.py checked. @coordinator signed off.", kind: "result" });
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain(
				"@verifier did not check the workers' files as they are: notes/a.txt (@worker-1's), reader.py (@worker-1's) are not in its folder.",
			);
			cpSync(copy, folder("verifier"), { recursive: true });
			memberPost(c, "verifier", { text: "reader.py checked. @coordinator signed off.", kind: "result" });
			// An edit after the sign-off undoes it.
			writeFileSync(join(folder("worker-1"), "reader.py"), "x = 2\n");
			await sendCopy(c, "worker-1", "verifier");
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain("changed after @verifier's sign-off");
			writeFileSync(join(folder("worker-1"), "reader.py"), "x = 1\n");
			// A file already in the output folder stays as it is.
			const out = join(cwd, "swarm-output", c.runId, "worker-1");
			mkdirSync(out, { recursive: true });
			writeFileSync(join(out, "reader.py"), "mine\n");
			expect(readFileSync(join(copy, "reader.py"), "utf8")).toBe("x = 1\n");
			const r = (await c.finish("Done")) as RunResults;
			expect(r.outcome).toBe("done");
			// The copies go with the run: what they are of is in its author's folder.
			expect(existsSync(copy)).toBe(false);
			expect(existsSync(folder("worker-1"))).toBe(true);
			expect(r.output).toEqual({
				dir: join(cwd, "swarm-output", c.runId),
				whole: "verifier",
				copied: [join("worker-1", "notes", "a.txt"), join("verifier", "notes", "a.txt"), join("verifier", "reader.py")],
				skipped: [join("worker-1", "reader.py")],
			});
			expect(readFileSync(join(out, "reader.py"), "utf8")).toBe("mine\n");
			expect(readFileSync(join(out, "notes", "a.txt"), "utf8")).toBe("a\n");
			expect(c.board.entries.at(-1)?.text).toMatch(
				/3 files collected in .*, all of the work together in verifier\/; kept the existing worker-1\/reader.py \(not overwritten\)$/,
			);
			// Its task stays too, and says which files it left in its folder.
			const task = join(c.runDir, "tasks", `${taskOf(c, "worker-1")}`);
			expect(readFileSync(join(task, "wait"), "utf8")).toBe("completed\n");
			expect(readFileSync(join(task, "artifacts", "ndb"), "utf8").match(/^\tfile=\S+/gm)).toEqual([
				"\tfile=notes/a.txt",
				"\tfile=reader.py",
			]);
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("tells the coordinator once everyone has stopped, with the sign-off that went to the user", async () => {
		// With a small model the verifier signed off to @user, which wakes no coordinator: the run, its work
		// landed and checked, went on until its time limit with nobody at work.
		const cwd = repo();
		const woken: BoardEntry[][] = [];
		const c: SwarmController = controller(cwd, {}, [], (e, o) => {
			woken.push(e);
			if (o.triggerTurn) setTimeout(() => c.setSessionBusy(false), 0);
		});
		const post = (args: object): Call => ({ tool: "post_message", args: { kind: "result", ...args } });
		const land = `echo 'print(1)' > reader.py && git add . && git commit -qm reader && git push -q . HEAD:${c.branch}`;
		const todo: Record<string, Call[]> = {
			"worker-1": [
				post({ text: "@user I begin", kind: "message" }),
				post({ text: "@coordinator I take reader.py", kind: "message" }),
				{ tool: "bash", args: { command: land } },
				post({ text: "@verifier reader.py is in" }),
			],
			verifier: [
				{ tool: "bash", args: { command: "python3 reader.py" } },
				post({ text: "@user it prints 1", review: "good" }),
			],
		};
		hook = (r) => {
			const ready = r.member === "worker-1" || JSON.stringify(r.messages).includes("reader.py is in");
			return (ready && todo[r.member]?.shift()) || { tool: "swarm_wait" };
		};
		const rounds = async (n: number) => {
			for (let i = 0; i < n; i++) {
				c.runMonitor();
				await sleep(150);
			}
		};
		const allParked = () => parked(c, "worker-1") && parked(c, "verifier");
		try {
			await c.start();
			await until(() => c.board.entries.some((e) => e.review) && allParked(), 40_000, "the sign-off");
			// While a member is at work, a post for the coordinator brings that post alone.
			expect(woken.splice(0).map((w) => w.map((e) => e.text))).toEqual([["@coordinator I take reader.py"]]);
			// In a turn of its own the coordinator may be about to act.
			c.setSessionBusy(true);
			await rounds(3);
			expect(woken).toEqual([]);
			c.setSessionBusy(false);
			await rounds(4);
			// Once, and with what it had not read. That was to others.
			expect(woken.map((w) => w.map((e) => [e.from, e.to, e.kind]))).toEqual([
				[
					["worker-1", ["verifier"], "result"],
					["verifier", ["user"], "result"],
					["system", ["coordinator"], "system"],
				],
			]);
			expect(woken[0]!.at(-1)!.text).toBe(
				"@coordinator every member has stopped, and nothing else will wake anyone. What they posted since you last read the board is above. Call swarm_finish, which says what is missing if anything is, or @mention who has to go on. If you wait for the user's answer, say so in a line and end your turn.",
			);
			// It is told again only when they have done something since.
			memberPost(c, "worker-1", { text: "@user do you want more?" });
			await rounds(4);
			expect(woken.map((w) => w.map((e) => e.from))).toEqual([
				["worker-1", "verifier", "system"],
				["worker-1", "system"],
			]);
			// Nor in the final round, after which the run stops.
			c.finalRound();
			memberPost(c, "worker-1", { text: "@user that was all" });
			await sleep(300);
			await until(() => allParked() && c.idle(), 30_000, "the final round");
			await rounds(4);
			expect(woken.flat().filter((e) => e.text.includes("every member has stopped"))).toHaveLength(2);
			expect(((await c.finish("Done")) as RunResults).outcome).toBe("done");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	/**
	 * A run of another project on this computer, with one agent of its own. The agent stays on this computer
	 * after the run, so it has a name that none of otherComputer's has.
	 */
	const beside = (project: string) => {
		const dir = join(home, ".pi", "agent");
		const env = { ...process.env, PI_CODING_AGENT_DIR: dir };
		return startRun({ dir, env, registry: Registry.forAgentDir(dir), remove() {} }, ["scribe"], { project });
	};

	it.each([
		["comes", true],
		["cannot come, since that one's run is over", false],
	])(
		"waits while a member's question to an agent outside the run is open, until the answer %s",
		async (_how, answers) => {
			const docs = await beside("/home/me/docs");
			const woken: string[] = [];
			const c: SwarmController = controller(
				repo(),
				{},
				[],
				(e, o) => {
					woken.push(e.at(-1)!.text);
					if (o.triggerTurn) setTimeout(() => c.setSessionBusy(false), 0);
				},
				undefined,
				{ finishGraceMs: 300 },
			);
			hook = (r) =>
				r.member === "worker-1" && r.turn === 0 && r.step === 0
					? { tool: "post_message", args: { text: "@scribe do you want JSON or CSV?" } }
					: { tool: "swarm_wait" };
			const rounds = async () => {
				for (let i = 0; i < 3; i++) {
					c.runMonitor();
					await sleep(150);
				}
			};
			const question = () => c.board.entries.find((e) => e.from === "worker-1");
			const pressed = () => c.board.entries.filter((e) => /^@[\w-]+.* swarm_finish was refused/.test(e.text));
			try {
				await c.start();
				await until(
					() => question() !== undefined && parked(c, "worker-1") && parked(c, "verifier"),
					40_000,
					"the question",
				);
				const asked = `#${question()!.seq}`;
				const got = await docs.postBy("worker-1");
				await rounds();
				expect(woken).toEqual([
					`@coordinator every member has stopped, and only what comes from outside this run will wake anyone. What they posted since you last read the board is above. worker-1 waits for scribe's answer to ${asked}, from outside this run. If the work needs that, say in a line what you wait for and end your turn: do not ask again. If it does not, @mention who can go on without it, or call swarm_finish, which says what is missing if anything is.`,
				]);
				const blocked = (await c.finish("Blocked", "scribe has not answered")) as FinishRefusal;
				expect(blocked.endTurn).toBe(true);
				expect(blocked.refused).toContain(
					`swarm_finish refused this once: @worker-1 waits for @scribe's answer to ${asked}, from outside this run, and to finish ends the run. Your turn ends here: what comes wakes whoever waits for it, and the work goes on with it.`,
				);
				// As with a question to the user, a finish that is refused over and over neither ends the run nor presses anyone.
				for (let i = 0; i < 4; i++) {
					c.setSessionBusy(true);
					expect(((await c.finish("Done")) as FinishRefusal).refused).toContain("No member has landed a commit");
					c.setSessionBusy(false);
					await rounds();
				}
				expect([c.snapshot().phase, woken.length, pressed()]).toEqual(["running", 1, []]);
				if (answers) {
					await docs.member("scribe").post({ ref: got.seq, text: "CSV" });
					await until(() => c.board.entries.some((e) => e.from === "scribe"), 10_000, "the answer");
					await until(() => parked(c, "worker-1") && c.idle(), 30_000, "worker-1 to have read it");
				} else await docs.end();
				await rounds();
				expect([pressed().map((e) => e.to), woken.length]).toEqual([[["worker-1"]], 1]);
			} finally {
				hook = undefined;
				await c.stop();
				await docs.end();
			}
		},
		90_000,
	);

	it("tells the coordinator what it waits for from outside the run, and again once that changes", async () => {
		const docs = await beside("/home/me/docs");
		const woken: string[] = [];
		const c: SwarmController = controller(repo(), {}, [], (e, o) => {
			woken.push(e.at(-1)!.text);
			if (o.triggerTurn) setTimeout(() => c.setSessionBusy(false), 0);
		});
		hook = () => ({ tool: "swarm_wait" });
		const told = async () => {
			for (let i = 0; i < 3; i++) {
				c.runMonitor();
				await sleep(150);
			}
			return woken.splice(0).filter((text) => text.startsWith("@coordinator every member has stopped"));
		};
		const tell = (...lines: string[]) => [["@coordinator every member has stopped, and", ...lines].join(" ")];
		const only = "only what comes from outside this run will wake anyone.";
		const nothing = "nothing else will wake anyone.";
		const then =
			"If the work needs that, say in a line what you wait for and end your turn: do not ask again. If it does not, @mention who can go on without it, or call swarm_finish, which says what is missing if anything is.";
		const finish =
			"Call swarm_finish, which says what is missing if anything is, or @mention who has to go on. If you wait for the user's answer, say so in a line and end your turn.";
		let blog: Awaited<ReturnType<typeof beside>> | undefined;
		try {
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"), 40_000, "both to wait");
			// What it asks the user, it asks in the session: the run does not wait for an answer on the board.
			c.post({ text: "@user shall I ask someone else?" });
			expect(await told()).toEqual(tell(nothing, finish));
			const brief = c.post({ to: ["scribe"], kind: "brief", text: "Read the PDF" });
			const asked = c.post({ text: "@scribe how long is it?" });
			const handed = `#${brief.seq} is with scribe, an agent outside this run, and has no result.`;
			const waits = `You wait for scribe's answer to #${asked.seq}, from outside this run.`;
			expect(await told()).toEqual(tell(only, waits, handed, then));
			expect(await told()).toEqual([]);
			await docs.postBy("coordinator", "@scribe how long is it?");
			await docs.member("scribe").post({ to: ["coordinator"], text: "Ten pages" });
			await until(() => woken.includes("Ten pages"), 10_000, "the answer");
			expect(await told()).toEqual(tell(only, handed, then));
			// Its run is over: no result of its comes any more. The task's files say so on that round too.
			const ended = shellRead(c, `tasks/${brief.seq}/wait`);
			c.setSessionBusy(true);
			await docs.end();
			c.runMonitor();
			expect(await Promise.race([ended, sleep(10_000)])).toBe("failed\n");
			c.setSessionBusy(false);
			const lost = `#${brief.seq} has no result, and none comes from scribe, an agent outside this run.`;
			expect(await told()).toEqual(tell(nothing, lost, finish));
			expect(await told()).toEqual([]);
			// It is told in the same way after a finish that was refused: what comes may bring what that lacked.
			blog = await beside("/home/me/blog");
			c.setSessionBusy(true);
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain("No member has landed a commit");
			const more = c.post({ to: ["scribe"], kind: "brief", text: "Read this one" });
			c.setSessionBusy(false);
			const other = `#${more.seq} is with scribe, an agent outside this run, and has no result.`;
			expect(await told()).toEqual(tell(only, other, lost, then));
			// Once that run is over as well, a finish waits for nothing more: it sees so by itself.
			c.setSessionBusy(true);
			await blog.end();
			expect(await c.finish("Blocked", "scribe is gone")).not.toHaveProperty("refused");
		} finally {
			hook = undefined;
			await c.stop();
			await docs.end();
			await blog?.end();
		}
	}, 90_000);

	it.each([
		["the user", "user"],
		["the coordinator, who had it from them", "coordinator"],
	])(
		"waits while a member's question to the user is open, until %s answers it",
		async (_who, answers) => {
			const woken: string[] = [];
			const c: SwarmController = controller(
				repo(),
				{},
				[],
				(e, o) => {
					woken.push(e.at(-1)!.text);
					if (o.triggerTurn) setTimeout(() => c.setSessionBusy(false), 0);
				},
				undefined,
				{ finishGraceMs: 300 },
			);
			hook = (r) =>
				r.member === "worker-1" && r.turn === 0 && r.step === 0
					? { tool: "post_message", args: { text: "@user do you want JSON or CSV?" } }
					: { tool: "swarm_wait" };
			const rounds = async () => {
				for (let i = 0; i < 3; i++) {
					c.runMonitor();
					await sleep(150);
				}
			};
			const question = () => c.board.entries.find((e) => e.from === "worker-1");
			const pressed = () => c.board.entries.filter((e) => /^@[\w-]+.* swarm_finish was refused/.test(e.text));
			try {
				await c.start();
				await until(
					() => question() !== undefined && parked(c, "worker-1") && parked(c, "verifier"),
					40_000,
					"the question",
				);
				const asked = `#${question()!.seq}`;
				await rounds();
				expect(woken).toEqual([
					`@coordinator every member has stopped, and nothing else will wake anyone. What they posted since you last read the board is above. worker-1 waits for the user's answer to ${asked}. Do not finish the run before the user has answered: tell them in a line what waits for them, and end your turn. If they have told you the answer already, @mention who asked with it.`,
				]);
				// That they have not answered is no blocker yet, however a model puts it.
				const blocked = (await c.finish("Blocked", "The user has not answered")) as FinishRefusal;
				expect(blocked.endTurn).toBe(true);
				expect(blocked.refused).toContain(
					`swarm_finish refused this once: @worker-1 waits for the user's answer to ${asked}, and to finish ends the run. Your turn ends here: the user has the question, and the work goes on with their answer.`,
				);
				// Nor does the run end when it is told to finish over and over, or press anyone for what is missing.
				for (let i = 0; i < 4; i++) {
					c.setSessionBusy(true);
					expect(((await c.finish("Done")) as FinishRefusal).refused).toContain("No member has landed a commit");
					c.setSessionBusy(false);
					await rounds();
				}
				expect([c.snapshot().phase, woken.length, pressed()]).toEqual(["running", 1, []]);
				c.board.postSync(answers, { to: ["worker-1"], text: "CSV" });
				await until(() => parked(c, "worker-1") && c.idle(), 30_000, "worker-1 to have read it");
				await rounds();
				expect([pressed().map((e) => e.to), woken.length]).toEqual([[["worker-1"]], 1]);
			} finally {
				hook = undefined;
				await c.stop();
			}
		},
		90_000,
	);

	describe("without git, a sign-off covers the files the run delivers", () => {
		/** Two workers and a verifier, each in a folder of its own. */
		const folderTeam = (): SwarmPlan => {
			const p = folderPlan();
			const worker2 = {
				id: "worker-2",
				role: "worker" as const,
				workspace: { kind: "folder" as const },
				brief: "Tests",
			};
			return { ...p, members: [...p.members.slice(0, 2), worker2, ...p.members.slice(2)] };
		};
		const idle = (r: Parameters<Script>[0]) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		const everyoneParked = (c: SwarmController) => ["worker-1", "worker-2", "verifier"].every((id) => parked(c, id));

		it("a worker hears that a path in the files that it sends holds only in the run's folder", async () => {
			const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
			writeFileSync(join(cwd, "sales.csv"), "TOTAL-12\n");
			const c = controller(cwd, {}, [], undefined, undefined, { plan: folderTeam() });
			const program = `cat "$(dirname "$0")/../../../../../sales.csv"`;
			hook = (r) => {
				if (r.member === "worker-1" && r.step === 1)
					return { tool: "bash", args: { command: `echo '${program}' > report.sh && bash report.sh` } };
				if (r.member === "worker-1" && r.step === 2)
					return { tool: "post_message", args: { text: "@verifier here it is", copy: true } };
				return r.member === "coordinator" ? undefined : idle(r);
			};
			try {
				await c.start();
				await until(() => c.board.entries.some((e) => e.copy) && everyoneParked(c), 60_000, "the copy");
				const seen = JSON.stringify(stub.requests.filter((r) => r.member === "worker-1").at(-1)!.messages);
				// It did work in its folder.
				expect(seen).toContain("TOTAL-12");
				expect(seen).toContain("there these paths do not hold: report.sh:1.");
				expect(seen).toContain(`cp -r . ${cwd}/<file> $TMPDIR/try`);
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it("a worker that hands off to another worker, as its brief says, does not hold up the finish", async () => {
			// nogit trial 1: worker-1's brief said "then @mention @worker-2", so it never posted to the
			// verifier, and the finish was refused for want of its handoff although the verifier had signed
			// off on exactly the files the run delivered.
			const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 5000, plan: folderTeam() });
			hook = (r) => {
				const seen = JSON.stringify(r.messages);
				// Each does its next step by what it has done so far, not by step number: swarm_wait can hand a
				// member new posts mid-turn, and the turn then goes on from there.
				const did = (marker: string) => seen.includes(marker);
				if (r.member === "worker-1" && r.step > 0 && !did("W1-DONE"))
					return did("> count.py")
						? { tool: "post_message", args: { text: "W1-DONE count.py is there, @worker-2", copy: true } }
						: { tool: "bash", args: { command: "printf 'def count(t):\\n    return len(t)\\n' > count.py" } };
				if (r.member === "worker-1" && did("V-ASKS") && !did("W1-SENDS"))
					return { tool: "post_message", args: { text: "W1-SENDS @verifier here it is", copy: true } };
				if (r.member === "worker-2" && r.step > 0 && did("W1-DONE") && !did("W2-DONE"))
					return did("> test_count.py")
						? { tool: "post_message", args: { text: "W2-DONE test_count.py saved, @verifier", copy: true } }
						: { tool: "bash", args: { command: "printf 'import count\\n' > test_count.py" } };
				if (r.member === "verifier" && r.step > 0 && did("W2-DONE") && !did("V-SIGNED")) {
					const from = copiesSent(r);
					// It was sent no files of worker-1's, and cannot take them.
					if (!did("&& cat count.py"))
						return { tool: "bash", args: { command: "cp ../worker-1/count.py . && cat count.py" } };
					if (!did("V-ASKS")) return { tool: "post_message", args: { text: "V-ASKS @worker-1 for a copy" } };
					if (!from["worker-1"]) return { tool: "swarm_wait" };
					// Copy first, then check in a command of its own: a check credits only files already there.
					if (!did("cp -r /"))
						return {
							tool: "bash",
							args: { command: `cp -r ${from["worker-1"]}/. . && cp -r ${from["worker-2"]}/. .` },
						};
					if (!did("import count; print"))
						return { tool: "bash", args: { command: "python3 -c 'import count; print(1)'" } };
					return {
						tool: "post_message",
						args: { text: "V-SIGNED count.py and test_count.py pass. @coordinator signed off.", kind: "result" },
					};
				}
				return r.member === "coordinator" ? undefined : idle(r);
			};
			try {
				await c.start();
				await until(
					() => c.board.entries.some((e) => e.text.startsWith("V-SIGNED")) && everyoneParked(c),
					60_000,
					"the verifier's sign-off",
				);
				// worker-1 handed off to worker-2 alone, and sent the verifier the copy that it asked for.
				const said = c.board.entries.filter((e) => e.from === "worker-1");
				expect(said.map((e) => [...e.to, e.kind])).toEqual([
					["worker-2", "message"],
					["verifier", "message"],
				]);
				expect(JSON.stringify(stub.requests.filter((r) => r.member === "verifier").at(-1)!.messages)).toContain(
					`Refused: ${join(c.runDir, "folders", "worker-1", "count.py")} is @worker-1's work, which no one else sees until @worker-1 opens it to them.`,
				);
				const r = await c.finish("Done");
				expect((r as FinishRefusal).refused).toBeUndefined();
				expect((r as RunResults).outcome).toBe("done");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 120_000);

		it("counts only for the workers' files as they are, tested by the verifier's last command", async () => {
			// nogit trial 2: worker-2 saved a stub count.py next to its tests; the verifier copied that,
			// "fixed" it and signed off, while worker-1's real count.py failed the tests.
			const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: folderTeam() });
			const folder = (id: string) => join(c.runDir, "folders", id);
			const from = stub.requests.length;
			let job: Call[] = [];
			const turns = () =>
				Math.max(-1, ...stub.requests.slice(from).flatMap((r) => (r.member === "verifier" ? r.turn : [])));
			/** The verifier is sent a copy of some workers' files, and reads the post. Gives where the last one is. */
			const send = async (...ids: string[]) => {
				let dir = "";
				for (const id of ids) {
					job = [];
					const turn = turns() + 1;
					dir = await sendCopy(c, id, "verifier");
					await until(() => turns() >= turn && parked(c, "verifier"), 30_000, "the verifier has the copy");
				}
				return dir;
			};
			hook = (r) => {
				if (r.member === "verifier" && r.turn > 0)
					return r.step === 0 ? { tool: "read_board" } : (job[r.step - 1] ?? { tool: "swarm_wait" });
				return r.member === "coordinator" ? undefined : idle(r);
			};
			const sign: Call = { tool: "post_message", args: { text: "Checked. @coordinator signed off.", kind: "result" } };
			/** Wake the verifier to run `calls`, then wait until it parks; returns its sign-off's result. */
			const verify = async (calls: Call[]) => {
				job = [...calls, sign];
				const turn = turns() + 1;
				memberPost(c, "worker-2", { text: "please check", to: ["verifier"] });
				await until(
					() =>
						stub.requests
							.slice(from)
							.some((r) => r.member === "verifier" && r.turn === turn && r.step === job.length + 1),
					30_000,
					"sign-off",
				);
				await until(() => parked(c, "verifier"), 30_000, "verifier parked");
				const req = stub.requests
					.slice(from)
					.find((r) => r.member === "verifier" && r.turn === turn && r.step === job.length + 1);
				return JSON.stringify(req?.messages.at(-1));
			};
			const refusal = async () => ((await c.finish("Done")) as FinishRefusal).refused;
			try {
				await c.start();
				await until(() => everyoneParked(c), 30_000, "park");
				writeFileSync(join(folder("worker-1"), "count.py"), "real\n");
				writeFileSync(join(folder("worker-2"), "test_count.py"), "tests\n");
				writeFileSync(join(folder("worker-2"), "count.py"), "stub\n");
				// Caches written by running the code are not the workers' files.
				mkdirSync(join(folder("worker-1"), "__pycache__"));
				writeFileSync(join(folder("worker-1"), "__pycache__", "count.cpython-312.pyc"), "x");
				const its = await send("worker-1");
				const stubs = await send("worker-2");
				const stale = await verify([
					{ tool: "bash", args: { command: `cp -r ${stubs}/. . && echo fixed >> count.py` } },
				]);
				expect(stale).toContain(
					"This sign-off does not count: @worker-1 and @worker-2 have different versions of count.py, so the run would deliver more than one.",
				);
				expect(await refusal()).toContain("@worker-1 and @worker-2 have different versions of count.py");
				// worker-2 deletes its stub: the verifier has yet to be sent its files as they are now.
				rmSync(join(folder("worker-2"), "count.py"));
				expect(await refusal()).toContain(
					"@verifier cannot check all the files yet: @worker-2 has not sent it a copy of its own as they are now",
				);
				const tests = await send("worker-2");
				// And the sign-off was for other files.
				expect(await refusal()).toContain("Files in the workers' folders changed after @verifier's sign-off");
				// A sign-off on its "fixed" copy is not one on worker-1's file.
				memberPost(c, "verifier", { text: "Checked again. @coordinator signed off.", kind: "result" });
				expect(await refusal()).toContain(
					"@verifier did not check the workers' files as they are: count.py (@worker-1's) is not the same in its folder.",
				);
				// Review of #26: it runs the checks, then copies the workers' files in, in one command. They were
				// not there when the checks ran, so the sign-off does not count, though its folder now matches.
				const copiedAfter = await verify([
					{
						tool: "bash",
						args: { command: `rm -f count.py; cat count.py; cp -r ${its}/. . && cp -r ${tests}/. .` },
					},
				]);
				expect(copiedAfter).toContain(
					"This sign-off does not count: the workers' files were not all in your folder, unchanged, both before your last command started and after it ended",
				);
				expect(await refusal()).toContain(
					"were not all in its folder, unchanged, both before its last command started",
				);
				// Its last command ran on the workers' files as they are: the sign-off counts, and notes it writes
				// afterwards in its own folder do not change that.
				const ok = await verify([
					{ tool: "bash", args: { command: "cat count.py test_count.py" } },
					{ tool: "write", args: { path: "notes.txt", content: "all good\n" } },
				]);
				expect(ok).not.toContain("does not count");
				expect(await c.finishCheck(0)).toEqual([]);
				// Making a file executable changes it: a script that runs or not is not the same file.
				chmodSync(join(folder("worker-1"), "count.py"), 0o755);
				expect(await refusal()).toContain("@worker-1 has not sent it a copy of its own as they are now");
				const script = await send("worker-1");
				expect(await refusal()).toContain("Files in the workers' folders changed after @verifier's sign-off");
				// A copy over its own keeps its own mode (0644): not worker-1's file.
				const mode = await verify([{ tool: "bash", args: { command: `cp ${script}/count.py . && cat count.py` } }]);
				expect(mode).toContain("count.py (@worker-1's) is not the same in its folder");
				const exec = await verify([
					{ tool: "bash", args: { command: "chmod +x count.py" } },
					{ tool: "bash", args: { command: "./count.py; cat test_count.py" } },
				]);
				expect(exec).not.toContain("does not count");
				expect(await c.finishCheck(0)).toEqual([]);
				// Taking only the owner's execute bit away (0655: the owner gets EACCES) changes the file too.
				chmodSync(join(folder("worker-1"), "count.py"), 0o655);
				expect((await c.finishCheck(0)).join("\n")).toContain("@worker-1 has not sent it a copy of its own");
				await send("worker-1");
				expect((await c.finishCheck(0)).join("\n")).toContain(
					"Files in the workers' folders changed after @verifier's sign-off",
				);
				chmodSync(join(folder("worker-1"), "count.py"), 0o755);
				// Running the code again writes caches in the workers' folders: that changes nothing.
				writeFileSync(join(folder("worker-1"), "__pycache__", "count.cpython-312.pyc"), "y");
				expect(((await c.finish("Done")) as RunResults).outcome).toBe("done");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 120_000);

		describe("a run where everyone stopped after a refused swarm_finish", () => {
			const results = (c: SwarmController) => JSON.parse(readFileSync(join(c.board.dir, "results.json"), "utf8"));
			/** nogit trials 1 and 4: the finish was refused, then every member was parked. */
			async function stuckRun(
				verifierOnWake: (r: Parameters<Script>[0]) => ReturnType<Script> | undefined,
				policy: Partial<SwarmPolicy> = {},
				clock?: () => number,
				userThere = false,
			) {
				const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
				const notices: string[] = [];
				const mentions: BoardEntry[] = [];
				const c = controller(cwd, policy, mentions, undefined, undefined, {
					finishGraceMs: 300,
					plan: folderTeam(),
					onNotice: (m) => notices.push(m),
					userThere,
					...(clock ? { clock } : {}),
				});
				hook = (r) => {
					if (r.member === "verifier" && JSON.stringify(r.messages).includes("the run is stuck until you act")) {
						const h = verifierOnWake(r);
						if (h) return h;
					}
					return r.member === "coordinator" ? undefined : idle(r);
				};
				await c.start();
				await until(() => everyoneParked(c), 30_000, "park");
				const folder = (id: string) => join(c.runDir, "folders", id);
				writeFileSync(join(folder("worker-1"), "count.py"), "real\n");
				writeFileSync(join(folder("worker-2"), "test_count.py"), "tests\n");
				const { wakes: before } = c.snapshot().members.find((m) => m.id === "verifier")!;
				for (const id of ["worker-1", "worker-2"]) await sendCopy(c, id, "verifier");
				await until(
					() => c.snapshot().members.find((m) => m.id === "verifier")!.wakes > before && everyoneParked(c),
					30_000,
					"the copies to be read",
				);
				// The verifier signs off on files that it never took.
				memberPost(c, "verifier", { text: "All pass. @coordinator signed off.", kind: "result" });
				c.setSessionBusy(true);
				const first = (await c.finish("Done")) as FinishRefusal;
				expect(first.refused).toContain("@verifier did not check the workers' files as they are");
				expect(((await c.finish("Done")) as FinishRefusal).endTurn).toBe(true);
				const wakes = c.snapshot().members.find((m) => m.id === "verifier")!.wakes;
				// The coordinator's turn ends, and nothing else is pending.
				c.setSessionBusy(false);
				return { c, notices, mentions, wakes };
			}
			/** Wait for `cond`, running the monitor's round (as its timer does every 30 s) meanwhile. */
			async function monitored(c: SwarmController, cond: () => boolean, what: string) {
				await until(
					() => {
						c.runMonitor();
						return cond();
					},
					30_000,
					what,
				);
			}

			it("wakes the member who can unblock it with the refusal's reason, then stops when that changes nothing", async () => {
				const { c, notices, wakes } = await stuckRun(() => undefined);
				try {
					await monitored(c, () => c.snapshot().phase === "stopped", "the run to stop");
					const wake = c.board.entries.find((e) => e.from === "system" && e.to.includes("verifier"));
					expect(wake?.text).toMatch(
						/^@verifier swarm_finish was refused, and every member has stopped, so the run is stuck until you act\. It lacked:\n- verifier's sign-off \(#\d+\) does not count: verifier did not check the workers' files as they are: count\.py \(worker-1's\), test_count\.py \(worker-2's\) are not in its folder\./,
					);
					// It wakes the verifier alone, once; the explanation at the end, which names it, wakes no one.
					expect(wake?.to).toEqual(["verifier"]);
					expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(wakes + 1);
					expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(1);
					const why =
						"swarm_finish was refused, then every member stopped with nothing left to wake them, and waking @verifier with the reason changed nothing that lets it finish";
					expect(notices.at(-1)).toContain(`The swarm stopped because it cannot go on: ${why}.`);
					expect(notices.at(-1)).toContain("Still missing for a finish:\n- @verifier's sign-off");
					expect(results(c).cannotGoOn.reason).toBe(why);
					expect(results(c).outcome).toBe("stopped");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);

			it("waits for the user when they are there, tells them once in each turn, and presses nobody meanwhile", async () => {
				const { c, notices, wakes } = await stuckRun(() => undefined, {}, undefined, true);
				const rounds = async () => {
					for (let i = 0; i < 3; i++) {
						c.runMonitor();
						await sleep(150);
					}
				};
				try {
					await monitored(c, () => notices.length > 0, "the user to be told");
					expect(notices).toEqual([
						expect.stringMatching(
							/^Nobody is at work, and the run waits for you\.\n\nStill missing:\n- @verifier's sign-off [\s\S]*\n\nSay here what is to be done, and the run goes on\. Or end it with \/swarm stop\.$/,
						),
					]);
					const said = c.board.entries.length;
					await rounds();
					// What the user says starts a turn of the coordinator's, and nothing comes of it.
					c.setSessionBusy(true);
					await rounds();
					expect(notices).toHaveLength(1);
					c.setSessionBusy(false);
					await rounds();
					expect(notices).toHaveLength(2);
					expect(c.board.entries).toHaveLength(said);
					expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(wakes + 1);
					expect(c.snapshot().phase).toBe("running");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);

			it("with keepGoing, recovers the refusal rather than nudging the coordinator to keep going", async () => {
				// Review of #26: the keep-going nudge ran first each round and kept the coordinator busy, so
				// recovery never ran. Each monitor round here is a minute later, long enough for a nudge.
				let skew = 0;
				const { c, notices } = await stuckRun(
					() => undefined,
					{ keepGoing: true },
					() => Date.now() + skew,
				);
				try {
					await monitored(
						c,
						() => {
							skew += 61_000;
							return c.snapshot().phase === "stopped";
						},
						"the run to stop",
					);
					const nudges = c.board.entries.filter(
						(e) => e.from === "system" && e.to.includes("coordinator") && e.text.startsWith("There is still time left"),
					);
					expect(nudges).toEqual([]);
					expect(c.board.entries.some((e) => e.from === "system" && e.to.includes("verifier"))).toBe(true);
					expect(notices.at(-1)).toContain("waking @verifier with the reason changed nothing");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);

			it(`wakes the coordinator once members have acted, and stops after ${STUCK_WAKES} wakes`, async () => {
				// The verifier copies the files and tells a worker, but not the coordinator.
				const { c, notices, mentions } = await stuckRun((r) => {
					const from = copiesSent(r);
					if (r.step === 1)
						return {
							tool: "bash",
							args: { command: `cp -r ${from["worker-1"]}/. . && cp -r ${from["worker-2"]}/. .` },
						};
					if (r.step === 2 && !JSON.stringify(r.messages).includes("copied your files"))
						return { tool: "post_message", args: { text: "@worker-1 copied your files" } };
					return undefined;
				});
				try {
					await monitored(
						c,
						() =>
							mentions.some((e) => e.from === "system" && e.text.startsWith("@coordinator every member has stopped")),
						"the coordinator's wake",
					);
					expect(mentions.find((e) => e.from === "system")?.text).toContain(
						"Members have posted or changed files since. If the verifier has now signed off on the latest work, call swarm_finish",
					);
					// Its turn ends with no finish: nothing is left to wake anyone, so the run stops.
					await monitored(c, () => c.snapshot().phase === "stopped", "the run to stop");
					expect(notices.at(-1)).toContain("waking @verifier, then @coordinator with the reason changed nothing");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);
		});
	});

	it("a folder plan in a repository with no commits makes no branch", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-unborn-"));
		execFileSync("git", ["init", "-q"], { cwd });
		const c = controller(cwd, {}, [], undefined, undefined, { plan: folderPlan() });
		try {
			await c.start();
			expect(c.board.entries.find((e) => e.text.startsWith("started"))?.text).toContain(
				"no git repo: members work in their own subfolders",
			);
			expect(existsSync(join(c.runDir, "folders", "worker-1"))).toBe(true);
			expect(() => execFileSync("git", ["rev-parse", "--verify", "-q", c.branch], { cwd, stdio: "pipe" })).toThrow();
		} finally {
			await c.stop();
		}
	}, 90_000);

	describe("in a repository with no commits", () => {
		const git = (cwd: string, ...a: string[]) =>
			execFileSync("git", a, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
		const fresh = (files: Record<string, string> = {}) => {
			const cwd = mkdtempSync(join(tmpdir(), "swarm-unborn-"));
			git(cwd, "init", "-q");
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(join(cwd, path, ".."), { recursive: true });
				writeFileSync(join(cwd, path), text);
			}
			return cwd;
		};
		const refs = (cwd: string) => git(cwd, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);

		it("members get worktrees of the files, without ignored ones, and HEAD and the index stay as they were", async () => {
			const cwd = fresh({
				".gitignore": "secret.env\n",
				"secret.env": "x\n",
				"staged.txt": "s\n",
				"src/loose.txt": "l\n",
			});
			git(cwd, "add", "staged.txt");
			const index = readFileSync(join(cwd, ".git", "index"));
			const c = controller(cwd);
			try {
				await c.start();
				expect(c.board.entries.find((e) => e.text.startsWith("started"))?.text).toContain(
					`worktrees swarm/${c.runId}/worker-1`,
				);
				for (const m of ["worker-1", "verifier"]) {
					const wt = join(c.runDir, "worktrees", m);
					expect(readFileSync(join(wt, "staged.txt"), "utf8")).toBe("s\n");
					expect(readFileSync(join(wt, "src", "loose.txt"), "utf8")).toBe("l\n");
					expect(existsSync(join(wt, ".gitignore"))).toBe(true);
					expect(existsSync(join(wt, "secret.env"))).toBe(false);
					expect(existsSync(join(wt, ".pi"))).toBe(false);
				}
				expect(git(join(c.runDir, "worktrees", "worker-1"), "rev-parse", "HEAD")).toBe(git(cwd, "rev-parse", c.branch));
				expect(() => git(cwd, "rev-parse", "--verify", "-q", "HEAD")).toThrow();
				expect(git(cwd, "symbolic-ref", "HEAD")).toMatch(/^refs\/heads\/(main|master)$/);
				expect(readFileSync(join(cwd, ".git", "index")).equals(index)).toBe(true);
				expect(refs(cwd).every((r) => r.startsWith(`refs/heads/swarm/${c.runId}/`))).toBe(true);
				expect(refs(cwd)).toContain(`refs/heads/${c.branch}`);
			} finally {
				await c.stop();
			}
		}, 90_000);

		it("with no files, the base is an empty commit and the user's repository gets no index", async () => {
			const cwd = fresh();
			const c = controller(cwd);
			try {
				await c.start();
				expect(git(cwd, "rev-parse", `${c.branch}^{tree}`)).toBe(git(cwd, "hash-object", "-t", "tree", "/dev/null"));
				expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(true);
				expect(existsSync(join(cwd, ".git", "index"))).toBe(false);
				expect(() => git(cwd, "rev-parse", "--verify", "-q", "HEAD")).toThrow();
			} finally {
				await c.stop();
			}
		}, 90_000);

		/**
		 * Run with no global or system git config, and no identity from the environment. The global
		 * config only sets user.useConfigOnly, so git never guesses an identity from the host name.
		 */
		const noIdentity = async (body: () => Promise<void>) => {
			const saved = { ...process.env };
			const global = join(mkdtempSync(join(tmpdir(), "swarm-gitconfig-")), "config");
			writeFileSync(global, "[user]\n\tuseConfigOnly = true\n");
			Object.assign(process.env, { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1" });
			for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"])
				delete process.env[k];
			try {
				await body();
			} finally {
				process.env = saved;
			}
		};
		const idents = (cwd: string, ref: string) => git(cwd, "log", "-1", "--format=%an <%ae> / %cn <%ce>", ref);

		it("with no identity git can resolve, the base commit is by swarmfs", async () => {
			await noIdentity(async () => {
				const cwd = fresh({ "a.txt": "a\n" });
				const c = controller(cwd);
				try {
					expect(() => git(cwd, "var", "GIT_AUTHOR_IDENT")).toThrow();
					await c.start();
					expect(idents(cwd, c.branch)).toBe("swarmfs <swarmfs@localhost> / swarmfs <swarmfs@localhost>");
					expect(existsSync(join(c.runDir, "worktrees", "worker-1", "a.txt"))).toBe(true);
					expect(() => git(cwd, "config", "user.name")).toThrow();
				} finally {
					await c.stop();
				}
			});
		}, 90_000);

		it("author and committer come from author.* and committer.* when only those are set", async () => {
			await noIdentity(async () => {
				const cwd = fresh({ "a.txt": "a\n" });
				git(cwd, "config", "author.name", "Ann");
				git(cwd, "config", "author.email", "ann@example.com");
				const c = controller(cwd);
				try {
					await c.start();
					// The committer is not configured, so only that role falls back.
					expect(idents(cwd, c.branch)).toBe("Ann <ann@example.com> / swarmfs <swarmfs@localhost>");
				} finally {
					await c.stop();
				}
				git(cwd, "config", "committer.name", "Cy");
				git(cwd, "config", "committer.email", "cy@example.com");
				const config = readFileSync(join(cwd, ".git", "config"));
				const d = controller(cwd);
				try {
					await d.start();
					expect(idents(cwd, d.branch)).toBe("Ann <ann@example.com> / Cy <cy@example.com>");
					expect(readFileSync(join(cwd, ".git", "config")).equals(config)).toBe(true);
				} finally {
					await d.stop();
				}
			});
		}, 90_000);

		it("a plan with a shared checkout is refused before anything is made", async () => {
			const cwd = fresh({ "a.txt": "a\n" });
			const p = plan();
			const shared = {
				...p,
				members: p.members.map((m) => (m.role === "worker" ? { ...m, workspace: { kind: "shared" as const } } : m)),
			};
			const c = controller(cwd, {}, [], undefined, undefined, { plan: shared });
			try {
				await expect(c.start()).rejects.toThrow(/A shared checkout needs a commit/);
				expect(refs(cwd)).toEqual([]);
			} finally {
				await c.stop();
			}
		}, 90_000);
	});

	describe("a run that cannot go on ends instead of looping", () => {
		// What a parked member does when woken: read the board and park again, without signing off.
		const idle = (r: Parameters<Script>[0]) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		const allParked = (c: SwarmController) => parked(c, "worker-1") && parked(c, "verifier");
		const results = (c: SwarmController) => JSON.parse(readFileSync(join(c.board.dir, "results.json"), "utf8"));

		it("the budget holds the verifier: the coordinator's next post ends the run and says why", async () => {
			// The real run: a commit landed with no sign-off on it, the budget then held the verifier's
			// wakes, and the coordinator, mid-turn, kept posting to it.
			const cwd = repo();
			const session = { costUsd: 0 };
			const notices: string[] = [];
			const c = controller(cwd, { budgetUsd: 1 }, [], undefined, () => ({ ...ZERO_USAGE, costUsd: session.costUsd }), {
				finishGraceMs: 300,
				onNotice: (m) => notices.push(m),
			});
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				const head = land(c, cwd, false);
				c.setSessionBusy(true);
				const first = (await c.finish("Verified")) as FinishRefusal;
				expect(first.refused).toMatch(/^swarm_finish refused: the work is not done yet/);
				expect(c.snapshot().phase).toBe("running");
				// The coordinator's turn has used up the budget.
				session.costUsd = 0.999;
				const wakes = c.snapshot().members.find((m) => m.id === "verifier")!.wakes;
				c.post({ text: `@verifier please sign off on ${head.slice(0, 7)}` });
				const after = await c.afterSessionPost();
				expect(after?.endTurn).toBe(true);
				const note = after!.note;
				expect(note).toContain("The swarm stopped because it cannot go on: the budget is spent ($");
				expect(note).toContain(
					`- @verifier has not signed off on the last commit of \`${c.branch}\` (${head.slice(0, 7)})`,
				);
				expect(note).toMatch(/Spent \$\d+\.\d{3} of the \$1\.00 budget \(\$\d+\.\d{3} left\)\./);
				expect(note).toContain(`the team branch \`${c.branch}\` (at ${head.slice(0, 7)})`);
				expect(note).toContain("raise budgetUsd in .pi/swarm.json and start a new run");
				expect(note).toContain("Tell the user this in plain words, then end your turn.");
				expect(c.snapshot().phase).toBe("stopped");
				expect(results(c)).toMatchObject({ outcome: "stopped" });
				expect(results(c).summary).toMatch(/^Stopped: the budget is spent/);
				// results.json keeps the whole explanation, and what was missing, for later.
				expect(results(c).cannotGoOn).toEqual({
					reason: expect.stringMatching(/^the budget is spent/),
					missing: [expect.stringContaining(`@verifier has not signed off on the last commit of \`${c.branch}\``)],
					spentUsd: expect.any(Number),
					budgetUsd: 1,
					explanation: note.split("\n\nTell the user")[0],
				});
				// The user is told directly, and the board says the same.
				expect(notices.at(-1)).toBe(note.split("\n\nTell the user")[0]);
				expect(c.board.entries.some((e) => e.from === "system" && e.text.startsWith("The swarm stopped"))).toBe(true);
				// Nobody was woken, and a further post or finish gets the same answer.
				expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(wakes);
				expect((await c.afterSessionPost())?.note).toBe(note);
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it("a refused swarm_finish ends the run when no member can be woken, and so does the coordinator's turn ending", async () => {
			for (const how of ["finish", "turn end"] as const) {
				const cwd = repo();
				const session = { costUsd: 0 };
				const notices: string[] = [];
				const c = controller(
					cwd,
					{ budgetUsd: 1 },
					[],
					undefined,
					() => ({ ...ZERO_USAGE, costUsd: session.costUsd }),
					{
						finishGraceMs: 300,
						onNotice: (m) => notices.push(m),
					},
				);
				hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
				try {
					await c.start();
					await until(() => allParked(c), 30_000, "members parked");
					land(c, cwd, false);
					c.setSessionBusy(true);
					session.costUsd = 0.999;
					if (how === "finish") {
						const r = (await c.finish("Verified")) as FinishRefusal;
						expect(r.endTurn).toBe(true);
						expect(r.refused).toContain("The swarm stopped because it cannot go on: the budget is spent");
					} else {
						c.setSessionBusy(false);
						await until(() => c.snapshot().phase === "stopped", 10_000, "stopped");
					}
					expect(notices.at(-1)).toContain("Still missing for a finish:");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}
		}, 120_000);

		it("swarm_finish refused three times with nothing new from members ends the run", async () => {
			const cwd = repo();
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				land(c, cwd, false);
				// One refusal per coordinator turn, as when keep-going nudges wake it. Each turn begins before
				// the last one is reported over, so the run is never idle and no stuck wake is sent.
				const refuse = async () => {
					c.setSessionBusy(true);
					return (await c.finish("Verified")) as FinishRefusal;
				};
				expect((await refuse()).endTurn).toBeUndefined();
				expect((await refuse()).endTurn).toBeUndefined();
				// A member's post is progress: the count starts again.
				memberPost(c, "verifier", { text: "@coordinator still checking" });
				expect((await refuse()).endTurn).toBeUndefined();
				expect((await refuse()).endTurn).toBeUndefined();
				expect(c.snapshot().phase).toBe("running");
				const last = await refuse();
				expect(last.endTurn).toBe(true);
				expect(last.refused).toContain(
					"The swarm stopped because it cannot go on: swarm_finish was refused 3 times in a row, and no member posted or landed anything in between.",
				);
				expect(last.refused).toContain("check the work yourself (run its tests and the program) before you merge it");
				expect(last.refused).not.toContain("budget");
				expect(c.snapshot().phase).toBe("stopped");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 60_000);

		it("swarm_finish refused as often waits for the user who is there", async () => {
			const notices: string[] = [];
			const c = controller(repo(), {}, [], undefined, undefined, {
				finishGraceMs: 300,
				userThere: true,
				onNotice: (m) => notices.push(m),
			});
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			const refuse = async () => {
				c.setSessionBusy(true);
				return (await c.finish("Verified")) as FinishRefusal;
			};
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				for (let i = 0; i < 2; i++) expect((await refuse()).endTurn).toBeUndefined();
				expect(notices).toEqual([]);
				const last = await refuse();
				expect(last).toMatchObject({ endTurn: true, refused: expect.stringMatching(/^swarm_finish refused again: /) });
				expect(notices).toEqual([
					expect.stringMatching(
						/^The run does not get on: swarm_finish was refused 3 times in a row, .*\n\nStill missing:/,
					),
				]);
				expect(c.snapshot().phase).toBe("running");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it(`the coordinator's ${SESSION_POSTS_PER_TURN}th post in a turn with no reply ends its turn`, async () => {
			const cwd = repo();
			const c = controller(cwd, { maxActiveTurns: 1 });
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				c.setSessionBusy(true);
				const post = async (text: string) => {
					c.post({ text });
					return c.afterSessionPost();
				};
				for (let i = 1; i < SESSION_POSTS_PER_TURN; i++) expect(await post(`Waiting... ${i}`)).toBeUndefined();
				// A member's post starts the count again.
				memberPost(c, "worker-1", { text: "@coordinator on it" });
				for (let i = 1; i < SESSION_POSTS_PER_TURN; i++) expect(await post(`@verifier sign off ${i}`)).toBeUndefined();
				const last = await post("@verifier please sign off now");
				expect(last).toEqual({
					note: `That is ${SESSION_POSTS_PER_TURN} posts in this turn with no reply from a member: members read them only once your turn ends, and their replies wake you then. Your turn ends here.`,
					endTurn: true,
				});
				// The run goes on; a new turn starts a new count.
				expect(c.snapshot().phase).toBe("running");
				c.setSessionBusy(false);
				c.setSessionBusy(true);
				expect(await post("one more")).toBeUndefined();
				// Posts the board refused count too, and the note says so.
				for (let i = 2; i < SESSION_POSTS_PER_TURN; i++)
					expect(await c.afterSessionPost("Post not sent: wait 3s")).toBeUndefined();
				expect((await c.afterSessionPost("Post not sent: wait 3s"))?.note).toContain(
					`That is ${SESSION_POSTS_PER_TURN} posts in this turn (${SESSION_POSTS_PER_TURN - 1} of them refused by the board)`,
				);
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);
	});

	it("posts for the coordinator that arrive in the turn that finishes the run are never delivered", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		// The coordinator's admitted turn stays open: it is the turn that calls swarm_finish.
		const c = controller(cwd, {}, mentions, () => {}, undefined, { finishGraceMs: 300 });
		try {
			await c.start();
			await until(
				() =>
					c
						.snapshot()
						.members.filter((m) => m.id !== "coordinator")
						.every((m) => m.state !== "working" && m.state !== "tool"),
				30_000,
				"park",
			);
			land(c, cwd);
			const n = mentions.length;
			c.setSessionBusy(true);
			memberPost(c, "worker-1", { text: "@coordinator one more thing" });
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
			c.setSessionBusy(false);
			await sleep(300);
			expect(mentions.slice(n).map((e) => e.text)).toEqual([]);
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("a stop while swarm_finish waits for turns to settle wins, and the finish posts nothing", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 5_000 });
		hook = (r) => {
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "bash", args: { command: "sleep 3" } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 30_000, "bash");
			const finishing = c.finish("All done");
			await sleep(300);
			const stopped = await c.stop("user stop");
			const r = (await finishing) as FinishRefusal;
			expect(stopped.outcome).toBe("stopped");
			expect(r.refused).toMatch(/The run ended while swarm_finish was checking it/);
			expect(c.board.entries.some((e) => e.from === "coordinator" && e.kind === "result")).toBe(false);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);
});

describe("turns cut short, with real Pi children", () => {
	// Pi's own retry: one more try, at once, so a failed turn is two requests and takes milliseconds.
	let settings = "";
	let before: string | undefined;
	beforeAll(() => {
		settings = join(home, ".pi", "agent", "settings.json");
		before = existsSync(settings) ? readFileSync(settings, "utf8") : undefined;
		writeFileSync(settings, JSON.stringify({ retry: { maxRetries: 1, baseDelayMs: 1 } }));
	});
	afterAll(() => {
		if (before === undefined) rmSync(settings, { force: true });
		else writeFileSync(settings, before);
	});

	const UNAVAILABLE = { fail: 503, message: "Service temporarily unavailable" };
	const ERROR_503 = '503: {"message":"Service temporarily unavailable","type":"stub_error","code":503}';
	/** The verifier reads the board and parks; worker-1 gets `worker` (the default script when undefined). */
	const only = (worker: (r: Parameters<Script>[0]) => ReturnType<Script> | undefined) => (r: Parameters<Script>[0]) => {
		if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		return r.member === "worker-1" ? worker(r) : undefined;
	};
	const workerView = (c: SwarmController) => c.snapshot().members.find((m) => m.id === "worker-1")!;
	const system = (c: SwarmController, re: RegExp) =>
		c.board.entries.filter((e) => e.from === "system" && re.test(e.text)).map((e) => e.text);
	const clockless = (texts: string[]) => texts.map((t) => t.replace(/at \d\d:\d\d:\d\d/, "at hh:mm:ss"));

	it("resumes a member's failed turn in its session after growing waits, and the member finishes", async () => {
		const cwd = repo();
		const from = stub.count("worker-1");
		const mine = () => stub.requests.filter((r) => r.member === "worker-1").slice(from);
		// The turn and its first resume fail (each a request and Pi's retry); the second resume gets through.
		hook = only((r) => {
			if (mine().length <= 4) return UNAVAILABLE;
			if (r.step === 0) return { tool: "read_board" };
			if (r.step === 1) return { tool: "post_message", args: { text: "Reader done, @verifier", kind: "result" } };
			return { tool: "swarm_wait" };
		});
		const notices: string[] = [];
		const c = controller(cwd, { resumeDelaysS: [0.1, 0.2, 0.4, 0.8] }, [], undefined, undefined, {
			onNotice: (t) => notices.push(t),
		});
		const activities = new Set<string>();
		c.subscribe(() => activities.add(workerView(c).activity));
		try {
			await c.start();
			await until(() => c.board.entries.some((e) => e.from === "worker-1"), 30_000, "worker-1's post");
			await until(() => parked(c, "worker-1"), 20_000, "worker-1 parked");
			const failed = system(c, /^worker-1's turn failed/);
			expect(clockless(failed)).toEqual([
				"worker-1's turn failed on a model API error (503 Service temporarily unavailable). swarmfs resumes it in 100 ms, at hh:mm:ss (resume 1 of 4).",
				"worker-1's turn failed on a model API error (503 Service temporarily unavailable). swarmfs resumes it in 200 ms, at hh:mm:ss (resume 2 of 4).",
			]);
			// On the screen too, and in the member's row while it waits; the posts wake no one.
			expect(notices).toEqual(failed);
			expect(c.board.entries.filter((e) => failed.includes(e.text)).every((e) => !e.to.length)).toBe(true);
			expect([...activities]).toContain("API error · Pi retries (1 of 1)");
			expect([...activities].some((a) => /^API error · resumes at \d\d:\d\d:\d\d \(2 of 4\)$/.test(a))).toBe(true);
			// Each resume is a new prompt in the same session: the first wake is still in its context.
			const resumed = mine().filter((r) => r.lastUser.includes("Your last turn stopped early"));
			expect(resumed.length).toBe(5);
			expect(resumed[0]!.lastUser).toContain(
				"the model's API failed (503 Service temporarily unavailable). This resumes it: carry on from where you stopped.",
			);
			expect(JSON.stringify(resumed.at(-1)!.messages)).toContain("New posts for you on the swarm board: #");
			// The two failed turns count as errors; the turn that got through clears the rest.
			expect(workerView(c)).toMatchObject({ wakes: 3, toolErrors: 2, state: "waiting" });
			// Its task went on all the while: a turn that waits to resume is not over.
			expect(await statesOf(c, "worker-1")).toEqual(["submitted", "working", "completed"]);
			await until(() => c.idle(), 20_000, "everyone idle");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("does not resume a turn whose key the API refused, and tells the user and the coordinator once", async () => {
		const cwd = repo();
		const from = stub.count("worker-1");
		hook = only(() => ({ fail: 401, message: "Invalid API key" }));
		const mentions: BoardEntry[] = [];
		const notices: string[] = [];
		const c = controller(cwd, { resumeDelaysS: [0.05, 0.05] }, mentions, undefined, undefined, {
			onNotice: (t) => notices.push(t),
		});
		try {
			await c.start();
			await until(() => workerView(c).state === "stopped", 30_000, "worker-1 stopped");
			const stopped = system(c, /^worker-1 is stopped/);
			expect(stopped).toEqual([
				"worker-1 is stopped: its turn failed on a model API error (401 Invalid API key), and swarmfs does not resume it: the API refused the key, and waiting will not change that. A post that mentions worker-1 gives it one more try, in the same session.",
			]);
			expect(notices).toEqual(stopped);
			await until(() => mentions.some((e) => e.text === stopped[0]), 10_000, "the coordinator told");
			expect(workerView(c).activity).toBe("API error, not resumed: 401 Invalid API key");
			expect(await shellRead(c, `tasks/${taskOf(c, "worker-1")}/status`)).toMatch(
				/ state=input-required .* why="@worker-1's turn ended with no result and no refusal \(API error, not resumed: 401 Invalid API key\): a post that names it wakes it"\n$/,
			);
			await sleep(400);
			// Pi does not retry a 401, and neither does swarmfs; the monitor leaves it alone too.
			expect(stub.count("worker-1") - from).toBe(1);
			expect(system(c, /resumes it in/)).toEqual([]);
			await until(() => c.idle(), 20_000, "everyone idle");
			// A mention still wakes it for one more try, which the board is not told about again.
			c.post({ text: "@worker-1 the key is fixed, try again" });
			await until(() => workerView(c).wakes === 2 && workerView(c).state === "stopped", 20_000, "stopped again");
			await sleep(300);
			expect(stub.count("worker-1") - from).toBe(2);
			expect(system(c, /^worker-1 is stopped/)).toEqual(stopped);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("stops resuming after the last wait, and says why", async () => {
		const cwd = repo();
		const from = stub.count("worker-1");
		// The connection is cut on every request.
		hook = only(() => ({ cut: true }));
		const c = controller(cwd, { resumeDelaysS: [0.05, 0.1] });
		try {
			await c.start();
			await until(() => workerView(c).state === "stopped", 30_000, "worker-1 stopped");
			expect(system(c, /^worker-1's turn failed/)).toHaveLength(2);
			expect(system(c, /^worker-1 is stopped/)).toEqual([
				expect.stringMatching(
					/^worker-1 is stopped: its turn failed on a model API error \(.+\), and swarmfs does not resume it: it failed again after 2 resumes\. A post that mentions worker-1 gives it one more try, in the same session\.$/,
				),
			]);
			// The turn, then two resumes: each a request and Pi's retry. Then nothing more.
			expect(stub.count("worker-1") - from).toBe(6);
			await sleep(400);
			expect(stub.count("worker-1") - from).toBe(6);
			expect(workerView(c)).toMatchObject({ wakes: 3, toolErrors: 3 });
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("does not count an error Pi's own retry got past, nor resume the turn", async () => {
		const cwd = repo();
		const from = stub.count("worker-1");
		const mine = () => stub.requests.filter((r) => r.member === "worker-1").slice(from);
		// Only the first request fails; Pi's retry gets the default script's reply.
		hook = only(() => (mine().length === 1 ? UNAVAILABLE : undefined));
		const c = controller(cwd);
		const activities = new Set<string>();
		c.subscribe(() => activities.add(workerView(c).activity));
		try {
			await c.start();
			await until(() => c.board.entries.some((e) => e.from === "worker-1"), 30_000, "worker-1's post");
			await until(() => parked(c, "worker-1"), 20_000, "worker-1 parked");
			// The failed request, Pi's retry (read_board), the post, the wait.
			expect(mine()).toHaveLength(4);
			expect([...activities]).toContain("API error · Pi retries (1 of 1)");
			expect([...activities].filter((a) => a.startsWith("error:"))).toEqual([]);
			expect(workerView(c)).toMatchObject({ toolErrors: 0, wakes: 1 });
			expect(system(c, /model API error/)).toEqual([]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("never schedules a resume past the run's time limit", async () => {
		const cwd = repo();
		hook = only(() => UNAVAILABLE);
		const c = controller(cwd, { timeLimitMinutes: 1, resumeDelaysS: [0.05, 120] });
		try {
			await c.start();
			await until(() => workerView(c).state === "stopped", 30_000, "worker-1 stopped");
			expect(system(c, /^worker-1's turn failed/)).toHaveLength(1);
			expect(system(c, /^worker-1 is stopped/)).toEqual([
				"worker-1 is stopped: its turn failed on a model API error (503 Service temporarily unavailable), and swarmfs does not resume it: the next resume, in 2 min, would come after the run's time is up. A post that mentions worker-1 gives it one more try, in the same session.",
			]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("cancels a pending resume when the run stops", async () => {
		const cwd = repo();
		hook = only(() => UNAVAILABLE);
		// The default waits: the first resume would come in 30 s.
		const c = controller(cwd);
		try {
			await c.start();
			await until(() => system(c, /^worker-1's turn failed/).length === 1, 30_000, "resume scheduled");
			expect(system(c, /^worker-1's turn failed/)[0]).toContain("swarmfs resumes it in 30 s");
			// With everyone else parked, the pending resume alone keeps the run from being idle.
			await until(() => parked(c, "verifier"), 20_000, "verifier parked");
			await sleep(200);
			expect(c.idle()).toBe(false);
			const n = stub.count("worker-1");
			await c.stop();
			expect(c.idle()).toBe(true);
			expect(workerView(c)).toMatchObject({ state: "stopped", activity: "stopped", wakes: 1 });
			await sleep(300);
			expect(stub.count("worker-1")).toBe(n);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("resumes a waiting turn at once when the user nudges the member or posts to it", async () => {
		const cwd = repo();
		let down = true;
		hook = only((r) => {
			if (down) return UNAVAILABLE;
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		});
		// The default waits: by itself, the first resume would come in 30 s and the second in 1 min.
		const c = controller(cwd);
		try {
			await c.start();
			await until(() => system(c, /resume 1 of 4/).length === 1, 30_000, "resume 1 scheduled");
			// A teammate's post waits for the resume.
			memberPost(c, "verifier", { to: ["worker-1"], text: "Anything to check yet?" });
			await sleep(300);
			expect(workerView(c).wakes).toBe(1);
			c.nudge("worker-1");
			await until(() => system(c, /resume 2 of 4/).length === 1, 20_000, "resume 2 scheduled");
			down = false;
			const back = c.board.postSync("user", { text: "@worker-1 the API works again" });
			await until(() => parked(c, "worker-1"), 20_000, "worker-1 parked");
			expect(workerView(c).wakes).toBe(3);
			// One turn, with the note of the resume and every post that came meanwhile.
			const prompt = stub.requests.filter((r) => r.member === "worker-1").at(-1)!.lastUser;
			expect(prompt).toMatch(/^Your last turn stopped early because the model's API failed/);
			expect(prompt).toContain(`#${back.seq}.`);
			await until(() => c.idle(), 20_000, "everyone idle");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("counts a member that waits to resume as still working, and wakes the coordinator once it does not", async () => {
		const cwd = repo();
		hook = only(() => UNAVAILABLE);
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, {}, mentions, undefined, undefined, { finishGraceMs: 0 });
		const ended = () => mentions.some((e) => e.text.startsWith("Every member has ended its turn."));
		try {
			await c.start();
			await until(() => system(c, /resume 1 of 4/).length === 1, 30_000, "resume scheduled");
			await until(() => parked(c, "verifier"), 20_000, "verifier parked");
			const r = await c.finish("all done");
			expect((r as { refused: string }).refused.replace(/at \d\d:\d\d:\d\d/, "at hh:mm:ss")).toContain(
				"- @worker-1 is still working (the model's API cut its turn short, 503 Service temporarily unavailable; it resumes at hh:mm:ss).",
			);
			expect(ended()).toBe(false);
			// The user stops the member: no one is left to wait for, so the coordinator is woken as promised.
			await c.stopMember("worker-1");
			await until(() => ended() && c.idle(), 10_000, "the promised wake");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a refused finish wakes a member that is not resumed any more, even with posts it has not read", async () => {
		const cwd = repo();
		let refused = true;
		hook = only((r) => {
			if (refused) return { fail: 401, message: "Invalid API key" };
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		});
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 0 });
		try {
			await c.start();
			await until(() => workerView(c).state === "stopped" && parked(c, "verifier") && c.idle(), 30_000, "all stopped");
			// It never read its brief, and the monitor does not wake it for that.
			expect(c.board.unreadFor("worker-1").length).toBeGreaterThan(0);
			c.runMonitor();
			await sleep(300);
			expect(workerView(c).wakes).toBe(1);
			refused = false;
			expect(await c.finish("done")).toMatchObject({
				refused: expect.stringContaining("No member has landed a commit"),
			});
			c.runMonitor();
			await until(() => parked(c, "worker-1"), 20_000, "worker-1 woken");
			expect(system(c, /^@worker-1 swarm_finish was refused, and every member has stopped/)).toHaveLength(1);
			expect(c.board.unreadFor("worker-1")).toEqual([]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("starts the waits over for a turn that failed after real progress", async () => {
		const cwd = repo();
		const from = stub.count("worker-1");
		const mine = () => stub.requests.filter((r) => r.member === "worker-1").slice(from);
		// Fails at once; resumed, it gets 5 replies, then fails again; resumed, it parks.
		hook = only(() => {
			const n = mine().length;
			if (n <= 2 || n === 8 || n === 9) return UNAVAILABLE;
			return n <= 7 ? { tool: "read_board" } : { tool: "swarm_wait" };
		});
		// One resume: without the progress in between, the second failure would have none left.
		const c = controller(cwd, { resumeDelaysS: [0.05] });
		try {
			await c.start();
			await until(() => mine().length === 10 && parked(c, "worker-1"), 40_000, "worker-1 parked");
			expect(system(c, /^worker-1's turn failed.*\(resume 1 of 1\)/)).toHaveLength(2);
			expect(system(c, /^worker-1 is stopped/)).toEqual([]);
			// Its task waited for no one in between, though it had read every post when the turn failed.
			expect(await statesOf(c, "worker-1")).toEqual(["submitted", "working", "input-required"]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("gives a turn that fails in the final round a fresh start, within the grace period", async () => {
		const cwd = repo();
		const from = stub.count("worker-1");
		const mine = () => stub.requests.filter((r) => r.member === "worker-1").slice(from);
		// The run's clock: the time limit is at 601 s, and the final round lasts 3 min more.
		let now = 1_000;
		let down = false;
		hook = only((r) => {
			// The first turn runs into the time limit, and the final round's fails as well.
			if (mine().length === 1) now = 600_950;
			if (mine().length <= 4 || down) return UNAVAILABLE;
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		});
		const c = controller(cwd, { timeLimitMinutes: 10, resumeDelaysS: [0.1] }, [], undefined, undefined, {
			monotonic: () => now,
		});
		const stopped = () => system(c, /^worker-1 is stopped.*would come after the run's time is up/);
		try {
			await c.start();
			await until(() => stopped().length === 1, 30_000, "worker-1 stopped");
			expect(system(c, /^worker-1's turn failed/)).toEqual([]);
			now = 601_000;
			c.runMonitor();
			await until(() => mine().length >= 6 && parked(c, "worker-1"), 30_000, "worker-1 resumed");
			expect(system(c, /^worker-1's turn failed.*\(resume 1 of 1\)/)).toHaveLength(1);
			// No resume after the grace period either: the run would be over.
			now = 601_000 + 180_000 - 50;
			down = true;
			memberPost(c, "verifier", { to: ["worker-1"], text: "One more thing" });
			await until(() => stopped().length === 2, 30_000, "worker-1 stopped again");
			await until(() => c.idle(), 20_000, "everyone idle");
			c.runMonitor();
			await until(() => c.results !== undefined, 20_000, "the run's end");
			expect(c.results).toMatchObject({ outcome: "stopped", summary: "Time limit reached" });
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("resumes the coordinator's failed turn with its posts and those that came meanwhile", async () => {
		const cwd = repo();
		hook = only(() => undefined);
		const deliveries: { seqs: number[]; resumed?: string }[] = [];
		let waiting = "";
		const c: SwarmController = controller(
			cwd,
			{ resumeDelaysS: [0.2, 0.2] },
			[],
			(e, o: { triggerTurn: boolean; resumed?: string }) => {
				deliveries.push({ seqs: e.map((x) => x.seq), ...(o.resumed ? { resumed: o.resumed } : {}) });
				const n = deliveries.length;
				// The user's session, turn by turn.
				setTimeout(() => {
					if (n === 1) {
						// A post comes while the turn runs; then the model's API cuts the turn short.
						memberPost(c, "worker-1", { to: ["coordinator"], text: "One more thing for you" });
						c.setSessionBusy(false, ERROR_503);
						waiting = c.snapshot().members.find((m) => m.id === "coordinator")!.activity;
					} else if (n === 3) {
						c.setSessionBusy(false, ERROR_503);
						// The user starts a turn of their own before the resume comes: it takes the resume's place.
						c.setSessionBusy(true);
						c.setSessionBusy(false);
					} else c.setSessionBusy(false);
				}, 0);
			},
		);
		try {
			await c.start();
			// worker-1 hands off to nobody here: the verifier's brief turn only parks. So mention the
			// coordinator as the verifier would.
			await until(() => parked(c, "verifier") && parked(c, "worker-1"), 30_000, "members parked");
			const first = memberPost(c, "verifier", { to: ["coordinator"], text: "Signed off on the latest commit." });
			await until(() => deliveries.length === 2, 20_000, "the resume");
			const meanwhile = c.board.entries.find((e) => e.text === "One more thing for you")!;
			// Nobody is at work, so it gets what worker-1 told the verifier too: it had not read that.
			const handoff = c.board.entries.find((e) => e.from === "worker-1")!;
			expect(handoff.to).toEqual(["verifier"]);
			expect(deliveries[0]).toEqual({ seqs: [handoff.seq, first.seq] });
			expect(waiting).toMatch(/^this session · API error · resumes at \d\d:\d\d:\d\d \(1 of 2\)$/);
			expect(clockless(system(c, /^The coordinator's turn failed/))).toEqual([
				"The coordinator's turn failed on a model API error (503 Service temporarily unavailable). swarmfs resumes it in 200 ms, at hh:mm:ss (resume 1 of 2).",
			]);
			// The failed turn's posts again, with the one that came meanwhile, after the resume's note.
			expect(deliveries[1]).toEqual({
				seqs: [handoff.seq, first.seq, meanwhile.seq],
				resumed:
					"Your last turn stopped early because the model's API failed (503 Service temporarily unavailable). This resumes it: carry on from where you stopped.",
			});
			await until(() => c.idle(), 20_000, "the resumed turn ends");
			// A failed turn whose resume the user's own turn replaced: its post comes after that turn.
			const third = memberPost(c, "verifier", { to: ["coordinator"], text: "A third post." });
			await until(() => deliveries.length === 4, 20_000, "the post given back");
			expect(deliveries.slice(2)).toEqual([{ seqs: [third.seq] }, { seqs: [third.seq] }]);
			await sleep(400);
			expect(deliveries).toHaveLength(4);
			expect(system(c, /^The coordinator's turn failed/)).toHaveLength(2);
			await until(() => c.idle(), 20_000, "everyone idle");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("shows a turn that waits for another to end, and takes neither that nor a slow API for a stall", async () => {
		const MIN = 60_000;
		let wall = Date.now();
		// The API's queue: each answer waits in it until the test lets it through.
		const queue = () => {
			let through!: () => void;
			const after = new Promise<void>((r) => {
				through = r;
			});
			return { after, through };
		};
		const [failure, answer] = [queue(), queue()];
		const cwd = repo();
		const go = join(cwd, "go");
		const from = stub.count("worker-1");
		hook = (r) => {
			// One turn at a time: worker-1's fails, and its resume is due while the verifier's is at work.
			if (r.member === "worker-1")
				return stub.count("worker-1") - from <= 2 ? { ...UNAVAILABLE, after: failure.after } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.step > 0) return { tool: "swarm_wait" };
			return { tool: "bash", args: { command: `until [ -e ${go} ]; do sleep 0.1; done` }, after: answer.after };
		};
		const asks = stub.count("verifier");
		const c = controller(cwd, { maxActiveTurns: 1, resumeDelaysS: [0.1] }, [], undefined, undefined, {
			clock: () => wall,
		});
		const view = (id: string) => c.snapshot().members.find((m) => m.id === id)!;
		const alerts = () => c.board.entries.filter((e) => e.kind === "alert").map((e) => e.text);
		const env = { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
		try {
			await c.start();
			await until(() => stub.count("worker-1") === from + 1, 20_000, "worker-1's request");
			// The verifier has not read its brief: its turn starts once worker-1's ends.
			expect(view("verifier")).toMatchObject({ state: "waiting", activity: "woken · starts when another turn ends" });
			wall += 3 * MIN;
			c.runMonitor();
			expect(alerts()).toEqual([]);
			failure.through();
			const due = "API error · resumes when another turn ends (1 of 1)";
			await until(() => view("worker-1").activity === due, 30_000, "worker-1's resume to be due");
			await until(() => stub.count("verifier") === asks + 1, 20_000, "the verifier's request");
			const files = new BoardFiles(c.addr, "worker-1", signerOf("worker-1", env));
			await files.post({ to: ["verifier"], text: "Please check reader.py", kind: "message" });
			files.close();
			// The verifier's answer stands in the API's queue, and worker-1's turn in swarmfs's.
			wall += 9 * MIN;
			c.runMonitor();
			expect(alerts()).toEqual([]);
			answer.through();
			await until(() => view("verifier").state === "tool", 20_000, "the verifier's tool");
			wall += 4 * MIN;
			c.runMonitor();
			expect(alerts()).toEqual([]);
			// Five minutes of its own work with no post, and a teammate waiting, are a stall.
			wall += 2 * MIN;
			c.runMonitor();
			expect(alerts()).toEqual([
				"Stall: @worker-1 is waiting on @verifier, which hasn't posted for 15m (9m of it waiting for its model to answer) and hasn't read #2, #5. Rules hit: no post > 5m. Press alt+t or run /swarm triage.",
			]);
			writeFileSync(go, "");
			await until(() => view("worker-1").wakes === 2, 20_000, "worker-1's resume");
			await until(() => c.idle(), 20_000, "everyone idle");
			expect(view("worker-1")).toMatchObject({ wakes: 2, state: "waiting" });
		} finally {
			hook = undefined;
			failure.through();
			answer.through();
			writeFileSync(go, "");
			await c.stop();
		}
	}, 90_000);

	it("does not take the run for stalled while the coordinator waits for its model", async () => {
		// A real one did, for many minutes: everyone else had done their part, and it was about to go on.
		let wall = Date.now();
		hook = () => ({ tool: "swarm_wait" });
		const c = controller(repo(), {}, [], undefined, undefined, { clock: () => wall });
		const alerts = () => c.board.entries.filter((e) => e.kind === "alert").map((e) => e.text);
		try {
			await c.start();
			await until(() => c.idle(), 30_000, "everyone idle");
			c.setSessionBusy(true);
			wall += 9 * 60_000;
			c.runMonitor();
			expect(alerts()).toEqual([]);
			c.setSessionBusy(false);
			c.runMonitor();
			expect(alerts()).toEqual([
				expect.stringMatching(
					/^Stall: Every member is parked with nothing unread for 9m, .* Rules hit: no runnable member\./,
				),
			]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 60_000);

	/** A member's Pi process. */
	const pi = (c: SwarmController, id = "worker-1") =>
		(c as unknown as { members: Map<string, { child: { proc: ChildProcess } }> }).members.get(id)!.child.proc;
	const alive = (p: ChildProcess) => p.exitCode === null && p.signalCode === null;

	it("starts a member whose process was killed again, in the same session, and its turn goes on", async () => {
		const cwd = repo();
		const from = stub.count("worker-1");
		const mine = () => stub.requests.filter((r) => r.member === "worker-1").slice(from);
		hook = only((r) => {
			if (r.turn === 0) return r.step === 0 ? { tool: "read_board" } : { tool: "bash", args: { command: "sleep 3" } };
			if (r.step === 0) return { tool: "post_message", args: { text: "Reader done, @verifier", kind: "result" } };
			return { tool: "swarm_wait" };
		});
		const notices: string[] = [];
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, { resumeDelaysS: [0.1, 0.2, 0.4, 0.8] }, mentions, undefined, undefined, {
			onNotice: (t) => notices.push(t),
			finishGraceMs: 0,
		});
		const activities = new Set<string>();
		c.subscribe(() => activities.add(workerView(c).activity));
		try {
			await c.start();
			await until(() => workerView(c).activity.startsWith("bash"), 30_000, "worker-1's command");
			const first = pi(c);
			first.kill("SIGKILL");
			await until(() => workerView(c).state === "killed", 10_000, "the end noticed");
			// Its turn is not over, so the run is not, and swarm_finish waits for it.
			expect((await c.finishCheck(0)).join("\n").replace(/at \d\d:\d\d:\d\d/, "at hh:mm:ss")).toContain(
				"@worker-1 is still working (its process ended (SIGKILL); it resumes at hh:mm:ss).",
			);
			await until(() => c.board.entries.some((e) => e.from === "worker-1"), 30_000, "worker-1's post");
			await until(() => parked(c, "worker-1"), 20_000, "worker-1 parked");
			const ended = system(c, /^worker-1's process ended/);
			expect(clockless(ended)).toEqual([
				"worker-1's process ended (SIGKILL). swarmfs starts it again in 100 ms, at hh:mm:ss (start 1 of 4).",
			]);
			// On the screen too, and in the member's row; the post wakes no one.
			expect(notices).toEqual(ended);
			expect(c.board.entries.find((e) => e.text === ended[0])!.to).toEqual([]);
			expect([...activities].some((a) => /^process ended · resumes at \d\d:\d\d:\d\d \(1 of 4\)$/.test(a))).toBe(true);
			expect([...activities]).toContain("process ended · starting again");
			// The new process has the old one's session: the turn goes on with what it had, and knows what happened.
			expect(pi(c).pid).not.toBe(first.pid);
			expect(readdirSync(join(c.runDir, "sessions", "worker-1"))).toHaveLength(1);
			const [resumed] = mine().filter((r) => r.turn === 1);
			expect(resumed!.lastUser).toMatch(
				/^Your process ended \(SIGKILL\) in the middle of your last turn, and swarmfs started it again in the same session\. A command/,
			);
			// It had read the board, so no post is new to it.
			expect(resumed!.lastUser).not.toContain("New posts for you");
			// The new process makes the same prompt, and knows what to do about what wakes it.
			expect(resumed!.system).toBe(mine()[0]!.system);
			expect(resumed!.lastUser).toMatch(/\n\nRead the board first; .* and finish with swarm_wait\.$/);
			const context = JSON.stringify(resumed!.messages);
			expect(context).toContain("New posts for you on the swarm board: #");
			expect(context).toContain("Build reader.py");
			// Four replies in all, two in each process, each counted once.
			expect(workerView(c)).toMatchObject({ wakes: 2, state: "waiting" });
			// Its task went on all the while.
			expect(await statesOf(c, "worker-1")).toEqual(["submitted", "working", "completed"]);
			await until(() => workerView(c).usage.output === 400, 5000, "the usage of both processes");
			await until(() => c.idle(), 20_000, "everyone idle");
			expect(mentions).toEqual([]);
		} finally {
			hook = undefined;
			await c.stop();
		}
		expect(alive(pi(c))).toBe(false);
	}, 90_000);

	it("gives a member again the posts that its process ended with", async () => {
		const cwd = repo();
		hook = only((r) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" }));
		const c = controller(cwd, { resumeDelaysS: [0.05] });
		// The board has handed the posts over, and the process ends before its session has them.
		const markRead = c.board.markRead.bind(c.board);
		let read = 0;
		c.board.markRead = (id, seq) => {
			markRead(id, seq);
			if (id === "worker-1" && !read++) pi(c).kill("SIGKILL");
		};
		const from = stub.count("worker-1");
		try {
			await c.start();
			await until(() => parked(c, "worker-1"), 30_000, "worker-1 parked");
			const mine = stub.requests.filter((r) => r.member === "worker-1").slice(from);
			expect(read).toBeGreaterThan(1);
			const again = mine.find((r) => r.turn === 1 && r.step === 0)!;
			expect(again.lastUser).toContain("New posts for you on the swarm board: #");
			expect(JSON.stringify(again.messages)).not.toContain("Build reader.py: ");
			expect(JSON.stringify(mine.find((r) => r.turn === 1 && r.step === 1)!.messages.at(-1))).toContain(
				"Build reader.py",
			);
			expect(c.board.unreadFor("worker-1")).toEqual([]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("starts a parked member again without a turn, and the run does not wait for it", async () => {
		const cwd = repo();
		hook = only((r) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" }));
		const c = controller(cwd, { resumeDelaysS: [0.5, 0.5] });
		try {
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier") && c.idle(), 30_000, "everyone parked");
			const n = stub.count("worker-1");
			pi(c).kill("SIGKILL");
			await until(() => workerView(c).state === "killed", 10_000, "the end noticed");
			expect(c.idle()).toBe(true);
			expect((await c.finishCheck(0)).join("\n")).not.toContain("still working");
			await until(() => workerView(c).activity === "ready", 20_000, "worker-1 up again");
			expect(workerView(c)).toMatchObject({ state: "waiting", wakes: 1 });
			await sleep(300);
			expect(stub.count("worker-1")).toBe(n);
			// Its task waits for an answer as before: no turn is on its way.
			const states = ["submitted", "working", "input-required"];
			expect(await statesOf(c, "worker-1")).toEqual(states);
			// Posts that come while it is away wait for it: the run has not come to a stop.
			const settled = () => (c as unknown as { settled(): boolean }).settled();
			pi(c).kill("SIGKILL");
			await until(() => workerView(c).state === "killed", 10_000, "the second end noticed");
			expect(settled()).toBe(true);
			c.post({ text: "@worker-1 one more thing: add a docstring" });
			expect(settled()).toBe(false);
			// With a post to read, a turn is on its way before its process is back.
			expect(await statesOf(c, "worker-1")).toEqual([...states, "working"]);
			expect(workerView(c)).toMatchObject({ state: "killed", wakes: 1 });
			// It starts and is woken like before, with all it knew.
			await until(() => workerView(c).wakes === 2 && parked(c, "worker-1"), 20_000, "worker-1 parked again");
			expect(await statesOf(c, "worker-1")).toEqual([...states, "working", "input-required"]);
			const last = stub.requests.filter((r) => r.member === "worker-1").at(-1)!;
			expect(last.turn).toBe(1);
			expect(last.lastUser).not.toContain("process ended");
			expect(JSON.stringify(last.messages)).toContain("Build reader.py");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("gives up on a process that ends each time, tells the coordinator, and tries once more for a post", async () => {
		const cwd = repo();
		hook = only((r) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" }));
		const broken = join(cwd, "broken-pi.mjs");
		writeFileSync(broken, "console.error('Error: out of luck\\n    at start');\nprocess.exit(7);\n");
		let breaks = false;
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, { resumeDelaysS: [0.05, 0.05] }, mentions, undefined, undefined, {
			pi: () => ({ command: process.execPath, args: [breaks ? broken : CLI] }),
		});
		const ended = () => clockless(system(c, /^worker-1's process ended/));
		try {
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"), 30_000, "everyone parked");
			const task = `tasks/${taskOf(c, "worker-1")}`;
			const next = shellRead(c, `${task}/wait`);
			await sleep(300);
			breaks = true;
			pi(c).kill("SIGKILL");
			await until(() => workerView(c).state === "stopped", 20_000, "worker-1 stopped");
			const why = "process ended (code 7: Error: out of luck)";
			expect(ended()).toEqual([
				"worker-1's process ended (SIGKILL). swarmfs starts it again in 50 ms, at hh:mm:ss (start 1 of 2).",
				`worker-1's ${why}. swarmfs starts it again in 50 ms, at hh:mm:ss (start 2 of 2).`,
			]);
			const stopped = system(c, /^worker-1 is stopped/);
			expect(stopped).toEqual([
				`worker-1 is stopped: its ${why}, and swarmfs does not start it again: it ended again after 2 starts. A post that mentions worker-1 gives it one more try, in the same session.`,
			]);
			await until(() => mentions.some((e) => e.text === stopped[0]), 10_000, "the coordinator told");
			expect(workerView(c).activity).toBe(`${why}, not started again`);
			// Its task fails now, and not each time its process ended before.
			expect(await next).toBe("failed\n");
			const states = ["submitted", "working", "input-required", "failed"];
			expect(await statesOf(c, "worker-1")).toEqual(states);
			expect(await shellRead(c, `${task}/status`)).toContain(
				` why="@worker-1's ${why}, not started again: a post that names it gives it one more try"`,
			);
			await until(() => c.idle(), 10_000, "everyone idle");
			// One more try, which fails too: said once is enough.
			c.post({ text: "@worker-1 are you there?" });
			await until(() => workerView(c).state !== "stopped", 5000, "one more try");
			await until(() => workerView(c).state === "stopped", 20_000, "worker-1 stopped again");
			expect(system(c, /^worker-1 is stopped/)).toEqual(stopped);
			expect(await statesOf(c, "worker-1")).toEqual([...states, "working", "failed"]);
			// Once it can start, a post brings it back, in its session, to read what it missed.
			breaks = false;
			c.post({ text: "@worker-1 it is mended" });
			await until(() => parked(c, "worker-1") && !c.board.unreadFor("worker-1").length, 20_000, "worker-1 back");
			expect(workerView(c).wakes).toBe(2);
			expect(await statesOf(c, "worker-1")).toEqual([...states, "working", "failed", "working", "input-required"]);
			expect(JSON.stringify(stub.requests.filter((r) => r.member === "worker-1").at(-1)!.messages)).toContain(
				"Build reader.py",
			);
			// A turn that ended well starts the count over.
			pi(c).kill("SIGKILL");
			await until(() => ended().length === 3, 10_000, "the end noticed");
			expect(ended()[2]).toContain("(start 1 of 2)");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("keeps a member there for another computer while its process starts again, and once it is given up on", async () => {
		const lab = await otherComputer();
		const cwd = repo();
		hook = only((r) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" }));
		const broken = join(cwd, "broken-pi.mjs");
		writeFileSync(broken, "console.error('Error: out of luck');\nprocess.exit(7);\n");
		let breaks = false;
		const c = controller(cwd, { resumeDelaysS: [4] }, [], undefined, undefined, {
			pi: () => ({ command: process.execPath, args: [breaks ? broken : CLI] }),
		});
		const tester = lab.run.member("tester");
		const read = (text: string) =>
			until(
				() => parked(c, "worker-1") && JSON.stringify(stub.requests.at(-1)!.messages).includes(text),
				20_000,
				`worker-1 to read ${text}`,
			);
		try {
			await c.start();
			await until(() => parked(c, "worker-1") && lab.has("worker-1") !== undefined, 30_000, "worker-1 parked");
			const there = lab.has("worker-1")!;
			// A status is read again from the run once a second at most.
			const fs = await lab.run.dial();
			const status = (says: RegExp) =>
				eventually(async () => says.test(await fs.readText("agents/worker-1/status")), `a status with ${says}`);
			await status(/^agent=worker-1 role=worker state=waiting /);
			pi(c).kill("SIGKILL");
			await until(() => workerView(c).state === "killed", 10_000, "the end noticed");
			// It has its name and its address, says what became of it, and takes a post, read once it is back.
			await status(/ state=killed .*activity="process ended · resumes at /);
			expect(lab.has("worker-1")).toEqual(there);
			await tester.post({ to: ["worker-1"], text: "are you coming back?" });
			await until(() => c.board.entries.some((e) => e.from === "tester"), 5000, "the post here");
			expect(workerView(c).state).toBe("killed");
			await read("are you coming back?");

			// Given up on, it is still there: a post from the other computer gives it one more try, as one from here.
			breaks = true;
			pi(c).kill("SIGKILL");
			await until(() => workerView(c).activity.endsWith("not started again"), 20_000, "worker-1 given up on");
			await status(/ activity=".*, not started again"/);
			expect(lab.has("worker-1")).toEqual(there);
			breaks = false;
			await tester.post({ to: ["worker-1"], text: "it is mended" });
			await read("it is mended");
			expect(lab.run.board.entries.filter((e) => e.from === "system")).toEqual([]);
		} finally {
			hook = undefined;
			await c.stop();
			await lab.close();
		}
	}, 120_000);

	it("leaves no process behind when the run stops while a member starts again", async () => {
		const cwd = repo();
		hook = only((r) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" }));
		const c = controller(cwd, { resumeDelaysS: [0.05] });
		try {
			await c.start();
			await until(() => parked(c, "worker-1"), 30_000, "worker-1 parked");
			const first = pi(c);
			first.kill("SIGKILL");
			await until(() => pi(c) !== first, 10_000, "the new process");
			expect(alive(pi(c))).toBe(true);
			await c.stop();
			expect(alive(pi(c))).toBe(false);
			expect(workerView(c)).toMatchObject({ state: "stopped", activity: "stopped" });
			const last = pi(c);
			await sleep(300);
			expect(pi(c)).toBe(last);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	const HELPER = { role: "worker" as const, why: "", brief: "Write HELP.md, then tell @verifier." };

	it("starts an agent that joined the run again too, in the same session, and its turn goes on", async () => {
		const cwd = repo();
		hook = (r) => {
			if (r.member !== "helper") return { tool: "swarm_wait" };
			if (r.turn === 0) return r.step === 0 ? { tool: "read_board" } : { tool: "bash", args: { command: "sleep 3" } };
			if (r.step === 0) return { tool: "post_message", args: { text: "HELP.md done, @verifier", kind: "result" } };
			return { tool: "swarm_wait" };
		};
		const c = controller(cwd, { resumeDelaysS: [0.1] }, [], undefined, undefined, {
			onSuggestion: async () => ({ add: true }),
			finishGraceMs: 0,
		});
		const view = () => c.snapshot().members.find((m) => m.id === "helper")!;
		try {
			await c.start();
			await until(() => c.idle(), 30_000, "the others parked");
			await c.suggestions.add({ id: "helper", ...HELPER });
			await until(() => view().activity.startsWith("bash"), 30_000, "the newcomer's command");
			const first = pi(c, "helper");
			first.kill("SIGKILL");
			await until(() => view().state === "killed", 10_000, "the end noticed");
			expect((await c.finishCheck(0)).join("\n")).toContain("@helper is still working (its process ended (SIGKILL)");
			await until(() => c.board.entries.some((e) => e.from === "helper"), 30_000, "the newcomer's post");
			await until(() => parked(c, "helper") && c.idle(), 20_000, "everyone parked");
			expect(clockless(system(c, /^helper's process ended/))).toEqual([
				"helper's process ended (SIGKILL). swarmfs starts it again in 100 ms, at hh:mm:ss (start 1 of 1).",
			]);
			expect(pi(c, "helper").pid).not.toBe(first.pid);
			expect(readdirSync(join(c.runDir, "sessions", "helper"))).toHaveLength(1);
			// It knows its brief, and the team, as before.
			const resumed = stub.requests.filter((r) => r.member === "helper").find((r) => r.turn === 1)!;
			expect(JSON.stringify(resumed.messages)).toContain(HELPER.brief);
			expect(resumed.system).toContain("@worker-1 (worker), @verifier (verifier)");
			expect(view()).toMatchObject({ wakes: 2, state: "waiting" });
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("does not start again an agent whose process ended while it was joining: it did not join", async () => {
		const cwd = repo();
		hook = () => ({ tool: "swarm_wait" });
		const broken = join(cwd, "broken-pi.mjs");
		writeFileSync(broken, "console.error('Error: out of luck');\nsetTimeout(() => process.exit(7), 200);\n");
		const starts: string[] = [];
		const notices: string[] = [];
		const c = controller(cwd, { resumeDelaysS: [0.05, 0.05] }, [], undefined, undefined, {
			onSuggestion: async () => ({ add: true }),
			onNotice: (t) => notices.push(t),
			finishGraceMs: 0,
			pi: (m) => {
				starts.push(m.id);
				return { command: process.execPath, args: [m.id === "luckless" ? broken : CLI] };
			},
		});
		try {
			await c.start();
			await until(() => c.idle(), 30_000, "the others parked");
			const joining = c.suggestions.add({ id: "luckless", ...HELPER });
			await until(() => starts.includes("luckless"), 10_000, "its process");
			// The coordinator wants to finish, and is told to wait for it.
			c.setSessionBusy(true);
			expect(await c.finish("Done")).toMatchObject({
				refused: expect.stringContaining("@luckless is still working (it is joining the run)."),
			});
			c.setSessionBusy(false);
			await joining;
			expect(notices).toEqual(["luckless could not join the run: pi exited (7): Error: out of luck"]);
			// Nothing of it waits for a time, a turn or an answer, so the coordinator is told at once.
			expect((c as unknown as { failures: Map<string, unknown> }).failures.size).toBe(0);
			await until(() => system(c, /^Every member has ended its turn/).length > 0, 10_000, "the coordinator told");
			await until(() => c.idle(), 10_000, "the run idle");
			await sleep(500);
			expect(starts.filter((id) => id === "luckless")).toHaveLength(1);
			expect(system(c, /process ended|is stopped/)).toEqual([]);
			expect(c.board.roster).not.toContain("luckless");
			expect(c.snapshot().members.map((m) => m.id)).not.toContain("luckless");
			expect((await c.finishCheck(0)).join("\n")).not.toContain("luckless");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("does not wait for the turn of a member that was stopped before it started", async () => {
		const cwd = repo();
		let go: () => void = () => {};
		const held = new Promise<void>((r) => {
			go = r;
		});
		hook = only(() => ({ tool: "swarm_wait", after: held }));
		const c = controller(cwd, { maxActiveTurns: 1 });
		try {
			await c.start();
			const queued = () => c.snapshot().members.find((m) => m.activity === "woken · starts when another turn ends");
			await until(() => queued() !== undefined, 30_000, "a member that waits for its turn");
			await c.stopMember(queued()!.id);
			go();
			hook = only(() => ({ tool: "swarm_wait" }));
			await until(() => c.idle(), 20_000, "the run idle");
		} finally {
			go();
			hook = undefined;
			await c.stop();
		}
	}, 90_000);
});
