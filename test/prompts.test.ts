import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalBoard } from "../src/board/store.ts";
import { finishNow, memberPrompt, promptVars, specsText } from "../src/controller/controller.ts";
import { defaultSoul } from "../src/home.ts";
import { asInWorkspace, onlyAgentsMd, outsideWorkspace, postedText, toolText } from "../src/member.ts";
import { buildPlan, type PlanInput, planningPrompt, relativeBriefs, withoutCoordinator } from "../src/plan.ts";
import { loadPrompts, NO_GIT, parseSwarmMd, render, SECTIONS, section, TOOLS, withoutGit } from "../src/prompts.ts";
import type { HostedModel } from "../src/types.ts";

const MODEL: HostedModel = {
	provider: "huggingface",
	model: "Qwen/Qwen3.8-27B",
	pin: "wafer",
	route: "HF router",
	contextWindow: 262144,
	maxOutputTokens: 32768,
	price: { input: 0.06, output: 1.96 },
};
const plan = buildPlan(
	{
		id: "mini",
		goal: "Rebuild wc and head",
		members: [
			{ id: "worker-1", role: "worker", brief: "Own wc" },
			{ id: "worker-2", role: "worker", brief: "Own head" },
			{ id: "verifier", role: "verifier", brief: "Check both" },
		],
	},
	MODEL,
);
const dir = () => mkdtempSync(join(tmpdir(), "swarm-md-"));

describe("SWARM.md", () => {
	it("bundles every section and tool text, with known placeholders only", () => {
		const p = loadPrompts(dir(), {});
		// These are the same with git and without.
		const twice = SECTIONS.filter((s) => !["no coordinator", "session", "wake: session"].includes(s));
		expect(Object.keys(p.sections).sort()).toEqual([...SECTIONS, ...twice.map((s) => `${s}${NO_GIT}`)].sort());
		expect(Object.keys(p.tools).sort()).toEqual([...TOOLS].sort());
		expect(p.sources).toHaveLength(1);
		expect(p.hash).toMatch(/^[0-9a-f]{8}$/);
	});

	it("composes a member's prompt from the team and board sections", () => {
		const p = loadPrompts(dir(), {});
		const w = plan.members.find((m) => m.id === "worker-1")!;
		const text = memberPrompt(plan, w, "/tmp/wt", p, "swarm/run/main");
		expect(text).toContain("You are @worker-1, the worker in a team of 4");
		expect(text).toContain("@coordinator (coordinator), @worker-2 (worker), @verifier (verifier)");
		expect(text).toContain("git push . HEAD:swarm/run/main");
		expect(text).toContain("Your brief: Own wc");
		expect(text).toContain("claim your piece");
		expect(text).not.toContain("{{");
		// How each role works on the team branch is the run's, so every member reads all of it.
		expect(text).toContain(
			"A worker lands small commits on `swarm/run/main` often, and @mentions @verifier with the commit SHA when a piece is ready for checking.",
		);
		// By default nobody sees a teammate's work, and it says how to be shown it.
		expect(text).toContain(
			"What a teammate has not landed is closed to you until they open it, and yours is closed to them.",
		);
		expect(text).toContain("Only a verifier checks what lands without asking.");
		const v = memberPrompt(plan, plan.members.find((m) => m.id === "verifier")!, "/tmp/s", p, "b");
		expect(v).toContain("without file-editing tools");
		expect(v).toContain("Its checkout is detached at the latest commit of `b`");
		expect(v).toContain(
			"Only a sign-off naming the latest commit, posted after it ran the tests with its checkout at that commit, lets the run finish.",
		);
		const nv = memberPrompt(plan, plan.members.find((m) => m.id === "verifier")!, "/tmp/s", p, "b", true);
		// Without git it tests copies of every worker's whole folder, so its sign-off can cover them.
		expect(nv).toContain(
			"takes the latest copy that each worker sent it into that folder, unchanged, so each file keeps its path",
		);
		expect(nv).toContain("A teammate's files are closed to you until they open them, and yours are closed to them.");
		expect(nv).toContain("If two workers have different files at the same path, it does not sign off");
		expect(nv).not.toContain("detached");
	});

	it("tells each member of a run without a coordinator that the team does what one would do", () => {
		const p = loadPrompts(dir(), {});
		const alone = withoutCoordinator(plan);
		for (const noGit of [false, true])
			for (const id of ["worker-1", "verifier"]) {
				const m = alone.members.find((x) => x.id === id)!;
				const text = memberPrompt(alone, m, "/tmp/wt", p, "swarm/run/main", noGit);
				expect(text).toContain("in a team of 3 working on this goal");
				expect(text).toContain("This run has no coordinator. Your brief comes from the user");
				// The user's own session is on the board, and no part of the team.
				expect(text).toContain("@default is the agent of the user's own Pi session.");
				expect(text).not.toContain("@default (session)");
				expect(text).not.toContain("@coordinator");
				expect(text).not.toContain("{{");
				expect(memberPrompt(plan, m, "/tmp/wt", p, "swarm/run/main", noGit)).not.toContain("has no coordinator");
			}
	});

	it("gives a worker and a verifier the user's own words before their brief, and leaves no gap without them", () => {
		const p = loadPrompts(dir(), {});
		const asked = { ...plan, request: "Rebuild wc.\n\nIt prints `3 a.txt`." };
		const prompt = (of: typeof plan, id: string, noGit: boolean) =>
			memberPrompt(of, of.members.find((m) => m.id === id)!, "/tmp/wt", p, "b", noGit);
		for (const noGit of [false, true]) {
			expect(prompt(asked, "worker-1", noGit)).toMatch(
				/word for word:\n\n<user_request>\nRebuild wc\.\n\nIt prints `3 a\.txt`\.\n<\/user_request>\n\nThe goal and the briefs only sum it up\. .* leaves something out\.\n\nYour brief: Own wc\n/,
			);
			expect(prompt(asked, "verifier", noGit)).toMatch(
				/check the work against the user's own words\.\n\nYour brief: Check both\n/,
			);
			expect(prompt(asked, "coordinator", noGit)).not.toContain("user_request");
			const without = prompt(plan, "worker-1", noGit);
			expect(without).not.toContain("user_request");
			expect(without).toMatch(/\S\n\nYour brief: Own wc\n/);
			expect(without).not.toContain("\n\n\n");
		}
		// Only an empty value, and only of a placeholder that is a paragraph, takes the paragraph with it.
		expect(render("a\n\n{{request}}\n\nb {{brief}}\n\nc", { request: "", brief: "" })).toBe("a\n\nb \n\nc");
		expect(render("{{request}}\n\nb", { request: "x" })).toBe("x\n\nb");
	});

	it("gives each role a default soul: its duty, the same in any run", () => {
		const v = defaultSoul("verifier");
		expect(v).toContain("you never change the program");
		// A Qwen3.5-9B verifier re-implemented the code and tests inline and passed a CLI that read
		// its filename instead of the file: it runs the team's tests and the real program.
		expect(v).toContain("Then run the team's tests as they are, with the project's own test command.");
		// A verifier ran `cd test && python3 -m unittest …` while the goal's command, run from the top,
		// found no tests: the goal's own check command is run as written, from the top.
		expect(v).toContain(
			"If the user, the goal or your brief gives a command to check the work, run that command exactly as written, from the top of your workspace, never from a subfolder",
		);
		expect(v).toMatch(/Never rewrite them, or the code they test, in a script of your own/);
		// A coordinator's guess at the output in its brief made a verifier call a right program faulty.
		expect(v).toContain("Work out yourself, from what was asked, what the output has to be.");
		expect(v).toMatch(/Check each requirement on the real program.*run the tool on it/);
		// The goal and the briefs left out the format of a file, and the verifier signed off on another one.
		expect(v).toContain("those in the user's own words, when you have them, and those in the goal");
		// A verifier saw the goal's command print nothing, called the functions in the file itself, and
		// signed off that the command prints the right answer.
		expect(v).toContain(
			"When a command that has to work prints nothing, or something else, that is a failure to report: never put a check of your own in its place",
		);
		expect(v).toMatch(/If anything fails, do not sign off/);
		expect(v).toMatch(/and the commands you ran with what each one printed\.$/);
		expect(defaultSoul("worker")).toContain(
			"Start on your piece now; do not wait for teammates. If you need a teammate's part, ask for a copy of it, or stub it and say so on the board. A stub is for your own tests: leave it out of what you deliver, since that file is your teammate's to make.",
		);
		expect(defaultSoul("worker")).toContain("Land your first working piece as soon as you have one, then improve it.");
		expect(defaultSoul("coordinator")).toContain("write no code yourself");
		expect(defaultSoul("coordinator")).toContain("Once the members are briefed and working, wait for their posts.");
		// A soul goes with its agent to any run: no placeholders, branches, commits or folders.
		for (const role of ["coordinator", "worker", "verifier"] as const)
			expect(defaultSoul(role)).not.toMatch(/\{\{|\bbranch|\bcommit|\bSHA\b|\bfolder|\bgit\b/);
	});

	it("refuses a project's role section, and says where its text goes now", () => {
		const cwd = dir();
		writeFileSync(join(cwd, "SWARM.md"), "## role: worker\n\nBe quick.\n");
		expect(() => loadPrompts(cwd, {})).toThrow(/"## role: worker" is no longer a SWARM.md section.*SOUL\.md/);
	});

	it("lets a project override sections and tools; an empty section switches it off", () => {
		const cwd = dir();
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(
			join(cwd, ".pi", "SWARM.md"),
			"# mine\n\n## wake\n\nWoken, @{{id}}.\n\n## keep-going\n\n## tool: swarm_wait\n\nSleep until mentioned.\n\n### guidelines\n\n- Only when done.\n",
		);
		const p = loadPrompts(cwd, {});
		expect(p.sources).toHaveLength(2);
		const vars = promptVars(plan, plan.members[1]!, "/x", "b");
		expect(section(p, "wake", vars)).toBe("Woken, @worker-1.");
		expect(section(p, "keep-going", vars)).toBeUndefined();
		expect(section(p, "team", vars)).toContain("good engineering team");
		expect(p.tools.swarm_wait).toMatchObject({
			description: "Sleep until mentioned.",
			guidelines: ["Only when done."],
		});
		// The snippet the project left out stays the bundled one.
		expect(p.tools.swarm_wait?.snippet).toBe("Park until you are mentioned on the swarm board");
	});

	it("finds the repository root's SWARM.md and .pi/SWARM.md from a subdirectory", () => {
		const root = dir();
		execFileSync("git", ["init", "-q", root]);
		mkdirSync(join(root, "src", "deep"), { recursive: true });
		writeFileSync(join(root, "SWARM.md"), "## wake\n\nroot file\n");
		expect(loadPrompts(join(root, "src", "deep"), {}).sections.wake).toBe("root file");
		mkdirSync(join(root, ".pi"));
		writeFileSync(join(root, ".pi", "SWARM.md"), "## wake\n\nroot .pi file\n");
		expect(loadPrompts(join(root, "src"), {}).sections.wake).toBe("root .pi file");
		// A file in the subdirectory is not the project's.
		writeFileSync(join(root, "src", "SWARM.md"), "## wake\n\nsubdir\n");
		expect(loadPrompts(join(root, "src"), {}).sections.wake).toBe("root .pi file");
		// $SWARMFS_MD still wins.
		const v = join(dir(), "V.md");
		writeFileSync(v, "## wake\n\nvariant\n");
		expect(loadPrompts(join(root, "src"), { SWARMFS_MD: v }).sections.wake).toBe("variant");
	});

	it("prefers $SWARMFS_MD over the project's files, for A/B runs", () => {
		const cwd = dir();
		writeFileSync(join(cwd, "SWARM.md"), "## wake\n\nproject\n");
		const variant = join(dir(), "B.md");
		writeFileSync(variant, "## wake\n\nvariant B\n");
		expect(loadPrompts(cwd, {}).sections.wake).toBe("project");
		const b = loadPrompts(cwd, { SWARMFS_MD: variant });
		expect(b.sections.wake).toBe("variant B");
		expect(b.hash).not.toBe(loadPrompts(cwd, {}).hash);
	});

	it("rejects unknown sections, tools and placeholders with the file name", () => {
		expect(() => parseSwarmMd("## planning\n\nx", "A.md")).toThrow(/A.md: unknown section "## planning"/);
		expect(() => parseSwarmMd("## tool: edit\n\nx", "A.md")).toThrow(/unknown tool section/);
		expect(() => parseSwarmMd("## wake\n\nHi {{name}}", "A.md")).toThrow(
			/A.md ## wake: unknown placeholder \{\{name\}\}/,
		);
		expect(() => render("{{minutes}} left", {})).toThrow(/no value for \{\{minutes\}\}/);
	});

	it("tool text falls back to the built-in description", () => {
		const base = { description: "built in", snippet: "s", guidelines: ["g"] };
		expect(toolText({}, "read_board", base)).toEqual(base);
		expect(toolText({ read_board: { description: "mine" } }, "read_board", base)).toEqual({
			...base,
			description: "mine",
		});
	});
});

describe("board rules", () => {
	const roster = ["coordinator", "worker-1", "worker-2", "verifier", "monitor"];

	it("enforces length, gap and post count with errors the member can act on", () => {
		let now = 1_000_000;
		const b = new LocalBoard(dir(), roster, () => now, { maxLen: 20, minPostGapS: 5, maxPosts: 2, wake: ["mention"] });
		expect(() => b.checkRules("worker-1", "x".repeat(21))).toThrow(
			"Post not sent: it is 21 characters and the board allows 20. Shorten it and post again.",
		);
		b.checkRules("worker-1", "claim wc");
		b.postSync("worker-1", { text: "claim wc" });
		now += 2000;
		expect(() => b.checkRules("worker-1", "again")).toThrow(
			"Post not sent: wait 3s; the board allows one post every 5s per member.",
		);
		b.checkRules("worker-2", "others are free");
		now += 3000;
		b.postSync("worker-1", { text: "landed abc123" });
		now += 10_000;
		expect(() => b.checkRules("worker-1", "third")).toThrow("you have used all 2 of your posts");
		// Briefs from the coordinator do not count toward its limit.
		b.postSync("coordinator", { text: "brief", kind: "brief", to: ["worker-1"] });
		b.checkRules("coordinator", "fine");
	});

	it("wakes mentions only by default; thread and channel reach further", () => {
		const mk = (wake: ("mention" | "thread" | "channel")[]) => new LocalBoard(dir(), roster, Date.now, { wake });
		const m = mk(["mention"]);
		const root = m.postSync("worker-1", { text: "claiming wc, @verifier" });
		m.postSync("worker-2", { text: "I'll take head" });
		const reply = m.postSync("worker-2", { text: "wc counts bytes wrong", ref: root.seq });
		expect(reply.wake).toBeUndefined();
		expect(m.unreadFor("worker-1")).toEqual([]);

		const t = mk(["mention", "thread"]);
		const r1 = t.postSync("worker-1", { text: "claiming wc, @verifier" });
		const r2 = t.postSync("worker-2", { text: "wc counts bytes wrong", ref: r1.seq });
		expect(r2.wake?.sort()).toEqual(["worker-1"]);
		const r3 = t.postSync("verifier", { text: "confirmed", ref: r1.seq });
		expect(r3.wake?.sort()).toEqual(["worker-1", "worker-2"]);
		expect(t.unreadFor("worker-1")).toEqual([r2.seq, r3.seq]);

		// A reply to a reply still wakes the whole thread, including a branch it is not on.
		const n = mk(["mention", "thread"]);
		const root2 = n.postSync("worker-1", { text: "root" });
		n.postSync("verifier", { text: "branch A", ref: root2.seq });
		const b = n.postSync("worker-2", { text: "branch B", ref: root2.seq });
		const nested = n.postSync("coordinator", { text: "reply to B", ref: b.seq });
		expect(nested.wake?.sort()).toEqual(["verifier", "worker-1", "worker-2"]);
		expect(n.threadRoot(nested.seq)).toBe(root2.seq);
		n.postSync("verifier", { text: "unrelated" });
		const deep = n.postSync("worker-1", { text: "reply to the nested reply", ref: nested.seq });
		expect(deep.wake?.sort()).toEqual(["coordinator", "verifier", "worker-2"]);

		const c = mk(["channel"]);
		const all = c.postSync("worker-1", { text: "landed wc at abc123" });
		expect(all.to).toEqual([]);
		expect(all.wake?.sort()).toEqual(["coordinator", "verifier", "worker-2"]);
	});
});

describe("repo-relative paths", () => {
	const model = {
		provider: "p",
		model: "m",
		route: "p",
		contextWindow: 0,
		maxOutputTokens: 0,
		price: { input: 0, output: 0 },
	};
	const input = (brief: string) => ({
		id: "t",
		goal: "g",
		members: [
			{ id: "worker-1", role: "worker" as const, brief },
			{ id: "verifier", role: "verifier" as const, brief: "Check src/app.py" },
		],
	});

	it("rewrites absolute paths into the repository, and leaves others alone", () => {
		const { plan, changed } = relativeBriefs(
			buildPlan(
				input("Edit /work/app/src/app.py and /work/app/README.md; files in /work/app; see /work/app-docs/x"),
				model,
			),
			"/work/app/",
		);
		expect(changed).toEqual(["worker-1"]);
		expect(plan.members.find((m) => m.id === "worker-1")!.brief).toBe(
			"Edit src/app.py and README.md; files in the repository root; see /work/app-docs/x",
		);
		const same = buildPlan(input("Edit src/app.py"), model);
		expect(relativeBriefs(same, "/work/app")).toEqual({ plan: same, changed: [] });
		// The user's own words go to each member too. They are no brief, so none of those has changed.
		const asked = buildPlan(input("Edit src/app.py"), model, { request: "Fix /work/app/src/app.py, please" });
		expect(relativeBriefs(asked, "/work/app")).toEqual({
			plan: { ...same, request: "Fix src/app.py, please" },
			changed: [],
		});
	});

	it("tells the planner and the coordinator to name files repo-relative", () => {
		expect(planningPrompt("g")).toMatch(/relative to the repository root.*never by absolute path/);
		expect(planningPrompt("g")).toMatch(
			/one verifier\nthat runs the committed tests and checks each requirement of the goal on the real program/,
		);
		expect(planningPrompt("g")).toMatch(
			/"Runs the committed tests as they are on each handed-off commit, then runs the program on a real input/,
		);
		expect(planningPrompt("g", { git: false })).toMatch(/"Runs the workers' tests as they are on each handoff/);
		// The verifier lands nothing, and nobody reviews what its author has not sent them.
		for (const git of [true, false])
			expect(planningPrompt("g", { git })).toContain("has an owner among the workers: the verifier delivers none.");
		expect(planningPrompt("g").replace(/\n/g, " ")).toContain(
			"A worker can review another's work only once that one has sent it a copy, landed or not: say so in both briefs.",
		);
		// One that did not know of spaces planned a copy each of the file that two were to keep together.
		for (const [git, last] of [
			[true, "lands the file"],
			[false, "saves the file in its own subfolder"],
		] as const)
			expect(planningPrompt("g", { git }).replace(/\n/g, " ")).toContain(
				`Two workers that must write to one file while they work do it in a space, a folder of the run that only they have: one offers it to the other in a post with share set to a name, and the other agrees in a post with the same share. Say in both briefs the name, who offers it, and who ${last} once it is done.`,
			);
		expect(loadPrompts(dir(), {}).sections.team).toMatch(
			/relative to the repository root \(`src\/app.py`\), never by absolute path/,
		);
	});

	it("a member writes only inside its workspace and its scratch folder, by Pi's path rules and real paths", () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-guard-")));
		const ws = join(base, "wt");
		const scratch = join(base, "scratch");
		const checkout = join(base, "checkout");
		for (const d of [ws, scratch, checkout]) mkdirSync(d);
		expect(outsideWorkspace("src/a.py", ws, scratch)).toBeUndefined();
		expect(outsideWorkspace(join(ws, "src", "a.py"), ws, scratch)).toBeUndefined();
		expect(outsideWorkspace(join(scratch, "t.txt"), ws, scratch)).toBeUndefined();
		expect(outsideWorkspace(join(checkout, "hello.txt"), ws, scratch)).toMatch(/outside your workspace/);
		expect(outsideWorkspace("../checkout/x", ws, scratch)).toMatch(/outside your workspace/);
		expect(outsideWorkspace(`${ws}0/a`, ws, scratch)).toMatch(/outside your workspace/);
		// The temp directory at large is not the member's: only its own scratch folder is.
		expect(outsideWorkspace(join(tmpdir(), "other.txt"), ws, scratch)).toMatch(/outside your workspace/);
		// Pi's tools drop a leading @, expand ~ and read file:// URLs.
		expect(outsideWorkspace(`@${join(checkout, "x")}`, ws, scratch)).toMatch(/outside your workspace/);
		expect(outsideWorkspace("@src/a.py", ws, scratch)).toBeUndefined();
		expect(outsideWorkspace(`file://${join(checkout, "x")}`, ws, scratch)).toMatch(/outside your workspace/);
		expect(outsideWorkspace("~/x", ws, scratch)).toMatch(/outside your workspace/);
		// A symbolic link inside the workspace cannot point a write elsewhere.
		symlinkSync(checkout, join(ws, "link"));
		expect(outsideWorkspace("link/hello.txt", ws, scratch)).toMatch(/outside your workspace/);
		symlinkSync(join(checkout, "missing", "f"), join(ws, "dangling"));
		expect(outsideWorkspace("dangling", ws, scratch)).toMatch(/broken symbolic link/);
		// A file with another hard link outside would change there too.
		writeFileSync(join(checkout, "orig.txt"), "user's\n");
		linkSync(join(checkout, "orig.txt"), join(ws, "alias.txt"));
		expect(outsideWorkspace("alias.txt", ws, scratch)).toMatch(/other hard links/);
		writeFileSync(join(ws, "own.txt"), "mine\n");
		expect(outsideWorkspace("own.txt", ws, scratch)).toBeUndefined();
		// A workspace reached through a link is still the workspace.
		symlinkSync(ws, join(base, "ws-link"));
		expect(outsideWorkspace("a.py", join(base, "ws-link"), scratch)).toBeUndefined();
	});

	it("a member that names a file in the user's checkout is told which of its own to use, and never its home for it", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "swarm-guard-")));
		const ws = join(root, ".pi", "swarms", "r", "worktrees", "worker-1");
		const [scratch, agent] = [join(root, ".pi", "swarms", "r", "scratch"), join(root, "agents", "worker-1")];
		for (const d of [ws, scratch, agent]) mkdirSync(d, { recursive: true });
		const file = join(root, "src", "a.py");
		expect(outsideWorkspace(file, ws, scratch, agent, root)).toBe(
			`${file} is outside your workspace (${ws}) or your scratch folder (${scratch}). It is in the user's own copy of the project, not in yours: use ${join(ws, "src", "a.py")} instead.`,
		);
		expect(outsideWorkspace("/etc/x", ws, scratch, agent, root)).toMatch(
			/Write only there, and name files by their path/,
		);
		// Its own folder is still its to write, for its SOUL.md and memory.md.
		expect(outsideWorkspace(join(agent, "memory.md"), ws, scratch, agent, root)).toBeUndefined();
	});
});

describe("subfolder mode prompts", () => {
	const model = {
		provider: "p",
		model: "m",
		route: "p",
		contextWindow: 0,
		maxOutputTokens: 0,
		price: { input: 0, output: 0 },
	};
	const input = {
		id: "t",
		goal: "g",
		members: [
			{ id: "worker-1", role: "worker" as const, brief: "Write notes.md", workspace: "worktree" as const },
			{ id: "verifier", role: "verifier" as const, brief: "Check notes.md" },
		],
	};

	it("without git, every member gets a folder of its own, whatever the plan asked for", () => {
		const plan = buildPlan(input, model, { git: false });
		expect(plan.noGit).toBe(true);
		expect(plan.members.filter((m) => m.role === "worker" || m.role === "verifier").map((m) => m.workspace)).toEqual([
			{ kind: "folder" },
			{ kind: "folder" },
		]);
		expect(plan.members[0]!.brief).not.toMatch(/merge/);
		expect(buildPlan(input, model).noGit).toBeUndefined();
		expect(buildPlan(input, model).members.find((m) => m.id === "worker-1")!.workspace.kind).toBe("worktree");
	});

	it("in a repository with no commits, shared members get worktrees and read-only ones stay read-only", () => {
		const shared = {
			...input,
			members: [
				{ id: "worker-1", role: "worker" as const, brief: "Write notes.md", workspace: "shared" as const },
				{ id: "verifier", role: "verifier" as const, brief: "Check notes.md", workspace: "readonly" as const },
			],
		};
		const plan = buildPlan(shared, model, { git: true, snapshot: true });
		expect(plan.snapshot).toBe(true);
		expect(plan.noGit).toBeUndefined();
		expect(plan.members.filter((m) => m.role === "worker" || m.role === "verifier").map((m) => m.workspace)).toEqual([
			{ kind: "worktree", branch: "swarm/worker-1" },
			{ kind: "readonly" },
		]);
		expect(buildPlan(shared, model).members.find((m) => m.id === "worker-1")!.workspace.kind).toBe("shared");
		expect(buildPlan(shared, model).snapshot).toBeUndefined();
	});

	it("tells members to write in their own folder, and never to commit or push", () => {
		const plan = buildPlan(input, model, { git: false });
		const p = loadPrompts(dir(), {});
		for (const id of ["worker-1", "verifier"]) {
			const m = plan.members.find((x) => x.id === id)!;
			const text = memberPrompt(plan, m, "/proj/.pi/swarms/run/folders/" + id, p, "swarm/run/main", true);
			expect(text).toContain(`your own folder at /proj/.pi/swarms/run/folders/${id}`);
			expect(text).not.toMatch(/git (push|rebase|commit|checkout)|commit SHA|swarm\/run\/main/);
		}
		const coordinator = memberPrompt(plan, plan.members.find((x) => x.id === "coordinator")!, "/proj", p, "b", true);
		expect(coordinator).not.toMatch(/git (push|rebase|commit|checkout|log)|commit SHA/);
		expect(planningPrompt("g", { git: false })).toMatch(/not a git repository: each member will work in a subfolder/);
	});
});

describe("SWARM.md: starting and finishing reliably", () => {
	const both = () => {
		const p = loadPrompts(dir(), {});
		return [p, withoutGit(p)] as const;
	};

	it("the planning prompt asks for one swarm_plan call, shows its arguments and bounds the look-around", () => {
		for (const git of [true, false]) {
			const text = planningPrompt("g", { git });
			expect(text).toContain("Use at most 3 read or ls calls first");
			expect(text).toContain("your reply must be one swarm_plan");
			expect(text).toContain('no swarm exists until swarm_plan returns "Started swarm"');
			// The example is a valid swarm_plan argument object.
			const example = JSON.parse(/^Example arguments: (.+)$/m.exec(text)![1]!) as PlanInput;
			expect(example.members.map((m) => m.role)).toEqual(["worker", "verifier"]);
			expect(() => buildPlan(example, MODEL, { git })).not.toThrow();
			if (!git) expect(JSON.stringify(example)).not.toMatch(/SHA|commit/);
		}
	});

	it("the coordinator waits for members' posts instead of finishing at the start", () => {
		expect(defaultSoul("coordinator")).toContain("Once the members are briefed and working, wait for their posts.");
	});

	it("says who adjusts a refused request: whoever writes specs, by their card, else whoever asked", () => {
		expect(specsText("worker-1", ["coordinator"])).toBe(
			"@coordinator writes the team's specs (its card lists the skill spec). When you refuse a teammate's request, recommend that they have @coordinator adjust it; when a request of yours is refused, fix it or ask @coordinator to, with ref set to the refusal.",
		);
		expect(specsText("coordinator", ["coordinator"])).toMatch(
			/^You write the team's specs \(your card lists the skill spec\): when a member asks you to adjust a request that was refused, post the corrected request to whoever refused it, with ref set to the refusal\.$/,
		);
		expect(specsText("coordinator", ["coordinator", "editor"])).toMatch(/ @editor write specs too\.$/);
		expect(specsText("worker-1", ["coordinator", "editor"])).toContain(
			"@coordinator and @editor write the team's specs (their cards list the skill spec)",
		);
		expect(specsText("worker-1", [])).toBe(
			"No one on the team writes specs for the others (no card lists the skill spec): whoever made a refused request fixes it.",
		);
		// The default: the coordinator, as the cards made from the plan say.
		expect(String(promptVars(plan, plan.members[1]!, "/x", "b").specs)).toMatch(
			/^@coordinator writes the team's specs/,
		);
	});

	it("keeps only AGENTS.md among the context files Pi found", () => {
		const files = [
			{ path: "/home/u/.pi/agent/CLAUDE.md", content: "global" },
			{ path: "/repo/AGENTS.md", content: "project" },
			{ path: "/repo/sub/AGENTS.override.md", content: "override" },
			{ path: "/repo/lib/CLAUDE.MD", content: "lib" },
			{ path: "/repo/web/AGENTS.MD", content: "web" },
		];
		expect(onlyAgentsMd(files).map((f) => f.content)).toEqual(["project", "override", "web"]);
	});

	it("names the AGENTS.md of the user's checkout by its path in the project", () => {
		const ws = "/repo/.pi/swarms/r/worktrees/worker-1";
		const global = { path: "/home/u/.pi/agent/AGENTS.md" };
		const user = { path: "/repo/AGENTS.md" };
		const own = { path: `${ws}/src/AGENTS.md` };
		expect(asInWorkspace([global, user, own], ws, "/repo")).toEqual([global, { path: "AGENTS.md" }, own]);
		// A member that works in the user's checkout itself has it as it is.
		expect(asInWorkspace([user], "/repo", "/repo")).toEqual([user]);
	});

	it("wake: coordinator states the finish rule and the next action, with and without git", () => {
		const [git, noGit] = both();
		const vars = {
			finish: "FINISH-RULE.",
			finish_now: "call swarm_finish now",
			verifier: "checker",
			branch: "swarm/run/main",
		};
		expect(section(git, "wake: coordinator", vars)).toBe(
			"FINISH-RULE. If a post above refuses a request of yours (kind reject), answer it first: a corrected brief with kind brief and ref set to the refusal, or why that work is dropped. If a post above is @checker's sign-off on the latest commit of `swarm/run/main`, call swarm_finish now. If it lists failures, @mention their owner with them. Otherwise answer what is addressed to you, then end your turn.",
		);
		const folder = section(noGit, "wake: coordinator", vars)!;
		expect(folder).toMatch(
			/^FINISH-RULE\. If a post above refuses a request of yours \(kind reject\), answer it first: .+ If a post above is @checker's sign-off after the workers' last changes, call swarm_finish now\./,
		);
		expect(folder).toContain("If it lists failures, @mention their owner with them.");
		expect(folder).not.toMatch(/commit|swarm\/run\/main/);
	});

	it("{{finish_now}} says to finish on a sign-off only inside a timed run's finish window", () => {
		expect(finishNow()).toBe("call swarm_finish now");
		expect(finishNow({ leftMs: 4 * 60_000, warnMinutes: 5 })).toBe("call swarm_finish now");
		const early = finishNow({ leftMs: 12 * 60_000, warnMinutes: 5 });
		expect(early).toMatch(/^do not call swarm_finish yet: .* finish in the last 5 minutes$/);
		const p = loadPrompts(dir(), {});
		expect(section(p, "wake: coordinator", { finish: "F.", finish_now: early, verifier: "v", branch: "b" })).toContain(
			`sign-off on the latest commit of \`b\`, ${early}.`,
		);
	});

	it("workers start now, stub what they need and land a first piece early", () => {
		const [git, noGit] = both();
		for (const p of [git, noGit])
			expect(p.sections.wake).toContain("claim your piece in one line, then start on it in this same turn.");
		expect(defaultSoul("worker")).toContain(
			"Start on your piece now; do not wait for teammates. If you need a teammate's part, ask for a copy of it, or stub it and say so on the board. A stub is for your own tests: leave it out of what you deliver, since that file is your teammate's to make.",
		);
		expect(git.sections.team).toContain("A worker lands small commits on `{{branch}}` often");
		expect(noGit.sections.team).toContain("A worker saves small working steps in its own folder often");
	});

	it("a post counts only when post_message says it was posted, matching the tool's real output", async () => {
		for (const p of both())
			expect(p.sections.board).toContain(
				'A post is sent only when post_message returns "Posted #N"; if it returns "Post not sent", do what it says: fix the message, or wait and post again, or keep working without posting.',
			);
		// The strings the prompt names are the ones the board and the tool produce.
		const b = new LocalBoard(dir(), ["coordinator", "worker-1", "verifier"], Date.now, {
			maxLen: 5,
			maxPosts: 1,
			wake: ["mention"],
		});
		// The three refusals the prompt names: fix the message, wait and post again, or stop posting.
		expect(() => b.checkRules("worker-1", "far too long")).toThrow(/^Post not sent: .*Shorten it and post again\.$/);
		const e = b.postSync("worker-1", { text: "hi" });
		expect(postedText(e)).toMatch(/^Posted #\d+/);
		expect(() => b.checkRules("worker-1", "hi")).toThrow(/^Post not sent: .*Keep working without posting\.$/);
		const gap = new LocalBoard(dir(), ["coordinator", "worker-1"], () => 1_000, { minPostGapS: 10, wake: ["mention"] });
		gap.postSync("worker-1", { text: "handoff" });
		expect(() => gap.checkRules("worker-1", "sign-off")).toThrow(/^Post not sent: wait 10s; /);
	});

	it("tells every member when to ask for a part of its task or hand it on, in one short rule", () => {
		for (const p of both()) {
			const rule = p.sections.team!.split("\n").find((l) => l.includes("kind brief"))!;
			expect(rule).toMatch(/^- A task you can do well alone needs no one else\. /);
			// By the names that the tools have (src/asking.ts, src/member.ts).
			expect(rule).toMatch(/post_message with kind brief and ref .*`whole`.*whois with a skill/);
			expect(rule.length).toBeLessThan(330);
		}
	});

	it("tells every member how to be shown a teammate's work, by the names that the tool has", () => {
		for (const p of both()) {
			const team = p.sections.team!;
			for (const field of ["`copy` true", "`share`"]) expect(team).toContain(field);
			expect(team).toMatch(
				/To see(, use)? or review a teammate's (work|files), ask them on the board for a copy\. Say nothing about (it|them), to the user or anyone, before you have seen (it|them)\./,
			);
			const guide = p.tools.post_message!.guidelines!.join("\n");
			expect(guide).toContain("Set `copy` to true");
			expect(guide).toContain("Set `share` to a name");
		}
	});

	it("members read the board once more before swarm_wait", () => {
		for (const p of both())
			expect(p.sections.board).toMatch(
				/Before swarm_wait, read the board once more and answer anything addressed to you\. When your work is (landed|saved) and posted, call swarm_wait/,
			);
	});
});
