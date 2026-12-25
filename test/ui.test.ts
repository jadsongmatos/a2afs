import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { fixturePlan, fixtureSnapshot, SCENES, type Scene } from "../src/fixtures/gguf-peek.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import type { AgentAsk } from "../src/suggestion.ts";
import type { HostedModel, SwarmPlan } from "../src/types.ts";
import { BoardView } from "../src/ui/board.ts";
import { clip, duration, type RenderKit, type Th, tokens, usd } from "../src/ui/format.ts";
import { plainKit } from "../src/ui/plain.ts";
import {
	planChanges,
	planLines,
	SNAPSHOT_NOTICE,
	startChoices,
	toggleWorkspaces,
	UNCOMMITTED_NOTICE,
} from "../src/ui/plan.ts";
import { addArgs, askChoices, askText, askUser, suggestionsText } from "../src/ui/suggest.ts";
import { statusText, trayLines } from "../src/ui/tray.ts";
import { TriageView } from "../src/ui/triage.ts";

// A theme that adds real escape codes, so width checks see ANSI like Pi's theme emits.
const ansiTheme: Th = {
	fg: (_c, s) => `\x1b[38;5;141m${s}\x1b[39m`,
	bold: (s) => `\x1b[1m${s}\x1b[22m`,
};
const ansiKit: RenderKit = { ...plainKit, theme: ansiTheme };
const policy: SwarmPolicy = { ...DEFAULT_POLICY };
const WIDTHS = [160, 148, 120, 100, 80, 60];
const ROWS = 42;
// A priced HF router model pinned to one provider, for the pin and cost lines.
const HOSTED: HostedModel = {
	provider: "huggingface",
	model: "Qwen/Qwen3.8-27B",
	pin: "wafer",
	route: "HF router",
	contextWindow: 262_144,
	maxOutputTokens: 32_768,
	price: { input: 0.06, output: 1.96 },
};

const plain = (lines: string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd()).join("\n");

function screens(kit: RenderKit, scene: Scene, width: number): Record<string, string[]> {
	const snap = fixtureSnapshot(scene);
	const out: Record<string, string[]> = {
		plan: planLines(kit, snap.plan, policy, { expanded: true, started: false }, width),
		planCollapsed: planLines(kit, snap.plan, policy, { expanded: false, started: true }, width),
	};
	if (scene !== "plan") {
		out.tray = trayLines(kit, snap, policy, width);
		out.board = new BoardView(snap, policy).render(kit, width, ROWS);
		out.triage = new TriageView(snap).render(kit, width);
	}
	return out;
}

describe("every screen fits its width", () => {
	for (const scene of SCENES) {
		for (const width of WIDTHS) {
			it(`${scene} at ${width} columns`, () => {
				for (const [name, lines] of Object.entries(screens(ansiKit, scene, width))) {
					for (const line of lines) {
						expect(visibleWidth(line), `${name}: ${line}`).toBeLessThanOrEqual(width);
					}
				}
			});
		}
	}

	it("board fills exactly the terminal height", () => {
		for (const rows of [24, 42, 60]) {
			const lines = new BoardView(fixtureSnapshot("board"), policy).render(plainKit, 148, rows);
			expect(lines).toHaveLength(rows);
		}
	});
});

describe("screen text", () => {
	it("plan card names the hosted model, pin, merge policy and every member", () => {
		const text = plain(
			planLines(plainKit, fixturePlan(undefined, HOSTED), policy, { expanded: true, started: false }, 148),
		);
		expect(text).toContain("Qwen/Qwen3.8-27B:wafer");
		expect(text).toContain("pinned to wafer");
		expect(text).toContain("you merge verified branches; the coordinator proposes the merge");
		for (const id of ["@coordinator", "@worker-1", "@worker-2", "@verifier", "@monitor"]) expect(text).toContain(id);
		expect(text).toMatchSnapshot();
	});

	it("plan card for a local model names its provider and estimates no cost", () => {
		const text = plain(planLines(plainKit, fixturePlan(), policy, { expanded: true, started: false }, 148));
		expect(text).toContain("qwen3.5-9b · llamacpp for every member and retry · 66k context");
		expect(text).not.toMatch(/unpinned|^cost/m);
	});

	it("plan collapses to one line after start", () => {
		const lines = planLines(plainKit, fixturePlan(), policy, { expanded: false, started: true }, 148);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("2 worktrees");
	});

	it("start choices count members and worktrees, and toggle to a shared checkout", () => {
		const plan = fixturePlan();
		expect(startChoices(plan)[0]).toContain("spawns 3 Pi members");
		expect(startChoices(plan)[0]).toContain("creates 2 worktrees");
		const shared = toggleWorkspaces(plan);
		expect(startChoices(shared)[0]).not.toContain("worktrees");
		expect(startChoices(shared)[2]).toBe("Use a git worktree per editing worker");
		const card = (p: SwarmPlan) => plain(planLines(plainKit, p, policy, { expanded: true, started: false }, 148));
		expect(card(shared)).toContain("your checkout, shared by all workers, who commit on its branch");
		expect(card(plan)).toContain("git worktree per member, your checkout untouched");
		expect(toggleWorkspaces(shared).members).toEqual(plan.members);
	});

	it("start choices take the coordinator out of a plan, and put it back", () => {
		const plan = fixturePlan();
		const without = "Run it without a coordinator  · members share out the work, and it ends by itself";
		const back = "Coordinate it from this session";
		expect(startChoices(plan)).toEqual([
			startChoices(plan)[0],
			"Edit a brief",
			"Use one shared checkout instead of worktrees",
			without,
			"Cancel",
		]);
		const change = (p: SwarmPlan, words: string) => planChanges(p).find(([w]) => w === words)![1];
		const alone = change(plan, without);
		expect(alone.noCoordinator).toBe(true);
		// This session's agent takes part, under its own name.
		expect(alone.members.map((m) => m.id)).toEqual(["default", ...plan.members.slice(1).map((m) => m.id)]);
		expect(alone.members[0]!.role).toBe("session");
		expect(startChoices(alone)[0]).toContain("spawns 3 Pi members");
		expect(startChoices(alone)[3]).toBe(back);
		const text = plain(planLines(plainKit, alone, policy, { expanded: true, started: false }, 148));
		expect(text).toContain("3 members + monitor, no coordinator");
		expect(text).toContain("the run ends by itself once the work is done and checked");
		expect(text).not.toMatch(/@coordinator|coordinator proposes|coordinator \+/);
		const again = change(alone, back);
		expect(again.noCoordinator).toBeUndefined();
		expect(again.members.map((m) => m.id)).toEqual(plan.members.map((m) => m.id));
		expect(again.estimatedCostUsd).toBe(plan.estimatedCostUsd);
	});

	it("start choices name the new agents that Start makes", () => {
		const plan = fixturePlan();
		expect(startChoices(plan)[0]).not.toContain("new agent");
		expect(startChoices(plan, ["worker-1"])[0]).toMatch(/, makes a new agent \(@worker-1\)$/);
		expect(startChoices(plan, ["worker-1", "verifier"])[0]).toMatch(/, makes 2 new agents \(@worker-1, @verifier\)$/);
	});

	it("in a repository with no commits, the card says so and offers no shared checkout", () => {
		const plan = { ...fixturePlan(), snapshot: true };
		const text = plain(planLines(plainKit, plan, policy, { expanded: true, started: false }, 148));
		expect(text).toContain(SNAPSHOT_NOTICE);
		expect(text).toContain("git worktree per member, your checkout untouched");
		expect(startChoices(plan)).toEqual([
			startChoices(plan)[0],
			"Edit a brief",
			expect.stringMatching(/^Run it without a coordinator/),
			"Cancel",
		]);
		expect(plain(planLines(plainKit, fixturePlan(), policy, { expanded: true, started: false }, 148))).not.toContain(
			SNAPSHOT_NOTICE,
		);
	});

	it("the card says what members start without: the changes of the user that are in no commit", () => {
		const card = (plan: SwarmPlan, width = 148) =>
			planLines(plainKit, plan, policy, { expanded: true, started: false }, width);
		expect(plain(card(fixturePlan()))).not.toContain(UNCOMMITTED_NOTICE);
		const plan = { ...fixturePlan(), uncommitted: "answer.txt, src/app.py, docs/a-long-name-of-a-page.md and 3 more" };
		expect(plain(card(plan))).toContain(`${UNCOMMITTED_NOTICE}: ${plan.uncommitted}`);
		// It is not cut on a narrow screen.
		const narrow = plain(card(plan, 60)).replace(/\s+/g, " ");
		expect(narrow).toContain(`${UNCOMMITTED_NOTICE}: ${plan.uncommitted}`);
		// Workers that share the user's checkout have them.
		expect(plain(card(toggleWorkspaces(plan)))).not.toContain(UNCOMMITTED_NOTICE);
	});

	it("tray shows the hosted-model footer instead of slot columns", () => {
		const text = plain(trayLines(plainKit, fixtureSnapshot("running", undefined, HOSTED), policy, 148));
		expect(text).toContain("Qwen/Qwen3.8-27B:wafer · HF router · pinned to wafer · ≤2 turns at once");
		const local = plain(trayLines(plainKit, fixtureSnapshot("running"), policy, 148));
		expect(local).toContain("qwen3.5-9b · llamacpp · ≤2 turns at once");
		expect(text).not.toMatch(/slot|tok\/s|GB/);
		expect(text).toMatchSnapshot();
	});

	it("tray shows the budget when one is set", () => {
		const text = plain(
			trayLines(plainKit, fixtureSnapshot("running", undefined, HOSTED), { ...policy, budgetUsd: 2 }, 148),
		);
		expect(text).toMatch(/\$0\.\d+ of \$2\.00/);
	});

	it("stall tray points at the triage shortcut instead of opening it", () => {
		const snap = fixtureSnapshot("stall");
		const text = plain(trayLines(plainKit, snap, policy, 148));
		expect(text).toContain("⚠ stalled 6m on @worker-2");
		expect(text).toContain("alt+t triage");
		expect(statusText(plainKit.theme, snap)).toContain("⚠ stall: @worker-2 · alt+t triage");
	});

	it("board snapshot at 148×42", () => {
		const text = plain(new BoardView(fixtureSnapshot("board"), policy, 10).render(plainKit, 148, ROWS));
		expect(text).toMatch(/> +#10 /);
		expect(text).toContain("thread");
		expect(text).toContain("post as you");
		expect(text).toMatchSnapshot();
	});

	it("names of a brief only whom it asks, on the board and in the tray", () => {
		const snap = fixtureSnapshot("board");
		const brief = { ...snap.posts.at(-1)!, seq: 13, from: "coordinator", kind: "brief" as const, text: "Write it." };
		snap.posts = [...snap.posts, { ...brief, to: ["worker-1", "verifier"], told: ["verifier"] }];
		const board = plain(new BoardView(snap, policy, 13).render(plainKit, 148, ROWS));
		expect(board).toMatch(/#13 .* coordinator → worker-1 +Write it\./);
		expect(board).toMatch(/Message · #13 coordinator → worker-1 · /);
		expect(board).not.toContain("worker-1, verifier");
		expect(plain(trayLines(plainKit, snap, policy, 148))).toContain("#13 coordinator → worker-1 Write it.");
		// It is theirs too: the posts to an agent are also those that only tell it of something.
		const v = new BoardView(snap, policy);
		while (v.filter !== "verifier") v.handleInput("p");
		expect(v.visiblePosts().map((p) => p.seq)).toContain(13);
	});

	it("triage snapshot at 148", () => {
		const text = plain(new TriageView(fixtureSnapshot("stall")).render(plainKit, 148));
		expect(text).toContain("⚠ Stall in gguf-peek");
		expect(text).toContain("3 members are waiting on it");
		expect(text).toMatchSnapshot();
	});
});

describe("plan card", () => {
	it("wraps a multiline brief into separate rows at every width", () => {
		const base = fixturePlan();
		const plan = {
			...base,
			members: base.members.map((m) =>
				m.id === "worker-1" ? { ...m, brief: "First requirement\nSecond requirement\n\nThird after a blank line" } : m,
			),
		};
		for (const width of [148, 100, 60]) {
			const lines = planLines(ansiKit, plan, policy, { expanded: true, started: false }, width);
			for (const l of lines) {
				expect(l).not.toMatch(/[\r\n]/);
				expect(visibleWidth(l)).toBeLessThanOrEqual(width);
			}
			const text = plain(lines);
			const i = text.indexOf("@worker-1");
			const next = text.indexOf("@worker-2");
			const block = text.slice(i, next);
			for (const part of ["First requirement", "Second requirement", "Third after a blank line"]) {
				expect(block.replace(/\s+/g, " ")).toContain(part.split(" ")[0]);
			}
			expect(block.split("\n").length).toBeGreaterThanOrEqual(5);
		}
	});
});

describe("the question of a new agent for a run", () => {
	const BRIEF = "Write README.md:\n- what it does\n- how to run it";
	const ASK: AgentAsk = {
		by: "worker-1",
		member: {
			id: "docs",
			role: "worker",
			workspace: { kind: "worktree", branch: "swarm/t-1/docs" },
			brief: BRIEF,
		},
		why: "nobody owns the README",
		known: false,
		seq: 7,
	};
	/** A user who answers each dialog in turn, by the start of the choice or with a text; and what they saw. */
	function user(...answers: (string | undefined)[]) {
		const seen: string[] = [];
		const answer = (title: string) => {
			seen.push(title);
			if (!answers.length) throw new Error(`asked once too often: ${title}`);
			return answers.shift();
		};
		const ui = {
			select: async (title: string, choices: string[]) => {
				const a = answer(title);
				return a === undefined ? undefined : choices.find((c) => c.startsWith(a));
			},
			input: async (title: string) => answer(title),
			editor: async (_title: string, prefill?: string) => answer(`editor: ${prefill}`),
		};
		return { ui, seen };
	}
	const on = new AbortController().signal;

	it("says who suggests it, whether this host knows it, and all of the brief, with the agent's words last", () => {
		expect(askText(ASK)).toBe(
			[
				"@worker-1 suggests a new agent for this run, @docs (worker). Add it?",
				"",
				"@docs is a new agent on this host.",
				"Workspace: swarm/t-1/docs",
				"",
				"Why: nobody owns the README",
				"",
				"Its brief:",
				BRIEF,
			].join("\n"),
		);
		const long = "Every line of it. ".repeat(220);
		const known = askText({ ...ASK, known: true, minutesLeft: 12, member: { ...ASK.member, brief: long } });
		expect(known).toContain("This host knows @docs: it keeps its SOUL.md and memory.md from earlier runs.\n");
		expect(known).toContain("About 12 minutes of the run are left.\n");
		expect(known.endsWith(long)).toBe(true);
		// The user's own request gives no reason, and no one to name.
		const { by: _, ...own } = { ...ASK, why: "" };
		expect(askText(own)).toMatch(/^Add @docs \(worker\) to this run\?\n/);
		expect(askText(own)).not.toContain("Why:");
	});

	it("adds nothing on Enter alone, nor after one key, when the question opened by itself", () => {
		const labels = (ask: AgentAsk) => askChoices(ask).map(([, label]) => label);
		expect(labels(ASK)).toEqual([
			"Decide later  · /swarm suggestions shows this again",
			"Edit its brief",
			"Add @docs  · starts a Pi member (pi --mode rpc), creates a worktree, makes a new agent",
			"No",
			"No, and tell @worker-1 why",
			"No, and take no more suggestions in this run",
		]);
		// Written to the file `suggest` by the user: there is no agent to tell, or to stop.
		expect(labels({ ...ASK, by: "user" })).toEqual([...labels(ASK).slice(0, 3), "No"]);
		// The user's own command: they are there to say yes. It names what the yes makes.
		const { by: _, ...own } = ASK;
		expect(labels(own)).toEqual([labels(ASK)[2], "Edit its brief", "Cancel"]);
		const add = (kind: "readonly" | "folder" | "shared") =>
			labels({ ...own, known: true, member: { ...ASK.member, workspace: { kind } } })[0]!.split(" · ")[1];
		expect(add("readonly")).toBe("starts a Pi member (pi --mode rpc), creates a checkout");
		expect(add("folder")).toBe("starts a Pi member (pi --mode rpc), creates a folder");
		expect(add("shared")).toBe("starts a Pi member (pi --mode rpc)");
	});

	it("shows the brief again as the user edited it, before the yes", async () => {
		const u = user("Edit", "Write README.md in Portuguese ", "Edit", "  ", "Edit", undefined, "Add");
		expect(await askUser(u.ui, ASK, on)).toEqual({ add: true, brief: "Write README.md in Portuguese" });
		expect(u.seen[1]).toBe(`editor: ${BRIEF}`);
		// An empty text, or Escape in the editor, leaves it as it was.
		for (const i of [2, 4, 6])
			expect(u.seen[i]!.endsWith("Its brief, as you edited it:\nWrite README.md in Portuguese")).toBe(true);
		expect(await askUser(user("Add").ui, ASK, on)).toEqual({ add: true });
		expect(await askUser(user("Edit", BRIEF, "Add").ui, ASK, on)).toEqual({ add: true });
	});

	it("takes a no, with why, or with no more of them; Escape puts it off", async () => {
		const says = async (...answers: (string | undefined)[]) => askUser(user(...answers).ui, ASK, on);
		expect(await says("No")).toEqual({ add: false });
		expect(await says("No, and take")).toEqual({ add: false, noMore: true });
		expect(await says("No, and tell", " the README can wait ")).toEqual({ add: false, reason: "the README can wait" });
		// Escape at the reason goes back to the question.
		expect(await says("No, and tell", undefined, "Add")).toEqual({ add: true });
		expect(await says("Decide later")).toBeUndefined();
		expect(await says(undefined)).toBeUndefined();
	});

	it("is no yes once the run has ended, whatever was chosen", async () => {
		const run = new AbortController();
		const u = user("Edit", "Write less", "Add");
		const { editor } = u.ui;
		// The editor stays open when the run ends; the question does not come back.
		u.ui.editor = async (title, prefill) => {
			run.abort();
			return editor(title, prefill);
		};
		expect(await askUser(u.ui, ASK, run.signal)).toBeUndefined();
	});

	it("reads what /swarm add-agent was given, and says how many suggestions are left", () => {
		expect(addArgs(" @docs worker Write README.md:\n  how to run it ")).toEqual({
			id: "docs",
			role: "worker",
			brief: "Write README.md:\n  how to run it",
			why: "",
		});
		for (const bad of ["", "docs", "docs worker", "docs writer Write README.md", "docs workers Write"])
			expect(addArgs(bad), bad).toBeUndefined();
		expect(suggestionsText({ on: true, most: 3, left: 2 })).toContain("may suggest 2 more");
		expect(suggestionsText({ on: false, most: 3, left: 2 })).toContain("/swarm suggestions on lets them");
		expect(suggestionsText({ on: false, most: 0, left: 0 })).toContain("the setting suggestAgents is 0");
	});
});

describe("board input", () => {
	const UP = "\x1b[A";
	const DOWN = "\x1b[B";

	it("follows the newest post until the user moves", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy);
		expect(v.sel).toBe(12);
		expect(v.follow).toBe(true);
		v.handleInput(UP);
		expect(v.sel).toBe(11);
		expect(v.follow).toBe(false);
		v.update(fixtureSnapshot("stall"));
		expect(v.sel).toBe(11);
		v.handleInput("f");
		expect(v.follow).toBe(true);
		expect(v.sel).toBe(22);
	});

	it("filters by member and keeps the selection visible", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy);
		v.handleInput("p"); // coordinator
		expect(v.filter).toBe("coordinator");
		expect(v.visiblePosts().every((p) => p.from === "coordinator" || p.to.includes("coordinator"))).toBe(true);
		expect(v.visiblePosts().some((p) => p.seq === v.sel)).toBe(true);
	});

	it("an empty filter shows no message and gives post actions no target", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy, 10);
		while (v.filter !== "monitor") v.handleInput("p");
		expect(v.visiblePosts()).toEqual([]);
		expect(v.selectedPost()).toBeUndefined();
		const text = plain(v.render(plainKit, 148, ROWS));
		expect(text).toContain("No posts from or to monitor");
		expect(text).not.toMatch(/Message · #10|Post \d+\/\d+ · #10/);
		expect(text).not.toContain("Unsigned 64-bit");
		expect(v.handleInput("o")).toBeUndefined();
		expect(v.handleInput("n")).toBeUndefined();
		v.handleInput("p"); // back to everyone: the newest post is selected again
		expect(v.selectedPost()?.seq).toBe(12);
	});

	it("expands the message, and esc collapses before closing", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy, 10);
		v.handleInput("\r");
		expect(v.expanded).toBe(true);
		expect(v.handleInput("\x1b")).toBeUndefined();
		expect(v.expanded).toBe(false);
		expect(v.handleInput("\x1b")).toEqual({ type: "close" });
	});

	it("opens or nudges the selected roster member", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy);
		v.handleInput("\t");
		v.handleInput(DOWN);
		expect(v.handleInput("o")).toEqual({ type: "open", member: "worker-1" });
		expect(v.handleInput("n")).toEqual({ type: "nudge", member: "worker-1" });
	});

	it("only offers posting as the user when the policy allows it", () => {
		const relay = new BoardView(fixtureSnapshot("board"), { ...policy, userPosts: "via-coordinator" });
		expect(relay.handleInput("@")).toBeUndefined();
		expect(plain(relay.render(plainKit, 148, ROWS))).not.toContain("post as you");
		const direct = new BoardView(fixtureSnapshot("board"), policy);
		expect(direct.handleInput("@")).toEqual({ type: "post" });
		expect(plain(direct.render(plainKit, 148, ROWS))).toContain("post as you");
	});
});

describe("triage input", () => {
	it("selects actions by arrow, enter or key", () => {
		const v = new TriageView(fixtureSnapshot("stall"));
		v.handleInput("\x1b[B");
		expect(v.handleInput("\r")).toMatchObject({ type: "action", action: { key: "n" } });
		expect(v.handleInput("k")).toMatchObject({ type: "action", action: { key: "k" } });
		expect(v.handleInput("\x1b")).toEqual({ type: "later" });
	});
});

describe("formatters", () => {
	it("clips without a full reset, so a surrounding panel background survives", () => {
		const line = `${ansiTheme.fg("accent", "x".repeat(50))} tail`;
		const out = clip(line, 20);
		expect(visibleWidth(out)).toBe(20);
		expect(out).not.toContain("\x1b[0m");
		expect(clip("short", 20)).toBe("short");
	});

	it("formats tokens, cost and durations", () => {
		expect(tokens(999)).toBe("999");
		expect(tokens(7_900)).toBe("7.9k");
		expect(tokens(148_300)).toBe("148k");
		expect(tokens(1_250_000)).toBe("1.25M");
		expect(usd(0)).toBe("$0");
		expect(usd(0.00016)).toBe("$0.0002");
		expect(usd(0.071)).toBe("$0.071");
		expect(usd(2)).toBe("$2.00");
		expect(duration(161_000)).toBe("2m 41s");
	});
});

describe("fixtures", () => {
	it("posts are numbered in order and refs point backwards", () => {
		const snap = fixtureSnapshot("stall");
		snap.posts.forEach((p, i) => {
			expect(p.seq).toBe(i + 1);
			if (p.ref !== undefined) expect(p.ref).toBeLessThan(p.seq);
		});
	});

	it("every snapshot member is in the plan", () => {
		for (const scene of SCENES) {
			const snap = fixtureSnapshot(scene);
			const ids = new Set(snap.plan.members.map((m) => m.id));
			for (const m of snap.members) expect(ids.has(m.id)).toBe(true);
		}
	});
});
