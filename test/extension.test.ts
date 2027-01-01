import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	type AutocompleteProvider,
	CombinedAutocompleteProvider,
	Editor,
	type SlashCommand,
	type TUI,
} from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { memberCard } from "../src/card.ts";
import type { ComputerAsk } from "../src/controller/introductions.ts";
import { Suggestions } from "../src/controller/suggestions.ts";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { homeOf, makeHome } from "../src/home.ts";
import { makeKey, postTemplate, publicKeyOf, signerOf } from "../src/identity.ts";
import { createSwarmExtension, isSleep, type LiveSwarm, type SwarmFactory } from "../src/index.ts";
import { MAILBOX_MAX, waiting } from "../src/mail/maildir.ts";
import { Client } from "../src/ninep/client.ts";
import { planMember, slug } from "../src/plan.ts";
import type { SwarmPolicy } from "../src/policy.ts";
import { Registry } from "../src/registry.ts";
import { Remote } from "../src/remote/service.ts";
import { shorten } from "../src/request.ts";
import { FixtureSource } from "../src/source.ts";
import { type BoardEntry, ZERO_USAGE } from "../src/types.ts";
import { plainTheme } from "../src/ui/plain.ts";
import { factsOf } from "./helpers/facts.ts";
import { newHost, startRun, until } from "./helpers/run.ts";

// Pi's agent folder is one of the tests' own: a session here follows the hosts file in it (remote/).
const agentFolder = mkdtempSync(join(tmpdir(), "swarm-agent-"));
const savedFolder = process.env.PI_CODING_AGENT_DIR;
// An empty template of the user's own: a session copies nothing to its folder, but in the tests about that.
const template = join(agentFolder, "template");
beforeAll(() => {
	process.env.PI_CODING_AGENT_DIR = agentFolder;
	mkdirSync(template);
});
afterAll(() => {
	if (savedFolder === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedFolder;
	rmSync(agentFolder, { recursive: true, force: true });
});

// What one test's agents wrote to the user is no news to the next one's session.
afterEach(() => rmSync(join(agentFolder, "mail"), { recursive: true, force: true }));

interface Message {
	customType: string;
	content: string;
	details?: unknown;
}
type Renderer = (m: Message, o: { expanded: boolean }, t: unknown) => { render(width: number): string[] } | undefined;
type EntryRenderer = (e: { data?: unknown }, o: unknown, t: unknown) => { render(width: number): string[] };
interface ToolResult {
	content: { type: "text"; text: string }[];
	details?: unknown;
}
type Lines = { render(width: number): string[] };
interface Tool {
	name: string;
	defaultActive?: boolean;
	parameters: TSchema;
	execute: (
		id: string,
		params: unknown,
		signal: unknown,
		onUpdate: ((r: ToolResult) => void) | undefined,
		ctx: unknown,
	) => Promise<ToolResult>;
	renderCall?: (args: unknown, theme: unknown, context: unknown) => Lines;
	renderResult?: (r: ToolResult, o: { expanded: boolean; isPartial: boolean }, t: unknown, c: unknown) => Lines;
}

// A swarm that only replays fixtures, standing in for the controller.
function fakeFactory(
	log: string[],
	seen: {
		opts?: Parameters<SwarmFactory>[0];
		endOnItsOwn?: () => void;
		leftMs?: number;
		refusal?: { refused: string; endTurn?: boolean };
		/** What else the results of a finished run say. */
		ended?: { output: { dir: string; whole?: string; error?: string } };
		/** Why the swarm's files cannot be mounted; unset, they can. */
		noMount?: string;
		/** The running swarm's new agents: the rules are the controller's, and joining is only logged. */
		suggestions?: Suggestions;
		/** What the coordinator posted, as the board got it. */
		drafts?: Parameters<LiveSwarm["post"]>[0][];
		/** The work that the coordinator's teammates have not opened to it. */
		closed?: ReturnType<NonNullable<LiveSwarm["closed"]>>;
		/** Whether the user had asked for something, at each swarm_finish. */
		userAsked?: (boolean | undefined)[];
		teamBranch?: string;
		secondNames?: [string, boolean][];
	} = {},
): SwarmFactory {
	return (opts) => {
		seen.opts = opts;
		const f = new FixtureSource();
		// The run ending without the coordinator (its time limit or budget).
		seen.endOnItsOwn = () => f.stop();
		const posts: BoardEntry[] = [];
		const listeners = new Set<() => void>();
		const system = (text: string) => {
			const e = { seq: posts.length + 1, ts: 0, from: "system", to: [], kind: "system", text } as BoardEntry;
			posts.push(e);
			log.push(text);
			return e;
		};
		seen.suggestions = new Suggestions({
			most: opts.policy.suggestAgents,
			closed: () => undefined,
			member: (s) => planMember(s, opts.plan.members, { git: true }),
			known: () => false,
			minutesLeft: () => undefined,
			...(opts.onSuggestion ? { ask: opts.onSuggestion } : {}),
			join: async (m) => system(`join ${m.id}: ${m.brief}`),
			post: system,
			notice: (t) => opts.onNotice?.(t),
			changed: () => {
				for (const l of listeners) l();
			},
		});
		const swarm: LiveSwarm = {
			runId: `${opts.plan.id}-run`,
			snapshot: () => f.snapshot()!,
			subscribe: (l) => {
				listeners.add(l);
				return f.subscribe(l);
			},
			suggestions: seen.suggestions,
			start: async () => {
				log.push(`start ${opts.plan.id}`);
				f.setScene("running", { plan: opts.plan });
			},
			stop: async () => {
				log.push("stop");
				f.stop();
				return { totals: { ...ZERO_USAGE }, outcome: "stopped" };
			},
			// A timed run (seen.leftMs) refuses to finish without a blocker, as the controller does.
			finish: async (summary, blocker, userAsked) => {
				seen.userAsked = [...(seen.userAsked ?? []), userAsked];
				if (seen.refusal && !blocker) return seen.refusal;
				if (seen.leftMs !== undefined && !blocker) return { refused: "swarm_finish refused: keep going" };
				log.push(`finish ${summary}${blocker ? ` (blocker: ${blocker})` : ""}`);
				f.stop();
				return { totals: { ...ZERO_USAGE, costUsd: 0.01 }, outcome: "done", ...seen.ended };
			},
			timeLeftMs: () => seen.leftMs,
			facts: () => ({
				...factsOf(opts.plan),
				finish:
					seen.leftMs === undefined
						? "Call swarm_finish when @verifier has signed off."
						: `This run has a time budget: about ${seen.leftMs / 60_000} minutes remain.`,
				finishNow: "call swarm_finish now",
			}),
			stopMember: async (id) => `Stopped @${id}`,
			whoCan: (skill) => `who can ${skill}`,
			whois: (name) => `who is ${name}`,
			post: (d) => {
				seen.drafts = [...(seen.drafts ?? []), d];
				const e = {
					seq: posts.length + 1,
					ts: 0,
					from: "coordinator",
					to: d.to ?? [],
					kind: "message",
					text: d.text,
				} as BoardEntry;
				posts.push(e);
				log.push(`post ${d.text}${"card" in d ? ` with ${d.card}` : ""}`);
				return e;
			},
			get teamBranch() {
				return seen.teamBranch;
			},
			closed: () => seen.closed ?? { work: () => undefined, commits: () => undefined },
			withCard: async (d) => (d.introduces ? { ...d, card: `the card of ${d.introduces}` } : d),
			// Like the board: posts after `after` (all of them by default), at most `limit`.
			read: (after = 0, limit?: number) => {
				const entries = posts.filter((e) => e.seq > after).slice(0, limit);
				return { entries, last: entries.at(-1)?.seq ?? after };
			},
			writeTo: (id, addr) => {
				log.push(`@${id} has the user's posts at ${addr}`);
			},
			secondNames: () => new Map(seen.secondNames),
			postAsUser: (t, to) => {
				log.push(`the user posts${to ? ` to ${to.join(", ")}` : ""}`);
				const team = opts.plan.members.filter((m) => m.role !== "monitor").map((m) => m.id);
				return swarm.post({ text: t, ...(to ? { to: to.includes("all") ? team : to } : {}) });
			},
			deliver: async (id) => `Delivered to @${id}`,
			nudge: (id) => `Nudged @${id}`,
			compact: async (id) => `Compacted @${id}`,
			replace: async (id) => `Replaced @${id}`,
			recent: () => [],
			setSessionBusy: (b, failed) => {
				log.push(`busy ${b}${failed ? ` (${failed})` : ""}`);
			},
			recordSessionUsage: (u) => {
				log.push(`usage ${u.costUsd}`);
			},
			userSocket: join(mkdtempSync(join(tmpdir(), "swarm-run-")), "user"),
			mounted: undefined,
			// Lists the folder beside the socket, as mountRun does for the guards.
			mount: async (folder) => {
				if (seen.noMount) throw new Error(seen.noMount);
				log.push(`mount ${folder}`);
				writeFileSync(join(dirname(swarm.userSocket!), "mounts"), `${folder}\n`);
				Object.assign(swarm, { mounted: folder });
			},
			unmount: async () => {
				log.push(`unmount ${swarm.mounted}`);
				rmSync(join(dirname(swarm.userSocket!), "mounts"));
				Object.assign(swarm, { mounted: undefined });
			},
			takesUserPosts: opts.policy.userPosts === "direct",
			takeUserPosts: () => {
				log.push("take user posts");
				Object.assign(swarm, { takesUserPosts: true });
			},
		};
		return swarm;
	};
}

const renderTheme = { ...plainTheme, bg: (_c: string, s: string) => s };

// Renders a sent message the way Pi would, through the extension's registered renderer.
function renderMessage(f: ReturnType<typeof fakePi>, m: Message, width = 120): string[] {
	return f.renderFns.get(m.customType)?.(m, { expanded: false }, renderTheme)?.render(width) ?? [];
}

// Renders a tool's row the way Pi's tool box does: its call, then its (partial or final) result.
function renderTool(t: Tool, args: unknown, r: ToolResult | undefined, isPartial: boolean, width = 120): string[] {
	const context = { args, state: {}, isPartial, expanded: false, isError: false };
	const result = r && t.renderResult?.(r, { expanded: false, isPartial }, renderTheme, context);
	const call = t.renderCall?.(args, renderTheme, context);
	return [...(call?.render(width) ?? []), ...(result?.render(width) ?? [])];
}

// A recording stand-in for Pi's ExtensionAPI and context: enough to drive commands and tools.
// `flags`: what Pi was started with, such as { agent: "worker-1" } for `pi --agent worker-1`.
function fakePi(policy?: Partial<SwarmPolicy>, flags: Record<string, string> = {}) {
	const log: string[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const shortcuts = new Map<string, unknown>();
	const renderers = new Set<string>();
	const renderFns = new Map<string, Renderer>();
	const entryFns = new Map<string, EntryRenderer>();
	const tools = new Map<string, Tool>();
	let activeTools = ["read", "bash"];
	const handlers = new Map<string, (e: unknown, ctx: unknown) => void>();
	const messages: Message[] = [];
	const held: Message[] = [];
	let toolRunning = false;
	// swarm_plan's partial results, as Pi draws them in its tool row while the call runs.
	const updates: ToolResult[] = [];
	const runTool = async (name: string, params: unknown) => {
		toolRunning = true;
		try {
			return await tools.get(name)!.execute("1", params, undefined, (r) => updates.push(r), ctx);
		} finally {
			toolRunning = false;
			messages.push(...held.splice(0));
		}
	};
	const userMessages: string[] = [];
	const entries: string[] = [];
	const entryData: { type: string; data: unknown }[] = [];
	// The coordinator's session entries, as Pi's sessionManager returns them.
	const session: { type: string; usage?: unknown; message?: unknown }[] = [];
	const seen: NonNullable<Parameters<typeof fakeFactory>[1]> = {};
	const pi = {
		on: (event: string, h: (e: unknown, ctx: unknown) => void) => handlers.set(event, h),
		registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, opts),
		registerShortcut: (key: string, opts: unknown) => shortcuts.set(key, opts),
		registerTool: (t: Tool) => {
			tools.set(t.name, t);
			if (t.defaultActive !== false) activeTools.push(t.name);
		},
		registerFlag: () => {},
		getFlag: (name: string) => flags[name],
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			// `pi --tools read,write` has no other tool, whatever an extension asks for.
			activeTools = names.filter((n) => !flags.tools || flags.tools.split(",").includes(n));
		},
		registerMessageRenderer: (type: string, fn: Renderer) => {
			renderers.add(type);
			renderFns.set(type, fn);
		},
		registerEntryRenderer: (type: string, fn: EntryRenderer) => {
			renderers.add(type);
			entryFns.set(type, fn);
		},
		// Like Pi's sendCustomMessage: a message sent while a tool call runs is held until it ends.
		sendMessage: (m: Message) => (toolRunning ? held : messages).push(m),
		sendUserMessage: (t: string) => userMessages.push(t),
		appendEntry: (type: string, data?: unknown) => {
			entries.push(type);
			entryData.push({ type, data });
		},
	};
	const widgets = new Map<string, unknown>();
	const status = new Map<string, string | undefined>();
	const notes: string[] = [];
	const selects: string[][] = [];
	const titles: string[] = [];
	const confirms: string[] = [];
	let confirmAnswer = true;
	let editor = "";
	const completions: ((current: AutocompleteProvider) => AutocompleteProvider)[] = [];
	let selectAnswer: (choices: string[]) => string | undefined | Promise<string | undefined> = (choices) => choices[0];
	// A git repository with a commit, as /swarm needs (see the tests for the cases without one).
	const cwd = mkdtempSync(join(tmpdir(), "swarm-ext-"));
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"],
		{
			cwd,
		},
	);
	if (policy) {
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify(policy));
	}
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd,
		sessionManager: { getEntries: () => session, getSessionId: () => "a-session" },
		isProjectTrusted: () => true,
		model: {
			id: "Qwen/Qwen3.8-27B:wafer",
			provider: "huggingface",
			contextWindow: 262144,
			maxTokens: 32768,
			cost: { input: 0.06, output: 1.96 },
		},
		ui: {
			theme: plainTheme,
			setWidget: (k: string, v: unknown) => widgets.set(k, v),
			setStatus: (k: string, v: string | undefined) => status.set(k, v),
			notify: (m: string) => notes.push(m),
			select: async (title: string, choices: string[]) => {
				titles.push(title);
				selects.push(choices);
				return selectAnswer(choices);
			},
			input: async (_title: string) => undefined as string | undefined,
			getEditorText: () => editor,
			setEditorText: (t: string) => {
				editor = t;
			},
			confirm: async (title: string, text: string) => {
				confirms.push(`${title} ${text}`);
				return confirmAnswer;
			},
			addAutocompleteProvider: (wrap: (current: AutocompleteProvider) => AutocompleteProvider) =>
				completions.push(wrap),
			custom: async () => undefined as unknown,
		},
	};
	const ext = createSwarmExtension(fakeFactory(log, seen));
	ext(pi as never);
	handlers.get("session_start")?.({ reason: "startup" }, ctx);
	const plan = fixturePlan("Build gguf-peek");
	const planArgs = (goal = "Build gguf-peek") => ({
		id: "gguf-peek",
		goal,
		members: plan.members
			.filter((m) => m.role === "worker" || m.role === "verifier")
			.map((m) => ({ id: m.id, role: m.role, brief: m.brief })),
	});
	return {
		pi,
		ctx,
		log,
		session,
		seen,
		commands,
		shortcuts,
		renderers,
		renderFns,
		tools,
		active: () => activeTools,
		handlers,
		messages,
		userMessages,
		entries,
		/** The last entry of a type, drawn as Pi would draw it. */
		drawEntry: (type: string, width = 100) => {
			const data = entryData.filter((e) => e.type === type).at(-1)?.data;
			return entryFns.get(type)!({ data }, {}, renderTheme).render(width);
		},
		/** What is in the editor, where the user types. */
		editor: () => editor,
		widgets,
		status,
		notes,
		selects,
		titles,
		answer: (f: typeof selectAnswer) => {
			selectAnswer = f;
		},
		confirms,
		confirm: (yes: boolean) => {
			confirmAnswer = yes;
		},
		completions,
		updates,
		planArgs,
		/** The plan card's text in swarm_plan's latest partial result. */
		card: () => updates.at(-1)?.content[0]?.text ?? "",
		swarmPlan: (goal?: string) => runTool("swarm_plan", planArgs(goal)),
		tool: runTool,
	};
}

/** `pi --agent <id>`, with an agent of this computer that is there for this test alone. */
const openedAs = (id: string) => {
	const home = makeHome(id, { PI_CODING_AGENT_DIR: agentFolder });
	onTestFinished(() => rmSync(home, { recursive: true, force: true }));
	return fakePi(undefined, { agent: id });
};

/** The start dialog's answers: the choices that begin with these words, in turn. */
const choose = (f: ReturnType<typeof fakePi>, ...words: string[]) =>
	f.answer((choices) => choices.find((c) => c.startsWith(words[0]!) && words.shift()));

describe("extension wiring", () => {
	it("a plan of the model's puts no member in the user's own checkout: that is for the user to choose", () => {
		const { parameters } = fakePi().tools.get("swarm_plan")!;
		const plan = (workspace?: string) => ({
			id: "x",
			goal: "Build it",
			members: [{ id: "worker-1", role: "worker", brief: "Write a.py", ...(workspace && { workspace }) }],
		});
		for (const ws of [undefined, "worktree", "readonly"]) expect(Check(parameters, plan(ws)), ws).toBe(true);
		expect(Check(parameters, plan("shared"))).toBe(false);
	});

	it("registers /swarm, its shortcuts, renderers and inactive coordinator tools", () => {
		const f = fakePi();
		expect([...f.commands.keys()]).toEqual(["swarm"]);
		expect([...f.shortcuts.keys()].sort()).toEqual(["alt+s", "alt+t", "alt+w"]);
		expect(f.renderers).toEqual(
			new Set([
				"swarm-plan",
				"swarm-open",
				"swarm-status",
				"swarm-agents",
				"swarm-hosts",
				"swarm-runs",
				"swarm-keys",
				"swarm-mail",
				"swarm-typed",
			]),
		);
		expect([...f.tools.keys()].sort()).toEqual([
			"post_message",
			"read_board",
			"remember",
			"suggest_agent",
			"swarm_finish",
			"swarm_plan",
			"whois",
		]);
		// The session's agent can plan a swarm from the start (always.ts). The rest is for a run.
		expect(f.active()).toEqual(["read", "bash", "swarm_plan"]);
	});

	// Pi's own editor and autocomplete, with the command as the extension registers it.
	describe("typing /swarm <subcommand> in Pi's editor", () => {
		const editorFor = () => {
			const command = fakePi().commands.get("swarm") as unknown as SlashCommand;
			const tui = { requestRender: () => {} } as unknown as TUI;
			const id = (t: string) => t;
			const editor = new Editor(tui, {
				borderColor: id,
				selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id },
			});
			editor.setAutocompleteProvider(new CombinedAutocompleteProvider([{ ...command, name: "swarm" }], tmpdir()));
			const submitted: string[] = [];
			editor.onSubmit = (text) => submitted.push(text);
			// One key at a time, as a person types, letting each autocomplete request settle.
			const type = async (keys: string) => {
				for (const k of keys) {
					editor.handleInput(k);
					for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
				}
			};
			return { editor, submitted, type };
		};

		it.each(["board", "status", "runs", "agents", "triage", "stop", "suggestions", "demo"])(
			"a fully typed /swarm %s runs on the first Enter",
			async (sub) => {
				const { submitted, type } = editorFor();
				await type(`/swarm ${sub}`);
				await type("\r");
				expect(submitted).toEqual([`/swarm ${sub}`]);
			},
		);

		it("a partly typed subcommand still completes on Enter, and the next Enter runs it", async () => {
			const { editor, submitted, type } = editorFor();
			await type("/swarm boa");
			expect(editor.isShowingAutocomplete()).toBe(true);
			await type("\r");
			expect(submitted).toEqual([]);
			expect(editor.getText()).toBe("/swarm board");
			await type("\r");
			expect(submitted).toEqual(["/swarm board"]);
		});
	});

	it("/swarm agents lists the agents in the host's registry, or those with a pair", async () => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-agents-"));
		const saved = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			const f = fakePi();
			const root = join(dir, "ndb", "agents");
			const swarm = (args: string) => f.commands.get("swarm")!.handler(args, f.ctx);
			await swarm("agents");
			expect(f.drawEntry("swarm-agents")).toEqual([`agents · ${root}`, "no agent is up, and none is kept in local"]);

			const registry = Registry.forAgentDir(dir);
			const card = (id: string, role: string) => ({
				id,
				card: memberCard({ id, role, brief: `the ${role}` }, { version: "0.1.0", addr: "unix!/tmp/run/swarm" }),
			});
			await registry.register("run-1", [card("worker-1", "worker"), card("verifier", "verifier")]);
			await swarm("agents");
			const all = f.drawEntry("swarm-agents");
			expect(all[0]).toBe(`agents · ${root}`);
			expect(all[1]).toMatch(/^agent=worker-1 name=worker-1 version=0\.1\.0 run=run-1 pid=\d+$/);
			expect(all.join("\n")).toContain("agent=verifier");
			// Continuation lines are indented with spaces, not tabs, and wrapped to the width.
			expect(all.every((l) => !l.includes("\t") && l.length <= 100)).toBe(true);

			await swarm("agents skill=verifier");
			const some = f.drawEntry("swarm-agents").join("\n");
			expect(some.split("\n")[0]).toBe(`agents with skill=verifier · ${root}`);
			expect(some).toContain("agent=verifier");
			expect(some).not.toContain("agent=worker-1");
			await swarm("agents skill nobody");
			expect(f.drawEntry("swarm-agents")).toEqual([`agents with skill=nobody · ${root}`, "no agent has it"]);
			await swarm("agents a b c");
			expect(f.notes.at(-1)).toContain("Usage: /swarm agents [<attr>=<value>]");
			await registry.unregister("run-1");
		} finally {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("Start names the agents the plan makes: those with no folder of their own yet", async () => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-new-agents-"));
		const saved = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			makeHome("verifier", { PI_CODING_AGENT_DIR: dir });
			const f = fakePi();
			await f.swarmPlan();
			const made = /, makes (?:a new agent|\d+ new agents) \(([^)]*)\)$/.exec(f.selects[0]![0]!)?.[1]?.split(", ");
			expect(made).toContain("@coordinator");
			expect(made?.some((a) => a.startsWith("@worker"))).toBe(true);
			expect(made).not.toContain("@verifier");
			expect(made).not.toContain("@monitor");
		} finally {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("/swarm <goal> asks the session's model for a plan through swarm_plan", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		expect(f.active()).toContain("swarm_plan");
		expect(f.userMessages[0]).toContain("Build gguf-peek");
		expect(f.userMessages[0]).toContain("swarm_plan");
	});

	it("swarm_plan shows the plan, and Start launches the swarm, tray and coordinator tools", async () => {
		const f = fakePi();
		const r = await f.swarmPlan();
		expect(f.card()).toContain("Build gguf-peek");
		expect(f.card()).toContain("Qwen/Qwen3.8-27B:wafer");
		expect(f.selects[0]?.[0]).toMatch(/^Start/);
		expect(f.log).toContain("start gguf-peek");
		expect(r.content[0]?.text).toMatch(/Started swarm gguf-peek/);
		// The coordinator is told the run is not done yet, so it ends its turn instead of finishing.
		expect(r.content[0]?.text).toContain(
			"Members are starting now. Nothing has landed or been verified yet, so the run is not done. Reply in one line and end your turn",
		);
		expect(f.widgets.get("swarm-tray")).toBeTypeOf("function");
		expect(f.status.get("swarm")).toContain("gguf-peek");
		expect(f.active()).toEqual(expect.arrayContaining(["post_message", "read_board", "swarm_finish"]));
		await f.tool("post_message", { text: "@worker-2 sizes in GiB" });
		expect(f.log).toContain("post @worker-2 sizes in GiB");
		// One that introduces an agent goes with that agent's signed card, which the model never sees.
		const posted = await f.tool("post_message", { text: "@tester knows macOS", introduces: "tester" });
		expect(f.log).toContain("post @tester knows macOS with the card of tester");
		expect(posted.content[0]?.text).not.toContain("card");
		await expect(f.swarmPlan()).rejects.toThrow(/already running/);
		const done = await f.tool("swarm_finish", { summary: "merged" });
		expect(done.content[0]?.text).toBe("Swarm finished (done). Cost $0.010. Branches are kept for the merge.");
	});

	it("says at the end of a run without git where the files are, for the user to be told", async () => {
		const dir = "/p/swarm-output/run";
		for (const [output, says] of [
			[{ dir }, `The members' files are in ${dir}, a folder for each. Tell the user where.`],
			[
				{ dir, whole: "verifier", error: "could not copy worker-1/a.py (EACCES)" },
				`The members' files are in ${dir}, a folder for each; verifier/ there has all of the work together. Tell the user where. Not all of them: could not copy worker-1/a.py (EACCES).`,
			],
		] as const) {
			const f = fakePi();
			await f.swarmPlan();
			f.seen.ended = { output };
			const done = await f.tool("swarm_finish", { summary: "done" });
			expect(done.content[0]?.text).toBe(`Swarm finished (done). Cost $0.010. ${says}`);
		}
	});

	it("the coordinator's tools ask for work, hand it on and find who can do it, as a member's do", async () => {
		const f = fakePi();
		await f.swarmPlan();
		const from = Date.now();
		const work = { text: "Write the docs", to: ["worker-1"], ref: 3, whole: true };
		await f.tool("post_message", { ...work, due: 30 });
		// Left empty, as models do, they are not there.
		await f.tool("post_message", { text: "hi", whole: false, due: 0 });
		const [{ due, ...asked }, plain] = f.seen.drafts as [{ due: number }, object];
		expect(asked).toEqual({ ...work, kind: "brief" });
		expect(due - 30 * 60_000).toBeGreaterThanOrEqual(from);
		expect(due - 30 * 60_000).toBeLessThanOrEqual(Date.now());
		expect(plain).toEqual({ text: "hi" });
		// A list of names that is written as one text is a list.
		await f.tool("post_message", { text: "hi", to: ["[@worker-1, @worker-2]"] });
		expect(f.seen.drafts?.at(-1)).toEqual({ text: "hi", to: ["worker-1", "worker-2"] });
		// The board of this test posts each brief as a message, as a run does for one that is sent again as it starts.
		const went = await f.tool("post_message", { text: "hi", to: ["worker-1"], kind: "brief" });
		expect(went.content[0]?.text).toBe(
			"Posted #4 to @worker-1, as a message: they have their brief from the plan, and a second one would ask for the same work twice.",
		);
		expect((await f.tool("whois", { skill: "docs" })).content[0]?.text).toBe("who can docs");
		// Nor are those that say there is nothing.
		await f.tool("post_message", { text: "hi", introduces: "None", share: "none", review: "N/A" });
		expect(f.seen.drafts?.at(-1)).toEqual({ text: "hi" });
		await expect(f.tool("whois", { name: "none", skill: "None" })).rejects.toThrow("skill");
		await expect(f.tool("whois", {})).rejects.toThrow("Give a name to look up, or a skill.");
	});

	it("a timed swarm tells the coordinator the time left, and swarm_finish needs a blocker to end it early", async () => {
		const f = fakePi();
		f.seen.leftMs = 12 * 60_000;
		const r = await f.swarmPlan();
		const started = r.content[0]?.text ?? "";
		// One finish rule, the controller's: no sign-off-only rule beside it.
		expect(started).toContain("This run has a time budget: about 12 minutes remain.");
		expect(started).not.toMatch(/swarm_finish once @verifier has signed off/);
		// Its wakes carry the clock.
		f.seen.opts!.onSessionPosts!(
			[{ seq: 9, ts: 0, from: "verifier", to: ["coordinator"], kind: "message", text: "@coordinator signed off" }],
			{ triggerTurn: false },
		);
		expect(f.messages.at(-1)?.content).toMatch(/^Board posts for you \(@coordinator\) · about 12 minutes remain:/);
		// Too early: refused, the swarm keeps running.
		const refused = await f.tool("swarm_finish", { summary: "all landed" });
		expect(refused.content[0]?.text).toBe("swarm_finish refused: keep going");
		expect(f.log.some((l) => l.startsWith("finish"))).toBe(false);
		// A stated blocker ends it.
		const done = await f.tool("swarm_finish", { summary: "stopped", blocker: "provider down" });
		expect(done.content[0]?.text).toContain("finished (done)");
		expect(f.log).toContain("finish stopped (blocker: provider down)");
	});

	it("leaves a blocker to the user who is there, and tells the swarm what they asked for in the turn", async () => {
		const f = fakePi();
		await f.swarmPlan();
		expect(f.seen.opts!.userThere).toBe(true);
		f.seen.refusal = { refused: "swarm_finish refused: the work is not done" };
		const finish = () => f.tool("swarm_finish", { summary: "stopped" });
		await finish();
		await f.handlers.get("input")!({ text: "then stop here", source: "interactive" }, f.ctx);
		await finish();
		// The next turn is not theirs.
		f.handlers.get("agent_settled")!({}, f.ctx);
		await finish();
		expect(f.seen.userAsked).toEqual([false, true, false]);
	});

	it("an untimed swarm keeps the sign-off rule and plain wakes", async () => {
		const f = fakePi();
		const r = await f.swarmPlan();
		expect(r.content[0]?.text).toContain("Call swarm_finish when @verifier has signed off.");
		f.seen.opts!.onSessionPosts!(
			[{ seq: 9, ts: 0, from: "verifier", to: ["coordinator"], kind: "message", text: "@coordinator signed off" }],
			{ triggerTurn: false },
		);
		expect(f.messages.at(-1)?.content).toMatch(/^Board posts for you \(@coordinator\):/);
		expect(f.messages.at(-1)?.content).toMatch(
			/signed off\n\nCall swarm_finish when @verifier has signed off\. If a post above refuses a request of yours/,
		);
	});

	it("board posts that wake the coordinator end with what it does about them, by the time left then", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.seen.opts!.onSessionPosts!(
			[
				{
					seq: 9,
					ts: 0,
					from: "verifier",
					to: ["coordinator"],
					kind: "result",
					text: "@coordinator signed off on abc1234",
				},
			],
			{ triggerTurn: true },
		);
		const content = f.messages.at(-1)?.content ?? "";
		expect(content).toMatch(/^Board posts for you \(@coordinator\):\n\n/);
		expect(content).toContain("signed off on abc1234");
		expect(content).toMatch(
			/\n\nCall swarm_finish when @verifier has signed off\. .* If a post above is @verifier's sign-off on the latest commit of `swarm\/run\/main`, call swarm_finish now\. .* then end your turn\.$/,
		);
		f.seen.leftMs = 12 * 60_000;
		f.seen.opts!.onSessionPosts!(
			[{ seq: 10, ts: 0, from: "worker-1", to: ["coordinator"], kind: "message", text: "@coordinator question" }],
			{ triggerTurn: true },
		);
		expect(f.messages.at(-1)?.content).toMatch(/question\n\nThis run has a time budget: about 12 minutes remain\. /);
	});

	it("the user is told of a SWARM.md in the project, which nobody reads any more, when a run starts", async () => {
		const f = fakePi();
		await f.swarmPlan();
		const told = () => f.notes.filter((n) => n.includes("SWARM.md"));
		expect(told()).toEqual([]);
		await f.commands.get("swarm")!.handler("stop", f.ctx);
		writeFileSync(join(f.ctx.cwd, "SWARM.md"), "## wake\n\nHurry.\n");
		await f.swarmPlan();
		expect(told()).toEqual([
			expect.stringMatching(/SWARM\.md is not read any more: each agent makes its own prompt\./),
		]);
	});

	it("coordinator turns are reported to the running swarm", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.log).toEqual(expect.arrayContaining(["busy true", "busy false"]));
	});

	it("a coordinator turn that ends on a model API error is reported as failed, unless Pi got past it or the user aborted", async () => {
		const f = fakePi();
		await f.swarmPlan();
		const turn = (replies: object[], settled: object = {}) => {
			f.handlers.get("agent_start")?.({}, f.ctx);
			for (const r of replies) f.handlers.get("message_end")?.({ message: { role: "assistant", ...r } }, f.ctx);
			f.handlers.get("agent_settled")?.(settled, f.ctx);
			return f.log.filter((l) => l.startsWith("busy false")).at(-1);
		};
		const error = { stopReason: "error", errorMessage: "503: overloaded" };
		expect(turn([{ stopReason: "toolUse" }, error])).toBe("busy false (503: overloaded)");
		// The error does not outlive its turn.
		expect(turn([{ stopReason: "stop" }])).toBe("busy false");
		expect(turn([error, { stopReason: "stop" }])).toBe("busy false");
		expect(turn([error], { aborted: true })).toBe("busy false");
		expect(turn([])).toBe("busy false");
	});

	it("a resumed coordinator turn starts with the note, then the posts of the failed one", async () => {
		const f = fakePi();
		await f.swarmPlan();
		const resumed = "Your last turn stopped early because the model's API failed (503 overloaded).";
		const post: BoardEntry = {
			seq: 9,
			ts: 0,
			from: "verifier",
			to: ["coordinator"],
			kind: "message",
			text: "signed off",
		};
		f.seen.opts!.onSessionPosts!([post], { triggerTurn: true, resumed });
		expect(f.messages.at(-1)?.content).toMatch(
			/^Your last turn stopped early .*\n\nBoard posts for you \(@coordinator\), that turn's again and any since:\n\n[\s\S]*signed off/,
		);
		// A failed turn the user started may have had no posts.
		f.seen.opts!.onSessionPosts!([], { triggerTurn: true, resumed });
		expect(f.messages.at(-1)?.content).toBe(resumed);
	});

	it("the planning turn holds its slot and is charged before members start", async () => {
		const f = fakePi();
		// swarm_plan runs inside a coordinator turn that began before any swarm existed.
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("message_end")?.(
			{ message: { role: "assistant", usage: { input: 1000, output: 100, cost: { total: 0.25 } } } },
			f.ctx,
		);
		await f.swarmPlan();
		const start = f.log.indexOf("start gguf-peek");
		expect(f.log.indexOf("busy true")).toBeGreaterThanOrEqual(0);
		expect(f.log.indexOf("busy true")).toBeLessThan(start);
		expect(f.log.indexOf("usage 0.25")).toBeLessThan(start);
	});

	it("the run's coordinator usage is its session's since the turn that started it, cache and compaction included", async () => {
		const f = fakePi();
		const msg = (usage: object) => ({ type: "message", message: { role: "assistant", usage } });
		const u = (input: number, cacheRead: number, cacheWrite: number, output: number, total: number) => ({
			input,
			cacheRead,
			cacheWrite,
			output,
			cost: { total },
		});
		// Earlier chat in the session is not the run's.
		f.session.push(msg(u(5000, 0, 0, 500, 1)));
		f.handlers.get("agent_start")?.({}, f.ctx);
		// The planning turn, which started the run, is.
		f.session.push(msg(u(100, 800, 50, 20, 0.1)));
		await f.swarmPlan();
		f.session.push(msg(u(200, 1600, 0, 40, 0.2)));
		f.session.push({ type: "compaction", usage: u(3000, 0, 0, 300, 0.3) });
		f.session.push({ type: "message", message: { role: "user" } });
		const usage = f.seen.opts!.sessionUsage!();
		expect(usage).toMatchObject({ input: 3300, cacheRead: 2400, cacheWrite: 50, output: 360 });
		expect(usage.costUsd).toBeCloseTo(0.6, 9);
		// Compaction is charged to the running swarm as it happens.
		f.handlers.get("session_compact")?.({ compactionEntry: { usage: u(10, 0, 0, 1, 0.05) } }, f.ctx);
		expect(f.log).toContain("usage 0.05");
	});

	it("usage from the turn that finishes the swarm still reaches it", async () => {
		const f = fakePi();
		f.handlers.get("agent_start")?.({}, f.ctx);
		await f.swarmPlan();
		await f.tool("swarm_finish", { summary: "done" });
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.5 } } } }, f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.log).toContain("usage 0.5");
		// After that turn settles, later chat is not charged to the finished swarm.
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.75 } } } }, f.ctx);
		expect(f.log).not.toContain("usage 0.75");
	});

	it("a run that ends on its own while the coordinator is idle takes nothing from later chat", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.seen.endOnItsOwn!();
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.9 } } } }, f.ctx);
		f.handlers.get("session_compact")?.({ compactionEntry: { usage: { cost: { total: 0.4 } } } }, f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.log).not.toContain("usage 0.9");
		expect(f.log).not.toContain("usage 0.4");
		expect(f.log.filter((l) => l === "busy true")).toEqual([]);
	});

	it("the plan card, briefs included, is on screen while the Start prompt is open", async () => {
		const f = fakePi();
		const tool = f.tools.get("swarm_plan")!;
		let atPrompt = "";
		f.answer((c) => {
			// What the transcript holds as the user decides: the messages Pi has drawn so far, and
			// this call's tool row with its latest partial result.
			atPrompt = [
				...f.messages.flatMap((m) => renderMessage(f, m)),
				...renderTool(tool, f.planArgs(), f.updates.at(-1), true),
			].join("\n");
			return c[0];
		});
		const r = await f.swarmPlan();
		for (const m of f.planArgs().members) {
			expect(atPrompt).toContain(`@${m.id}`);
			expect(atPrompt).toContain(m.brief.replace(/`/g, "").slice(0, 24));
		}
		// Once started, the row's final result is the card on one line, and no message repeats it.
		expect(f.messages.filter((m) => m.customType === "swarm-plan")).toEqual([]);
		const row = renderTool(tool, f.planArgs(), r, false).filter((l) => l.trim());
		expect(row).toHaveLength(1);
		expect(row[0]).toContain("swarm_plan gguf-peek");
		expect(row[0]).toContain("ctrl+o to expand");
	});

	it("/swarm demo plan and /swarm plan <file> show the card as a message before Start", async () => {
		const f = fakePi();
		const cards: number[] = [];
		f.answer((c) => {
			cards.push(f.messages.filter((m) => m.customType === "swarm-plan").length);
			return c.at(-1);
		});
		await f.commands.get("swarm")?.handler("demo plan", f.ctx);
		writeFileSync(join(f.ctx.cwd, "plan.json"), JSON.stringify(f.planArgs()));
		await f.commands.get("swarm")?.handler("plan plan.json", f.ctx);
		expect(cards).toEqual([1, 2]);
		expect(f.updates).toEqual([]);
		// No agent waits with the work, so there is none to do it here instead.
		expect(f.selects.flat().filter((c) => c.startsWith("Do it in this session"))).toEqual([]);
	});

	it("a second plan opens pending and expanded; the first card stays started", async () => {
		const f = fakePi();
		await f.swarmPlan("First goal");
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		const first = f.updates.at(-1)!;
		const tool = f.tools.get("swarm_plan")!;
		let secondCard: string[] = [];
		f.answer((c) => {
			// Render the new card while its confirmation is still open.
			secondCard = renderTool(tool, f.planArgs("Second goal"), f.updates.at(-1), true);
			return c.at(-1);
		});
		await f.swarmPlan("Second goal");
		expect(secondCard.join("\n")).toContain("Second goal");
		expect(secondCard.join("\n")).not.toContain("ctrl+o to expand");
		// The first card is the first call's final result, which records that it started.
		const started = renderTool(
			tool,
			f.planArgs("First goal"),
			{ ...first, details: { ...(first.details as object), outcome: "started" } },
			false,
		).filter((l) => l.trim());
		expect(started).toHaveLength(1);
		expect(started[0]).toContain("ctrl+o to expand");
	});

	it("Cancel starts nothing and tells the coordinator", async () => {
		const f = fakePi();
		f.answer((c) => c.at(-1));
		const r = await f.swarmPlan();
		expect(r.content[0]?.text).toMatch(/cancelled/);
		expect(renderTool(f.tools.get("swarm_plan")!, f.planArgs(), r, false).at(-1)).toBe("Cancelled");
		expect(f.log).not.toContain("start gguf-peek");
		expect(f.widgets.get("swarm-tray")).toBeUndefined();
		await f.commands.get("swarm")?.handler("board", f.ctx);
		expect(f.notes.at(-1)).toMatch(/No swarm is running/);
	});

	it("a stall posts an alert and leaves triage closed by default", async () => {
		const f = fakePi();
		let opened = 0;
		f.ctx.ui.custom = async () => {
			opened++;
			return undefined;
		};
		await f.commands.get("swarm")?.handler("demo stall", f.ctx);
		expect(f.messages.at(-1)?.content).toContain("Press alt+t or run /swarm triage");
		expect(opened).toBe(0);
		expect(f.status.get("swarm")).toContain("stall");
	});

	it("shows a member's post to the user in the session", async () => {
		const f = fakePi();
		await f.swarmPlan();
		const post = { seq: 4, ts: Date.now(), from: "worker-1", to: ["user"], kind: "message", text: "Which Python?" };
		f.seen.opts!.onUserPost!(post as BoardEntry);
		const m = f.messages.at(-1)!;
		expect(m).toMatchObject({ customType: "swarm", display: true });
		expect(m.content).toMatch(/^\*\*@worker-1 → you \(@user\) · #4 · \d\d:\d\d\*\* Which Python\?$/);
	});

	it("triage actions go to the running swarm", async () => {
		const f = fakePi();
		await f.swarmPlan();
		// The fake swarm's snapshot has no stall; triage says so instead of opening.
		await f.commands.get("swarm")?.handler("triage", f.ctx);
		expect(f.notes.at(-1)).toMatch(/No stall right now/);
	});

	it("/swarm stop stops the swarm, clears the tray and keeps the board", async () => {
		const f = fakePi();
		await f.swarmPlan();
		await f.commands.get("swarm")?.handler("stop @worker-1", f.ctx);
		expect(f.notes.at(-1)).toBe("Stopped @worker-1");
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		expect(f.log).toContain("stop");
		expect(f.widgets.get("swarm-tray")).toBeUndefined();
		expect(f.notes.at(-1)).toContain("board, branches and any dirty worktrees are kept");
	});

	it("/swarm stop on a fixture keeps the board", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("demo running", f.ctx);
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		expect(f.widgets.get("swarm-tray")).toBeUndefined();
		expect(f.status.get("swarm")).toContain("stopped");
		expect(f.notes.at(-1)).toContain("board and worktrees are kept");
	});
});

// Load the extension in the real Pi CLI (RPC mode) and check /swarm is registered. No model calls.
describe("loads in real Pi", () => {
	it("pi --mode rpc -e src/index.ts lists the swarm command", async () => {
		const cli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
		const home = mkdtempSync(join(tmpdir(), "swarm-pi-home-"));
		const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "-e", resolve("src/index.ts")], {
			cwd: home,
			env: { PATH: process.env.PATH, HOME: home, PI_OFFLINE: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let buf = "";
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		const names = await new Promise<string[]>((res, rej) => {
			const timer = setTimeout(() => rej(new Error(`timeout; stderr: ${stderr}`)), 30_000);
			child.stdout.on("data", (d) => {
				buf += d;
				let i = buf.indexOf("\n");
				while (i >= 0) {
					const line = buf.slice(0, i);
					buf = buf.slice(i + 1);
					i = buf.indexOf("\n");
					try {
						const rec = JSON.parse(line);
						if (rec.type === "response" && rec.command === "get_commands") {
							clearTimeout(timer);
							res(rec.data.commands.map((c: { name: string }) => c.name));
						}
					} catch {}
				}
			});
			child.on("exit", (code) => rej(new Error(`pi exited ${code}; stderr: ${stderr}`)));
			child.stdin.write(`${JSON.stringify({ id: "1", type: "get_commands" })}\n`);
		});
		child.stdin.end();
		child.kill("SIGTERM");
		expect(names).toContain("swarm");
	}, 40_000);
});

describe("the work of the session's teammates", () => {
	it("is closed to its agent as to any other, while the swarm runs", async () => {
		const f = fakePi();
		const read = (toolName: string, input: Record<string, unknown>) =>
			(f.handlers.get("tool_call")!({ toolName, input }, f.ctx) as unknown as { reason?: string } | undefined)?.reason;
		const theirs = "/run/worktrees/worker-1/a.py";
		expect(read("read", { path: theirs })).toBeUndefined();
		await f.swarmPlan();
		f.seen.closed = {
			work: (abs) => (abs.startsWith("/run/worktrees/worker-1") ? `${abs} is @worker-1's work` : undefined),
			commits: (words) => (words.includes("swarm/run/worker-1") ? "that is @worker-1's work alone" : undefined),
		};
		f.handlers.get("agent_start")?.({}, f.ctx);
		expect(read("read", { path: theirs })).toBe(`Refused: ${theirs} is @worker-1's work`);
		expect(read("grep", { pattern: "x", path: "/run/worktrees/worker-1" })).toContain("is @worker-1's work");
		expect(read("bash", { command: `cat ${theirs}` })).toBe(`Refused: ${theirs} is @worker-1's work`);
		expect(read("bash", { command: "git show swarm/run/worker-1" })).toBe("Refused: that is @worker-1's work alone");
		for (const command of ["git log --oneline -3", "cat README.md"]) expect(read("bash", { command })).toBeUndefined();
		// Once the run is over, nobody can be asked for a copy any more.
		await f.tool("swarm_finish", { summary: "merged" });
		expect(read("read", { path: theirs })).toBeUndefined();
	});

	it("is said where to find once it was sent, and shared by the agent's own post", async () => {
		const f = fakePi();
		await f.swarmPlan();
		await f.tool("post_message", { text: "@worker-1 let us work there", share: "docs" });
		expect(f.seen.drafts?.at(-1)).toEqual({ text: "@worker-1 let us work there", share: "docs" });
	});
});

describe("a coordinator waiting for members", () => {
	type Result = { content: { text: string }[]; terminate?: boolean };
	type Blocked = { block: boolean; reason: string; terminate?: boolean } | undefined;

	it("is told to end its turn when read_board finds nothing new, and the third wait (reads or sleeps) ends it", async () => {
		// The real run: read_board, bash sleep, read_board… hundreds of times in one turn.
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		const call = (command: string) =>
			f.handlers.get("tool_call")?.({ toolName: "bash", input: { command } }, f.ctx) as unknown as Blocked;
		const first = (await f.tool("read_board", {})) as Result;
		expect(first.content[0]?.text).toMatch(/^No posts after #0\. Do not poll the board or sleep to wait/);
		expect(first.content[0]?.text).toContain("End your turn now.");
		expect(first.terminate).toBeUndefined();
		// Other commands run; a sleep is refused and counts as a wait.
		expect(call("git log --oneline")).toBeUndefined();
		const slept = call("sleep 30 && git log");
		expect(slept).toMatchObject({ block: true });
		expect(slept?.reason).toMatch(/^Not run: sleeping does not bring members' posts sooner\./);
		expect(slept?.terminate).toBeUndefined();
		const third = (await f.tool("read_board", {})) as Result;
		expect(third.terminate).toBe(true);
		expect(third.content[0]?.text).toContain("That is 3 waits in this turn with nothing new");
		expect(third.content[0]?.text).toContain("Your turn ends here.");
		// Every later call in the turn is refused, and asks to end it.
		const after = f.handlers.get("tool_call")?.({ toolName: "read", input: {} }, f.ctx) as unknown as Blocked;
		expect(after).toMatchObject({ block: true, terminate: true });
		expect(after?.reason).toMatch(/^Not run: your turn is over\./);
		// A new turn starts a new count, and a read that finds posts is not a wait.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		f.handlers.get("agent_start")?.({}, f.ctx);
		await f.tool("post_message", { text: "@worker-1 status?" });
		const fresh = (await f.tool("read_board", {})) as Result;
		expect(fresh.terminate).toBeUndefined();
		expect(fresh.content[0]?.text).not.toContain("Do not poll");
		// The third sleep ends the turn too.
		expect(call("sleep 5")?.terminate).toBeUndefined();
		expect(call("while true; do sleep 2; done")?.terminate).toBeUndefined();
		expect(call("sleep 0.5")).toMatchObject({ block: true, terminate: true });
		// And so does its third try at the members' work, which no post can stop while its turn goes on.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		f.handlers.get("agent_start")?.({}, f.ctx);
		const write = () =>
			f.handlers.get("tool_call")?.({ toolName: "write", input: { path: "a.py" } }, f.ctx) as unknown as Blocked;
		for (let i = 0; i < 2; i++) {
			const tried = write();
			expect(tried?.reason).toMatch(/^Refused: the swarm that is running .* only when the user asks you to\.$/);
			expect(tried?.terminate).toBeUndefined();
		}
		const last = write();
		expect(last).toMatchObject({ block: true, terminate: true });
		expect(last?.reason).toContain("That is 3 calls in this turn that brought nothing: members' posts reach you only");
	});

	it("tells sleeps from other commands by the commands bash runs, not the text", () => {
		for (const c of [
			"sleep 30",
			"sleep 0.5",
			"cd x && sleep 2",
			"while :; do sleep 5; done",
			"(sleep 1)",
			// An absolute path, a variable or a quoted duration, a wrapper, a substitution, a pipe.
			"/bin/sleep 30",
			"/usr/bin/sleep 1",
			'sleep "$DELAY"',
			"sleep $((N * 2))",
			"D=3 sleep $D",
			"timeout=5; command sleep 2",
			"echo $(sleep 2)",
			"git log | sleep 1",
			"if true; then sleep 1; fi",
			// Wrappers, with their options skipped.
			"command -- sleep 30",
			"command -p sleep 30",
			"command -v sleep; sleep 30",
			"command -- -v 2>/dev/null; command -p sleep 1",
			"env -i sleep 30",
			"env -u HOME A=1 sleep 30",
			"/usr/bin/env -- sleep 30",
			"time -p sleep 30",
			"exec -a waiter sleep 30",
			"nohup -- sleep 30",
		])
			expect(isSleep(c), c).toBe(true);
		for (const c of [
			"sleepy 3",
			"git log",
			"echo asleep 3",
			"python3 sleep.py",
			// The word sleep as data: quoted, an argument, a comment, a here-document.
			"printf 'example: sleep 30\\n'",
			"rg ' sleep 30' src",
			'grep -rn "sleep 5" .',
			"echo sleep 30",
			"git log # then sleep 30",
			"cat <<EOF\nsleep 30\nEOF",
			// A wrapper's option value is not the command.
			"exec -a sleep true",
			"env -u sleep true",
			// command -v / -V only looks the command up, alone or with other flags.
			"command -v sleep",
			"command -V sleep",
			"command -pv sleep",
			"command -p -v sleep",
			"command -v sleep && echo found",
		])
			expect(isSleep(c), c).toBe(false);
	});

	it("returns every page whole, and counts reading the same position again with nothing newer as a wait", async () => {
		// Review of #26: read_board({after: 0}) returned the same page every time, and never counted.
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		for (const t of ["one", "two", "three"]) await f.tool("post_message", { text: t });
		const page = async (params: { after?: number; limit?: number }) => {
			const r = (await f.tool("read_board", params)) as Result;
			return { text: r.content[0]?.text ?? "", terminate: r.terminate };
		};
		// Paging through history, one post at a time, moves forward: not a wait.
		for (const [after, post] of [
			[0, "one"],
			[1, "two"],
			[2, "three"],
		] as const) {
			const r = await page({ after, limit: 1 });
			expect(r.text, `after ${after}`).toContain(post);
			expect(r.text).not.toContain("Do not poll");
		}
		// The whole board, then the same page again with nothing newer: the posts, and a wait.
		expect((await page({ after: 0 })).text).not.toContain("Do not poll");
		const again = await page({ after: 0 });
		expect(again.text).toContain("three");
		expect(again.text).toContain("You read this same page earlier in this turn, and nothing has been posted since.");
		expect(again.text).toContain("Do not poll");
		expect(again.terminate).toBeUndefined();
		// A new post moves that position forward: not a wait.
		await f.tool("post_message", { text: "four" });
		expect((await page({ after: 0 })).text).not.toContain("Do not poll");
		// Two more polls: the third wait ends the turn, still with the page's posts.
		expect((await page({ after: 0 })).terminate).toBeUndefined();
		const third = await page({ after: 0 });
		expect(third.terminate).toBe(true);
		expect(third.text).toContain("four");
		expect(third.text).toContain("That is 3 waits in this turn with nothing new");
	});

	it("pages through history it has read before, in a later turn, with each page's posts", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		for (const t of ["one", "two", "three"]) await f.tool("post_message", { text: t });
		for (const after of [0, 1, 2]) await f.tool("read_board", { after, limit: 1 });
		f.handlers.get("agent_settled")?.({}, f.ctx);
		// A later turn reads the same history again, page by page: each comes back whole, none is a wait.
		f.handlers.get("agent_start")?.({}, f.ctx);
		for (const [after, post] of [
			[0, "one"],
			[1, "two"],
			[2, "three"],
		] as const) {
			const r = (await f.tool("read_board", { after, limit: 1 })) as Result;
			expect(r.content[0]?.text, `after ${after}`).toContain(post);
			expect(r.content[0]?.text).not.toContain("Do not poll");
			expect(r.terminate).toBeUndefined();
		}
	});

	it("leaves bash sleeps alone when no swarm runs", async () => {
		const f = fakePi();
		f.handlers.get("agent_start")?.({}, f.ctx);
		expect(f.handlers.get("tool_call")?.({ toolName: "bash", input: { command: "sleep 1" } }, f.ctx)).toBeUndefined();
	});
});

describe("the turn-end abort and the user's queued input", () => {
	// Pi's terminal UI on an extension's abort: queued messages leave the queue and go back into the
	// editor, ahead of what is typed there (interactive-mode restoreQueuedMessagesToEditor).
	function tui(f: ReturnType<typeof fakePi>, editor: string, queue: string[]) {
		const state = { editor, queue, aborts: 0 };
		Object.assign(f.ctx, {
			mode: "tui",
			hasPendingMessages: () => state.queue.length > 0,
			abort: () => {
				state.aborts++;
				const queued = state.queue.splice(0).join("\n\n");
				state.editor = [queued, state.editor].filter((t) => t.trim()).join("\n\n");
			},
		});
		Object.assign(f.ctx.ui, {
			getEditorText: () => state.editor,
			setEditorText: (t: string) => {
				state.editor = t;
			},
		});
		return state;
	}

	/** A turn that a swarm tool ended, then two replies with calls Pi ran anyway: the fallback aborts. */
	async function abortedTurn(f: ReturnType<typeof fakePi>) {
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.seen.refusal = { refused: "swarm_finish refused again", endTurn: true };
		await f.tool("swarm_finish", { summary: "done" });
		const malformed = { toolResults: [{ content: [{ type: "text", text: "Validation failed for tool read_board" }] }] };
		f.handlers.get("turn_end")?.(malformed, f.ctx);
		f.handlers.get("turn_end")?.(malformed, f.ctx);
	}

	it("sends the user's queued messages once the aborted turn settles, and leaves the editor as it was", async () => {
		const f = fakePi();
		const state = tui(f, "half-typed", ["@worker-1 also add a README", "and a LICENSE"]);
		const before = f.userMessages.length;
		await abortedTurn(f);
		expect(state.aborts).toBe(1);
		expect(state.editor).toBe("half-typed");
		expect(f.userMessages).toHaveLength(before);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages.slice(before)).toEqual(["@worker-1 also add a README\n\nand a LICENSE"]);
		// They are the user's words, whoever sends them: that turn may write what they ask for.
		const write = { toolName: "write", input: { path: "LICENSE" } };
		expect(f.handlers.get("tool_call")!(write, f.ctx)).toBeUndefined();
		expect(f.notes.at(-1)).toBe("swarmfs ended that turn; your queued message is sent now.");
		// Only once.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(before + 1);
	});

	it("with an empty editor, sends the queued messages and leaves it empty", async () => {
		const f = fakePi();
		const state = tui(f, "", ["@verifier run it again"]);
		const before = f.userMessages.length;
		await abortedTurn(f);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(state.editor).toBe("");
		expect(f.userMessages.slice(before)).toEqual(["@verifier run it again"]);
	});

	it("tells the user when the queued messages cannot be told apart from the editor's text", async () => {
		const f = fakePi();
		const state = tui(f, "typed", ["queued"]);
		// The editor changes some other way as the abort restores the queue.
		const abort = (f.ctx as unknown as { abort: () => void }).abort;
		(f.ctx as unknown as { abort: () => void }).abort = () => {
			abort();
			state.editor = `${state.editor} and more`;
		};
		const before = f.userMessages.length;
		await abortedTurn(f);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(before);
		expect(state.editor).toBe("queued\n\ntyped and more");
		expect(f.notes.at(-1)).toMatch(/your queued message was moved back to the editor: press Enter to send it/);
	});

	it("with nothing queued, only aborts", async () => {
		const f = fakePi();
		const state = tui(f, "typed", []);
		const before = f.userMessages.length;
		await abortedTurn(f);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(state.aborts).toBe(1);
		expect(state.editor).toBe("typed");
		expect(f.userMessages).toHaveLength(before);
	});

	describe("a coordinator turn whose model goes silent in the middle of a reply", () => {
		const silent = "the model stopped answering (nothing for 4 min in the middle of a reply)";
		/** Pi's events of a turn whose reply begins; the test then lets time pass. */
		const begin = (f: ReturnType<typeof fakePi>) => {
			f.handlers.get("agent_start")?.({ type: "agent_start" }, f.ctx);
			const piece = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Let me" } };
			f.handlers.get("message_update")?.(piece, f.ctx);
		};
		/** What Pi sends once the turn is aborted, by swarmfs or by the user. */
		const abortEnds = (f: ReturnType<typeof fakePi>) => {
			const message = { role: "assistant", stopReason: "aborted", errorMessage: "Request was aborted" };
			f.handlers.get("message_end")?.({ type: "message_end", message }, f.ctx);
			f.handlers.get("agent_settled")?.({ type: "agent_settled", aborted: true }, f.ctx);
		};
		const lastEnd = (f: ReturnType<typeof fakePi>) => f.log.filter((l) => l.startsWith("busy false")).at(-1);
		const timed = (test: (f: ReturnType<typeof fakePi>) => Promise<void>) => async () => {
			const f = fakePi();
			vi.useFakeTimers();
			try {
				await test(f);
			} finally {
				vi.useRealTimers();
			}
		};

		it(
			"is ended and reported as failed, and what the user typed and queued is kept",
			timed(async (f) => {
				const state = tui(f, "half-typed", ["@worker-1 also add a README"]);
				await f.swarmPlan();
				const before = f.userMessages.length;
				begin(f);
				vi.advanceTimersByTime(239_000);
				expect(state.aborts).toBe(0);
				vi.advanceTimersByTime(1000);
				expect(state.aborts).toBe(1);
				abortEnds(f);
				expect(lastEnd(f)).toBe(`busy false (${silent})`);
				expect(state.editor).toBe("half-typed");
				expect(f.userMessages.slice(before)).toEqual(["@worker-1 also add a README"]);
				// The next turn starts clean: the user's own abort is not reported.
				begin(f);
				vi.advanceTimersByTime(60_000);
				abortEnds(f);
				expect(lastEnd(f)).toBe("busy false");
				vi.advanceTimersByTime(600_000);
				expect(state.aborts).toBe(1);
			}),
		);

		it(
			"is left alone when no swarm runs, before one starts and after it ended",
			timed(async (f) => {
				const state = tui(f, "", []);
				begin(f);
				vi.advanceTimersByTime(600_000);
				abortEnds(f);
				await f.swarmPlan();
				// The run ends (its time limit, say) while the coordinator's reply hangs.
				begin(f);
				f.seen.endOnItsOwn!();
				vi.advanceTimersByTime(600_000);
				expect(state.aborts).toBe(0);
				abortEnds(f);
				expect(lastEnd(f)).toBe("busy false");
			}),
		);

		it(
			"is left to Pi with modelSilenceS 0 in the project's settings",
			timed(async (f) => {
				const state = tui(f, "", []);
				mkdirSync(join(f.ctx.cwd, ".pi"));
				writeFileSync(join(f.ctx.cwd, ".pi", "swarm.json"), JSON.stringify({ modelSilenceS: 0 }));
				f.handlers.get("session_start")?.({}, f.ctx);
				await f.swarmPlan();
				begin(f);
				vi.advanceTimersByTime(3_600_000);
				expect(state.aborts).toBe(0);
			}),
		);
	});
});

describe("finishing and planning", () => {
	it("a refusal that cannot change within the turn ends it", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.seen.refusal = { refused: "swarm_finish refused again", endTurn: true };
		const r = (await f.tool("swarm_finish", { summary: "done" })) as { terminate?: boolean };
		expect(r.terminate).toBe(true);
	});

	it("a planning turn without swarm_plan is nudged once, then the user is told", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(2);
		expect(f.userMessages[1]).toMatch(/call the swarm_plan tool now/);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(2);
		expect(f.notes.at(-1)).toMatch(/did not propose a plan \(no swarm_plan call\).*\/swarm Build gguf-peek again/);
		// Later turns are left alone.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.notes.filter((n) => n.includes("did not propose a plan"))).toHaveLength(1);
	});

	it("a planning turn the model's API failed says so, not that the model proposed no plan", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		const fail = () => {
			const message = { role: "assistant", stopReason: "error", errorMessage: '503: {"message":"Overloaded"}' };
			f.handlers.get("message_end")?.({ message }, f.ctx);
			f.handlers.get("agent_settled")?.({}, f.ctx);
		};
		fail();
		// The one reminder is a second try.
		expect(f.userMessages).toHaveLength(2);
		fail();
		expect(f.userMessages).toHaveLength(2);
		expect(f.notes.at(-1)).toBe(
			"The model's API failed (503 Overloaded) before the model proposed a plan, so no swarm was started. Run /swarm Build gguf-peek again once it answers.",
		);
	});

	it("the turn that plans a swarm writes no file: the members start from the last commit, without it", async () => {
		const f = fakePi({ always: false });
		const call = (toolName: string, input: Record<string, string> = { path: "answer.txt" }) =>
			f.handlers.get("tool_call")!({ toolName, input }, f.ctx) as unknown as
				| { block: boolean; reason: string }
				| undefined;
		const run = (command: string) => call("bash", { command });
		// Without a swarm to plan, this session's agent writes as it likes.
		expect(call("write")).toBeUndefined();
		expect(run("echo 5 > answer.txt")).toBeUndefined();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		for (const held of [
			call("write"),
			call("edit"),
			// Nor one that is for agents: the members would start without it.
			call("write", { path: "AGENTS.md" }),
			run("echo 5 > answer.txt"),
		]) {
			expect(held).toMatchObject({ block: true });
			expect(held?.reason).toMatch(/^Refused: this turn only plans the swarm, .* Call swarm_plan now\.$/);
		}
		expect(call("read")).toBeUndefined();
		expect(run("git status && python3 answer.py > /dev/null")).toBeUndefined();
		// The reminder is still for the plan. Once there is one, the work is the run's until it is over.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(call("write")).toMatchObject({ block: true });
		await f.swarmPlan();
		expect(call("write")?.reason).toMatch(/^Refused: the swarm that is running does the work/);
		await f.commands.get("swarm")!.handler("stop", f.ctx);
		expect(call("write")).toBeUndefined();
	});

	it("a planning turn that calls swarm_plan is not nudged", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		await f.swarmPlan();
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(1);
		expect(f.notes.some((n) => n.includes("did not propose a plan"))).toBe(false);
	});

	it("/swarm plan without a file shows its usage", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("plan", f.ctx);
		await f.commands.get("swarm")?.handler("plan   ", f.ctx);
		expect(f.notes).toHaveLength(2);
		expect(f.notes[0]).toMatch(/^Usage: \/swarm plan <file>/);
	});

	it("absolute paths into the repository in briefs become repo-relative", async () => {
		const f = fakePi();
		const root = realpathSync(f.ctx.cwd);
		await f.tool("swarm_plan", {
			id: "hello",
			goal: "hello",
			members: [
				{ id: "worker-1", role: "worker", brief: `Create ${root}/hello.txt with one line` },
				{ id: "verifier", role: "verifier", brief: "Check hello.txt" },
			],
		});
		const started = f.seen.opts!.plan.members.find((m) => m.id === "worker-1")!;
		expect(started.brief).toBe("Create hello.txt with one line");
		expect(f.notes.some((n) => n.includes("Rewrote absolute paths") && n.includes("@worker-1"))).toBe(true);
	});
});

describe("a run without a coordinator", () => {
	it("is a choice when it starts, and this session's agent takes part in it under its own name", async () => {
		const f = fakePi();
		choose(f, "Run it without a coordinator", "Start");
		f.handlers.get("agent_start")?.({}, f.ctx);
		const r = await f.swarmPlan();
		expect(f.selects.at(-1)).toContain("Coordinate it from this session");
		const { plan, policy, sessionUsage } = f.seen.opts! as Parameters<SwarmFactory>[0] & {
			sessionUsage?: unknown;
		};
		expect(plan.noCoordinator).toBe(true);
		expect(plan.members.map((m) => m.role)).toEqual(["session", "worker", "worker", "verifier", "monitor"]);
		expect(plan.members[0]!.id).toBe("default");
		expect(policy.coordinator).toBe(false);
		// It is no new agent for Start to make: Pi is open as it already.
		expect(f.selects.at(-1)![0]).toContain("spawns 3 Pi members");
		expect(f.selects.at(-1)![0]).not.toContain("@default");
		expect(r.content[0]!.text).toMatch(
			/^Beside this session, a swarm is working on this goal: .*\n\n Started swarm gguf-peek \(gguf-peek-run\) without a coordinator\. Its briefs are the user's/s,
		);
		expect(r.content[0]!.text).toContain("You are @default on their board");
		expect(r.content[0]!.text).toContain("The user writes to an agent by its name, such as @worker-1.");
		expect(r.content[0]!.text).not.toMatch(/swarm_finish|You are the coordinator/);
		// It has what any agent has on the board, and no other tool of a coordinator's.
		const tools = f.active().filter((t) => !["read", "bash", "swarm_plan"].includes(t));
		expect(tools.sort()).toEqual(["post_message", "read_board", "suggest_agent", "whois"]);
		// The run hears of its turns, and tells which are its own (controller.ts sessionAtWork). What the turn
		// runs is this session's, as in any other.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		f.handlers.get("agent_start")?.({}, f.ctx);
		const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } };
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage } }, f.ctx);
		expect(f.handlers.get("tool_call")?.({ toolName: "bash", input: { command: "sleep 5" } }, f.ctx)).toBeUndefined();
		expect(sessionUsage).toBeUndefined();
		const started = ["busy true", "usage 0", "start gguf-peek"];
		expect(f.log).toEqual([...started, "usage 0", "busy false", "busy true", "usage 0.25"]);
		// The board has nothing new: it is told to stop looking, since what is for it wakes it.
		const poll = async () => (await f.tool("read_board", {})).content[0]!.text;
		expect(await poll()).toContain(
			"Do not poll the board to wait: what is written to you there starts a new turn here, once this one ends. End your turn now.",
		);
		await poll();
		expect(await poll()).toMatch(/That is 3 waits in this turn with nothing new\. Your turn ends here\.$/);
	});

	it("says in the session how it ended, by itself or by its time limit", async () => {
		const f = fakePi();
		choose(f, "Run it without a coordinator", "Start");
		await f.swarmPlan();
		const end = f.seen.opts!.onEnd as (r: object) => void;
		const totals = { ...ZERO_USAGE, costUsd: 0.5 };
		end({ outcome: "done", totals, summary: "- @worker-1, #1: reader.py reads the rows." });
		expect(f.messages.at(-1)).toMatchObject({
			customType: "swarm",
			content: "**The swarm is done** · $0.500\n\n- @worker-1, #1: reader.py reads the rows.",
		});
		const checkout = { root: "/r", changes: ["a new branch"] };
		end({ outcome: "stopped", totals, summary: "Time limit reached", checkout });
		expect(f.messages.at(-1)!.content).toBe("**The swarm has stopped** · $0.500\n\nTime limit reached");
		expect(f.notes.at(-1)).toContain("a new branch");
		expect(f.userMessages).toEqual([]);
	});

	it("is what every run is when the user has set that, unless they choose otherwise as it starts", async () => {
		const f = fakePi({ coordinator: false });
		await f.commands.get("swarm")!.handler("Build gguf-peek", f.ctx);
		expect(f.userMessages[0]).toContain("no coordinator");
		choose(f, "Coordinate it from this session", "Start");
		const r = await f.swarmPlan();
		expect(f.selects[0]).toContain("Coordinate it from this session");
		expect(f.seen.opts!.plan.noCoordinator).toBeUndefined();
		expect(f.seen.opts!.plan.members[0]!.id).toBe("coordinator");
		expect(f.seen.opts!.policy.coordinator).toBe(true);
		expect(f.active()).toEqual(expect.arrayContaining(["post_message", "read_board", "swarm_finish", "whois"]));
		expect(r.content[0]!.text).toContain("swarm_finish");
		// The next one, without a coordinator again, takes its tools away.
		await f.commands.get("swarm")!.handler("stop", f.ctx);
		f.answer((choices) => choices[0]);
		await f.swarmPlan();
		expect(f.seen.opts!.plan.noCoordinator).toBe(true);
		for (const t of ["post_message", "read_board", "whois"]) expect(f.active()).toContain(t);
		expect(f.active()).not.toContain("swarm_finish");
	});

	it("brings this session's agent what is written to it, and posts and suggests in its name", async () => {
		const f = fakePi();
		choose(f, "Run it without a coordinator", "Start");
		await f.swarmPlan();
		const post = {
			seq: 5,
			ts: 0,
			from: "worker-1",
			to: ["default"],
			kind: "message",
			text: "@default tabs?",
		} as BoardEntry;
		f.seen.opts!.onSessionPosts!([post], { triggerTurn: true });
		const sent = f.messages.at(-1)!.content;
		expect(sent).toMatch(/^Board posts for you \(@default\):\n\n.*@worker-1.*tabs\?/s);
		expect(sent).toMatch(
			/\n\nThese posts come from the swarm's board, not from the user\. .* tell the user in a line what it was about\.$/,
		);
		await f.tool("post_message", { text: "@worker-1 tabs" });
		expect(f.log.at(-1)).toBe("post @worker-1 tabs");
		f.answer((choices) => choices[0]);
		const by: unknown[] = [];
		f.seen.suggestions!.suggest = (id) => {
			by.push(id);
			return "asked" as never;
		};
		await f.tool("suggest_agent", { id: "docs", role: "worker", brief: "Write the README", why: "nobody does" });
		expect(by).toEqual(["default"]);
	});

	it("takes part as the agent that Pi was opened as, whose name no member may have", async () => {
		const f = openedAs("eva");
		await f.commands.get("swarm")!.handler("Build it", f.ctx);
		expect(f.userMessages.at(-1)).toContain("You are @eva yourself, in this session, so no member may have that id.");
		const args = f.planArgs();
		await expect(
			f.tool("swarm_plan", { ...args, members: args.members.map((m, i) => (i ? m : { ...m, id: "Eva" })) }),
		).rejects.toThrow("@eva is the agent of the user's own session: give the member another id");
		choose(f, "Run it without a coordinator", "Start");
		await f.swarmPlan();
		const { plan } = f.seen.opts!;
		expect([plan.session, plan.members[0]!.id, plan.members[0]!.role]).toEqual(["eva", "eva", "session"]);
	});

	it("starts again from its plan.json as it was, and that starts no turn of this session's", async () => {
		const f = fakePi();
		const file = join(f.ctx.cwd, "plan.json");
		writeFileSync(file, JSON.stringify({ ...f.planArgs(), noCoordinator: true }));
		await f.commands.get("swarm")!.handler("plan plan.json", f.ctx);
		expect(f.seen.opts!.plan.noCoordinator).toBe(true);
		expect(f.userMessages).toEqual([]);
		expect(f.messages.at(-1)!.content).toMatch(/\n\n Started swarm gguf-peek .* without a coordinator/);
	});
});

describe("swarm workspaces with and without git", () => {
	const notRepo = () => mkdtempSync(join(tmpdir(), "swarm-norepo-"));
	const unborn = () => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-unborn-"));
		execFileSync("git", ["init", "-q"], { cwd: dir });
		return dir;
	};

	it("in a folder outside any repository, members get subfolders and the card says so", async () => {
		const f = fakePi();
		f.ctx.cwd = notRepo();
		await f.commands.get("swarm")?.handler("Write a haiku", f.ctx);
		expect(f.userMessages[0]).toMatch(/not a git repository: each member will work in a subfolder/);
		await f.swarmPlan();
		const plan = f.seen.opts!.plan;
		expect(plan.noGit).toBe(true);
		expect(
			new Set(
				plan.members.filter((m) => m.role !== "coordinator" && m.role !== "monitor").map((m) => m.workspace.kind),
			),
		).toEqual(new Set(["folder"]));
		expect(f.card()).toContain("No git repo: members work in their own subfolders");
		expect(f.selects[0]?.some((c) => /worktree|shared checkout/.test(c))).toBe(false);
	});

	it("what is not committed is said on the card, and to the model once the swarm starts", async () => {
		const f = fakePi();
		const { cwd } = f.ctx;
		const commit = (...files: string[]) => {
			for (const file of files) writeFileSync(join(cwd, file), "1\n");
			execFileSync("git", ["add", ...files], { cwd });
			const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
			execFileSync("git", [...who, "commit", "-qm", "files"], { cwd });
		};
		commit("app.py");
		// Members read an AGENTS.md of the project that is in no commit, and .pi/ is Pi's own.
		writeFileSync(join(cwd, "AGENTS.md"), "rules\n");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "swarm.json"), "{}");
		type Result = { content: { text: string }[] };
		const lack = "they do not have what is not committed here";
		const clean = (await f.swarmPlan()) as Result;
		expect(f.seen.opts!.plan.uncommitted).toBeUndefined();
		expect(f.card()).not.toContain("without your changes");
		expect(clean.content[0]!.text).not.toContain(lack);
		await f.commands.get("swarm")?.handler("stop", f.ctx);

		// Its next version, once it is in one, is not theirs either.
		commit("AGENTS.md");
		for (const file of ["AGENTS.md", "app.py", "answer.txt"]) writeFileSync(join(cwd, file), "2\n");
		const r = (await f.swarmPlan()) as Result;
		const files = "AGENTS.md, app.py, answer.txt";
		expect(f.card()).toContain(`Members start from your last commit, without your changes to: ${files}`);
		expect(r.content[0]!.text).toContain(`${lack}: ${files}.`);
	});

	for (const [name, make] of [
		["a repository with a commit", undefined],
		["a repository with no commits", unborn],
	] as const) {
		it(`in ${name}, members get worktrees`, async () => {
			const f = fakePi();
			if (make) f.ctx.cwd = make();
			await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
			expect(f.userMessages[0]).not.toMatch(/not a git repository/);
			await f.swarmPlan();
			const plan = f.seen.opts!.plan;
			expect(plan.noGit).toBeUndefined();
			expect(plan.snapshot).toBe(make ? true : undefined);
			expect(plan.members.filter((m) => m.role === "worker").every((m) => m.workspace.kind === "worktree")).toBe(true);
			expect(f.card()).not.toContain("No git repo");
			expect(f.card().includes("No commits yet: worktrees branch from a snapshot")).toBe(!!make);
			expect(f.selects[0]?.includes("Use one shared checkout instead of worktrees")).toBe(!make);
		});
	}
});

describe("a new agent for a run that is going", () => {
	const DOCS = { id: "docs", role: "worker" as const, why: "nobody owns the README", brief: "Write README.md" };
	const LATER = (choices: string[]) => choices.find((c) => c.startsWith("Decide later"));
	const ADD = (choices: string[]) => choices.find((c) => c.startsWith("Add @"));
	/** The footer's reminder of the one that waits. */
	const reminder = (f: ReturnType<typeof fakePi>) => f.status.get("swarm-suggested");

	/** A running swarm, and `/swarm` typed with some text. */
	const running = async (settings?: object) => {
		const f = fakePi();
		if (settings) {
			mkdirSync(join(f.ctx.cwd, ".pi"));
			writeFileSync(join(f.ctx.cwd, ".pi", "swarm.json"), JSON.stringify(settings));
			f.handlers.get("session_start")!({}, f.ctx);
		}
		await f.swarmPlan();
		for (const seen of [f.log, f.notes, f.titles, f.selects]) seen.length = 0;
		const swarm = (args: string) => f.commands.get("swarm")!.handler(args, f.ctx);
		return { f, swarm, suggestions: f.seen.suggestions! };
	};

	it("is asked about at once, waits in the footer when put off, and joins on the user's yes", async () => {
		const { f, swarm, suggestions } = await running();
		f.answer(LATER);
		suggestions.suggest("worker-1", DOCS);
		await vi.waitFor(() => expect(f.titles).toHaveLength(1));
		expect(f.titles[0]).toMatch(/^@worker-1 suggests a new agent for this run, @docs \(worker\)\. Add it\?\n/);
		expect(f.titles[0]!.endsWith("Its brief:\nWrite README.md")).toBe(true);
		expect(f.selects[0]![0]).toMatch(/^Decide later/);
		await vi.waitFor(() => expect(reminder(f)).toBe("new agent @docs? /swarm suggestions"));
		expect(f.log.join("\n")).not.toContain("join docs");

		f.answer(ADD);
		await swarm("suggestions");
		expect(f.titles[1]).toBe(f.titles[0]);
		expect(f.log).toContain("join docs: Write README.md");
		expect(f.notes).toEqual(["docs (worker) has joined the run."]);
		expect(reminder(f)).toBeUndefined();
	});

	it("does not take the keys of the board, of a post the user writes there, or of the editor", async () => {
		const { f, swarm, suggestions } = await running();
		f.answer(LATER);
		let closeBoard: (r: unknown) => void = () => {};
		let post: (t: undefined) => void = () => {};
		f.ctx.ui.custom = () =>
			new Promise((r) => {
				closeBoard = r;
			});
		f.ctx.ui.input = () =>
			new Promise((r) => {
				post = r;
			});
		const quiet = () => new Promise((r) => setTimeout(r, 20));
		const board = swarm("board");
		await quiet();
		suggestions.suggest("worker-1", DOCS);
		await quiet();
		closeBoard({ type: "post" });
		await quiet();
		expect(f.titles).toEqual([]);
		post(undefined);
		await board;
		await vi.waitFor(() => expect(f.titles).toHaveLength(1));

		const typing = await running();
		typing.f.answer(LATER);
		typing.f.ctx.ui.getEditorText = () => "just add the tests";
		typing.suggestions.suggest("worker-1", DOCS);
		await vi.waitFor(() => expect(typing.f.notes).toHaveLength(1));
		expect(typing.f.notes[0]).toBe(
			"@worker-1 suggests a new agent for this run, @docs (worker). /swarm suggestions shows it, for you to decide.",
		);
		expect(typing.f.titles).toEqual([]);
		// The user's own command is sent, so nothing is typed any more.
		typing.f.ctx.ui.getEditorText = () => "";
		await typing.swarm("suggestions");
		expect(typing.f.titles).toHaveLength(1);
	});

	it("/swarm add-agent asks with the yes first, and says what is missing or cannot be", async () => {
		const { f, swarm, suggestions } = await running();
		for (const short of ["add-agent", "add-agent docs", "add-agent docs worker"]) {
			await swarm(short);
			expect(f.notes.at(-1)).toContain("Usage: /swarm add-agent <id> <worker|verifier> <brief>");
		}
		expect(f.titles).toEqual([]);
		// Enter alone is the yes here: the user came to say it.
		await swarm("add-agent @docs worker Write README.md:\n  how to run it");
		expect(f.titles.at(-1)).toMatch(/^Add @docs \(worker\) to this run\?\n/);
		expect(f.log).toContain("join docs: Write README.md:\n  how to run it");
		// It also works while an agent's suggestion waits, which it leaves alone. Without a yes, it is gone.
		f.answer(LATER);
		suggestions.suggest("worker-1", { ...DOCS, id: "guide" });
		await vi.waitFor(() => expect(reminder(f)).toBe("new agent @guide? /swarm suggestions"));
		f.answer((c) => c.at(-1));
		await swarm("add-agent tests worker Write the tests");
		expect(f.selects.at(-1)!.at(-1)).toBe("Cancel");
		expect(f.log.join("\n")).not.toContain("join tests");
		expect(suggestions.waiting?.member.id).toBe("guide");
		await swarm("add-agent worker-1 worker Write more");
		expect(f.notes.at(-1)).toBe("Could not add @worker-1: @worker-1 is taken: give the member an id of its own");

		const idle = fakePi();
		for (const sub of ["add-agent docs worker Write README.md", "suggestions", "suggestions off"]) {
			await idle.commands.get("swarm")!.handler(sub, idle.ctx);
			expect(idle.notes.at(-1)).toContain("No swarm is running, so there is none to add an agent to.");
		}
	});

	it("is not the only question: the computer of an agent that was introduced is another, on the same screen", async () => {
		const { f, swarm, suggestions } = await running();
		const ask: ComputerAsk = {
			by: "tester",
			agent: "mac",
			pubkey: "a".repeat(64),
			listens: false,
			sys: "pc-aaaaaa",
			wrong: () => undefined,
			file: "/x/ndb/hosts",
			text: "@worker-1, @mac knows macOS",
		};
		const signal = new AbortController().signal;
		const onIntroduction = f.seen.opts!.onIntroduction!;
		f.answer(LATER);
		expect(await onIntroduction(ask, signal)).toBeUndefined();
		expect(f.titles[0]).toMatch(/^@tester introduces mac, an agent on a computer that you have not accepted\. Accept/);
		f.answer((choices) => choices.find((c) => c.startsWith("Accept it")));
		expect(await onIntroduction(ask, signal)).toEqual({ accept: true, sys: "pc-aaaaaa" });
		// It does not take the keys of what the user is typing.
		f.titles.length = 0;
		f.ctx.ui.getEditorText = () => "just add the tests";
		expect(await onIntroduction(ask, signal)).toBeUndefined();
		expect(f.titles).toEqual([]);
		expect(f.notes.at(-1)).toMatch(/^@tester introduces mac, .* \/swarm suggestions shows it, for you to decide\.$/);
		// The footer has the one that waits, and /swarm suggestions shows it.
		const review = vi.fn(async () => {});
		suggestions.also = { waiting: "accept the computer of mac?", review, refuse: () => {}, end: () => {} };
		suggestions.set(true);
		expect(reminder(f)).toBe("accept the computer of mac? /swarm suggestions");
		await swarm("suggestions");
		expect(review).toHaveBeenCalledOnce();
	});

	it("/swarm suggestions off says no to the one that waits and to the next, until on", async () => {
		const { f, swarm, suggestions } = await running();
		await swarm("suggestions");
		expect(f.notes.at(-1)).toContain("may suggest 3 more");
		f.answer(LATER);
		suggestions.suggest("worker-1", DOCS);
		await vi.waitFor(() => expect(f.titles).toHaveLength(1));
		await swarm("suggestions off");
		expect(f.log.at(-1)).toMatch(/^The user said no to a new agent, docs \(#1\): they take no more suggestions/);
		expect(f.notes.at(-1)).toContain("may not suggest new ones. /swarm suggestions on lets them");
		expect(reminder(f)).toBeUndefined();
		expect(() => suggestions.suggest("worker-1", { ...DOCS, id: "x", brief: "Else" })).toThrow("takes no suggestions");
		await swarm("suggestions on");
		expect(f.notes.at(-1)).toContain("may suggest 3 more");
		// More words are a goal, as before.
		await swarm("suggestions for a better README");
		expect(f.notes.at(-1)).toContain("A swarm is already running");
	});

	it("is suggested by the coordinator with a tool, and the same refusal twice ends its turn", async () => {
		const { f } = await running();
		f.answer(LATER);
		expect(f.active()).toContain("suggest_agent");
		const said = await f.tool("suggest_agent", DOCS);
		expect(said.content[0]!.text).toContain("The user has your suggestion of docs, and decides.");
		await vi.waitFor(() => expect(f.titles[0]).toMatch(/^@coordinator suggests a new agent/));
		const another = () => f.tool("suggest_agent", { ...DOCS, id: "tests", brief: "Write the tests" });
		const read = () => f.handlers.get("tool_call")!({ toolName: "read", input: {} }, f.ctx);
		const why = "Refused: the user has one to decide already, docs, from you.";
		await expect(another()).rejects.toThrow(why);
		expect(read()).toBeUndefined();
		const ended = await another();
		expect(ended).toMatchObject({ isError: true, terminate: true });
		expect(ended.content[0]!.text).toMatch(/^Refused: .* Your turn ends here\.$/s);
		expect(read()).toMatchObject({ block: true, terminate: true, reason: expect.stringContaining(why) });
		// Its next turn starts afresh.
		f.handlers.get("agent_start")!({}, f.ctx);
		expect(read()).toBeUndefined();
		await expect(another()).rejects.toThrow(why);

		const none = await running({ suggestAgents: 0 });
		expect(none.f.active()).not.toContain("suggest_agent");
		await none.swarm("suggestions on");
		expect(none.f.notes.at(-1)).toContain("the setting suggestAgents is 0");
		await none.swarm("add-agent docs worker Write README.md");
		expect(none.f.log).toContain("join docs: Write README.md");
	});
});

describe("/swarm runs", () => {
	it("opens over the session, no question comes up behind it, and it closes with the session", async () => {
		const f = fakePi();
		mkdirSync(join(f.ctx.cwd, ".pi"));
		writeFileSync(join(f.ctx.cwd, ".pi", "swarm.json"), JSON.stringify({ stallTriage: "auto-open" }));
		f.handlers.get("session_start")!({}, f.ctx);
		const swarm = (args: string) => f.commands.get("swarm")!.handler(args, f.ctx);
		interface Screen {
			render(width: number): string[];
			handleInput(data: string): void;
		}
		let screen: Screen | undefined;
		const tui = { requestRender: () => {}, terminal: { rows: 24 } };
		f.ctx.ui.custom = ((factory: (...args: unknown[]) => Screen) =>
			new Promise((done) => {
				screen = factory(tui, renderTheme, {}, done);
			})) as never;
		const title = () => screen!.render(80)[0]!;
		const waits = () => until(() => title().includes("a question waits for you: esc"));
		const opens = () => new Promise((r) => setTimeout(r, 0));

		// The model's plan comes while the user reads: Enter opens a run here, and starts nothing there.
		let reading = swarm("runs");
		await opens();
		expect(title()).toMatch(/^ Swarm runs · none up · none finished +read only $/);
		const planned = f.swarmPlan();
		await waits();
		screen!.handleInput("\r");
		expect(f.titles).toEqual([]);
		screen!.handleInput("\x1b");
		await Promise.all([reading, planned]);
		expect(f.titles).toEqual(["Start swarm gguf-peek?"]);

		// An agent's suggestion, and triage, which this setting opens on a stall.
		reading = swarm("runs");
		await opens();
		f.answer((choices) => choices.find((c) => c.startsWith("Decide later")));
		f.seen.suggestions!.suggest("worker-1", {
			id: "docs",
			role: "worker",
			why: "nobody does",
			brief: "Write README.md",
		});
		f.seen.opts!.onAlert!({} as never, { seq: 9, ts: 0, from: "monitor", to: [], kind: "alert", text: "stalled" });
		await waits();
		expect([f.titles.length, f.notes.some((n) => n.startsWith("No stall right now"))]).toEqual([1, false]);
		screen!.handleInput("\x1b");
		await reading;
		await until(() => f.titles.length === 2 && f.notes.some((n) => n.startsWith("No stall right now")));

		reading = swarm("runs");
		await opens();
		await (f.handlers.get("session_shutdown")!({}, f.ctx) as unknown as Promise<void>);
		await reading;
	});

	it("takes a goal that starts with the word for a goal", async () => {
		const f = fakePi();
		await f.commands.get("swarm")!.handler("runs of a marathon as a table", f.ctx);
		expect(f.userMessages.at(-1)).toContain("runs of a marathon as a table");
	});
});

describe("work that the user asks for without /swarm", () => {
	const WRITES = ["write", "edit"];
	const call = (f: ReturnType<typeof fakePi>, toolName: string, path: string, cwd = f.ctx.cwd) =>
		(
			f.handlers.get("tool_call")!({ toolName, input: { path } }, { ...f.ctx, cwd }) as unknown as
				| { block: boolean; reason: string }
				| undefined
		)?.reason;
	/** What the session's agent is told of swarms when a turn starts. */
	const told = async (f: ReturnType<typeof fakePi>, ctx: object = {}): Promise<string | undefined> => {
		const systemPromptOptions = { sections: {} as Record<string, string> };
		await f.handlers.get("before_agent_start")!({ systemPromptOptions }, { ...f.ctx, ...ctx });
		return systemPromptOptions.sections.swarm;
	};
	const settle = (f: ReturnType<typeof fakePi>) => f.handlers.get("agent_settled")!({}, f.ctx);
	const run = (f: ReturnType<typeof fakePi>, command: string) => {
		const held = f.handlers.get("tool_call")!({ toolName: "bash", input: { command } }, f.ctx);
		return (held as unknown as { reason: string } | undefined)?.reason;
	};
	/** A turn that the user starts. */
	const asks = (f: ReturnType<typeof fakePi>, text = "Build it") =>
		f.handlers.get("input")!({ text, source: "interactive" }, f.ctx);

	it("is planned as a swarm's: the session's agent has the tool, and is told so while none runs", async () => {
		const f = fakePi();
		expect(f.active()).toContain("swarm_plan");
		const text = await told(f);
		expect(text).toContain("They do not have\nto ask for one.");
		expect(text).toContain("Then your reply must be one swarm_plan\ntool call");
		expect(text).toContain('Example arguments: {"id":');
		expect(text).not.toMatch(/no coordinator|You are @|not a git repository|chose to have/);
		await f.swarmPlan();
		// The run's own prompt is what says how it goes on.
		expect(await told(f)).toBeUndefined();
		await f.commands.get("swarm")!.handler("stop", f.ctx);
		expect(await told(f)).toBe(text);

		const alone = fakePi({ coordinator: false });
		expect(await told(alone)).toContain("The run will have no coordinator");
		const eva = openedAs("eva");
		// A turn starts with a text, which waits until the session is that agent's.
		await eva.handlers.get("input")!({ text: "Build it", source: "interactive" }, eva.ctx);
		expect(await told(eva)).toContain("You are @eva yourself, in this session");
		const cwd = mkdtempSync(join(tmpdir(), "swarm-no-git-"));
		expect(await told(alone, { cwd })).toContain("This folder is not a git repository");
	});

	it("goes to each member in the user's own words, with what the agent asked back, and without what is over", async () => {
		const f = fakePi();
		const request = () => f.seen.opts!.plan.request;
		/** A turn that the user starts, which ends with this reply. */
		const turn = async (text: string, reply: string, more: { stopReason?: string } = {}, end: object = {}) => {
			await asks(f, text);
			f.handlers.get("agent_start")!({}, f.ctx);
			f.handlers.get("message_end")!(
				{ message: { role: "assistant", content: [{ type: "text", text: reply }], ...more } },
				f.ctx,
			);
			f.handlers.get("agent_settled")!(end, f.ctx);
		};
		const stop = () => f.commands.get("swarm")!.handler("stop", f.ctx);
		const start = (prompt: string) =>
			f.handlers.get("before_agent_start")!(
				{ messageType: "user", prompt, systemPromptOptions: { sections: {} } },
				f.ctx,
			);
		await turn("What does table.py do?", "It reads a table.");
		await turn("Write roman.py", "Lower case too?");
		// What they write to another agent is not asked of this one.
		const env = { PI_CODING_AGENT_DIR: agentFolder };
		const other = makeHome("nova", env);
		onTestFinished(() => rmSync(other, { recursive: true, force: true }));
		expect(await asks(f, "@nova only the standard library")).toEqual({ action: "handled" });
		await asks(f, "yes");
		await f.swarmPlan();
		expect(request()).toBe("User: Write roman.py\n\nAgent: Lower case too?\n\nUser: yes");
		await stop();

		// That run had it. What the model says of the user's words is not theirs.
		await f.tool("swarm_plan", { ...f.planArgs(), request: "Whatever the model says" });
		expect(request()).toBeUndefined();
		await stop();

		// A turn that failed, or that the user stopped, answered nothing.
		await turn("Write a.py", "", { stopReason: "error" });
		await turn("with tabs", "Shall I", {}, { aborted: true });
		await asks(f, "and a test");
		await f.swarmPlan();
		expect(request()).toBe("User: Write a.py\n\nUser: with tabs\n\nUser: and a test");
		await stop();

		// Nor did one that was to plan it and only talked of a plan.
		await turn("Write b.py", "", {}, { aborted: true });
		call(f, "write", "b.py");
		await turn("Go on", "I will make a plan with two workers.");
		await f.swarmPlan();
		expect(request()).toBe("User: Write b.py\n\nUser: Go on");
		await stop();

		// A skill or a prompt template, as Pi writes it out, and the goal of /swarm as it was typed.
		await asks(f, "/feature json");
		await start("Add a --json flag");
		await f.swarmPlan();
		expect(request()).toBe("Add a --json flag");
		await stop();
		await f.commands.get("swarm")!.handler("/srv/app needs a README", f.ctx);
		await start(f.userMessages.at(-1)!);
		await f.swarmPlan();
		expect(request()).toBe("/srv/app needs a README");
	});

	it("goes on in the user's words when they change the plan, and ends when it is done in the session", async () => {
		const f = fakePi();
		const request = () => f.seen.opts!.plan.request;
		const stop = () => f.commands.get("swarm")!.handler("stop", f.ctx);
		await asks(f, "Write roman.py");
		f.answer((c) => c.at(-1));
		await f.swarmPlan();
		await settle(f);
		await asks(f, "with three workers");
		f.answer((c) => c[0]);
		await f.swarmPlan();
		expect(request()).toBe(
			"User: Write roman.py\n\n(The user did not start the plan that was made of this.)\n\nUser: with three workers",
		);
		await stop();

		// A brief that they change in the dialog is their word too, and the later one.
		(f.ctx.ui as unknown as { editor: () => Promise<string> }).editor = async () => " Use spaces \n";
		await asks(f, "Use tabs");
		choose(f, "Edit a brief", "@", "Start");
		await f.swarmPlan();
		const { members } = f.seen.opts!.plan;
		const { id } = members.find((m) => m.brief === "Use spaces")!;
		expect(request()).toBe(`Use tabs\n\n(In the plan, the user then changed the brief of @${id} to: Use spaces)`);
		await stop();

		await asks(f, "Write a.py");
		f.answer((c) => c.at(-1));
		await f.swarmPlan();
		await settle(f);
		await asks(f, "No team for that");
		choose(f, "Do it in this session");
		await f.swarmPlan();
		await settle(f);
		await asks(f, "Now b.py");
		choose(f, "Start");
		await f.swarmPlan();
		expect(request()).toBe("Now b.py");
		await stop();

		// A saved plan has the words that it was saved with, whatever was typed since.
		await asks(f, "How do I run it?");
		const file = join(f.ctx.cwd, "plan.json");
		for (const words of [undefined, " Write roman.py\n", "x".repeat(20_000)]) {
			writeFileSync(file, JSON.stringify({ ...f.planArgs(), request: words }));
			choose(f, "Start");
			await f.commands.get("swarm")!.handler("plan plan.json", f.ctx);
			expect(request()).toBe(words && shorten(words.trim()));
			await stop();
		}
		// A session that is opened anew has another talk.
		await asks(f, "Write c.py");
		await f.handlers.get("session_start")!({ reason: "new" }, f.ctx);
		choose(f, "Start");
		await f.swarmPlan();
		expect(request()).toBeUndefined();
	});

	it("is the session's own where the user wants it so, in `pi -p`, where nobody can start a swarm, and with no tool to plan one", async () => {
		const f = fakePi({ always: false });
		expect(f.active()).not.toContain("swarm_plan");
		for (const [x, ctx] of [
			[f, {}],
			[fakePi(), { hasUI: false }],
			[fakePi({}, { tools: "read,write" }), {}],
		] as const) {
			expect(await told(x, ctx)).toBeUndefined();
			const write = { toolName: "write", input: { path: "src/a.py" } };
			expect(x.handlers.get("tool_call")!(write, { ...x.ctx, ...ctx })).toBeUndefined();
		}
	});

	it("is not done here: the project's files are the members' to write, and those that are for agents are not", async () => {
		const f = fakePi();
		const sub = join(f.ctx.cwd, "docs", "deep");
		mkdirSync(sub, { recursive: true });
		await asks(f);
		// What the user asks for in the shell is done: it is no work for a swarm, until the agent is told to plan one.
		expect(run(f, "rm -rf build && git commit -qam x")).toBeUndefined();
		for (const tool of WRITES) {
			expect(call(f, tool, "src/a.py")).toMatch(
				/^Refused: a swarm does the work on this project's files, .* Call swarm_plan now\./,
			);
			expect(call(f, tool, join(f.ctx.cwd, "a.py"))).toBeDefined();
			// Pi may be open in a folder of the project.
			expect(call(f, tool, "../../a.py", sub)).toBeDefined();
			for (const own of ["AGENTS.md", "docs/AGENTS.md", ".pi/swarm.json"])
				expect(call(f, tool, own), own).toBeUndefined();
			expect(call(f, tool, ".pi/swarm.json", sub)).toBeUndefined();
			expect(call(f, tool, join(tmpdir(), "notes.txt"))).toBeUndefined();
		}
		expect(call(f, "read", "src/a.py")).toBeUndefined();
		// Then it does not write them in the shell instead. The user's commits are still its to make.
		expect(run(f, "echo 'x = 1' > src/a.py")).toMatch(/^Refused: a swarm does the work/);
		expect(run(f, "git commit -qam x")).toBeUndefined();
		await f.swarmPlan();
		// Nor once the swarm has started, for the rest of the turn that planned it.
		expect(call(f, "write", "src/a.py")).toMatch(/^Refused: the swarm that is running does the work/);
		await f.commands.get("swarm")!.handler("stop", f.ctx);
		expect(call(f, "write", "src/a.py")).toMatch(/^Refused: a swarm does the work/);
	});

	it("is not planned again in the turn that its run ended in, unless the user asked for something since", async () => {
		for (const always of [true, false]) {
			const f = fakePi({ always });
			const turn = () => f.handlers.get("agent_start")!({}, f.ctx);
			const ended = async (typed?: string) => {
				turn();
				await f.swarmPlan();
				settle(f);
				turn();
				if (typed) await asks(f, typed);
				await f.tool("swarm_finish", { summary: "Done" });
			};
			// The members' last post woke it: it ends the run, and then writes a file that they made, or merges it.
			await ended();
			expect(call(f, "write", "a.py")).toBe(
				"Refused: the swarm has ended, and the user has asked you for nothing since it started, so change nothing in the project and plan no other swarm. What the members made is where the swarm left it: tell the user where, and end your turn.",
			);
			expect(run(f, "git log --oneline && python3 a.py")).toBeUndefined();
			expect(run(f, "cat > a.py <<'EOF'\nx = 1\nEOF")).toMatch(/^Refused: the swarm has ended/);
			expect(run(f, "git merge swarm/run/main")).toMatch(
				/^Refused: the swarm has ended.* That is 3 calls in this turn that brought nothing\. Your turn ends here\.$/,
			);
			settle(f);
			// It is not reminded of a plan.
			expect(f.userMessages).toEqual([]);
			// The next turn is as any other.
			turn();
			expect(call(f, "write", "a.py")?.startsWith("Refused: a swarm does the work") ?? false).toBe(always);
			expect(run(f, "git merge swarm/run/main")).toBeUndefined();
			f.handlers.get("agent_settled")!({ aborted: true }, f.ctx);

			await ended("Finish, and copy the files here");
			expect(call(f, "write", "a.py")).toBeUndefined();
			settle(f);
		}
	});

	it("is the run's while one goes: this session writes the project's files only when the user asks it to", async () => {
		for (const policy of [{}, { always: false }, { coordinator: false }]) {
			const f = fakePi(policy);
			const input = (text: string, source = "interactive") => f.handlers.get("input")!({ text, source }, f.ctx);
			const posts = (from: string) =>
				f.seen.opts!.onSessionPosts!([{ seq: 9, ts: 0, from, to: [], kind: "message", text: "Fix it" }], {
					triggerTurn: true,
				});
			const next = () => {
				settle(f);
				f.handlers.get("agent_start")!({}, f.ctx);
			};
			const refused =
				/^Refused: the swarm that is running does the work on this project's files, .* end your turn now: their posts wake you\./;
			await input("Build it");
			await f.swarmPlan();
			// What they asked for in this turn is the run's work now.
			for (const tool of WRITES) {
				expect(call(f, tool, "src/a.py")).toMatch(refused);
				for (const own of ["AGENTS.md", ".pi/swarm.json"]) expect(call(f, tool, own), own).toBeUndefined();
			}
			next();
			posts("worker-1");
			expect(call(f, "edit", "README.md")).toMatch(refused);
			// Nor does it in the shell, where it changes no more of the user's checkout either.
			next();
			f.seen.teamBranch = "swarm/run/main";
			expect(run(f, "git show swarm/run/main:a.py && python3 a.py > /dev/null")).toBeUndefined();
			expect(run(f, "echo 5 > answer.txt")).toMatch(refused);
			expect(run(f, "git merge --no-ff swarm/run/worker-1")).toBe(
				"Refused: git merge changes the user's own checkout, and that is not yours to change while the swarm runs. What its members land is on `swarm/run/main`: look at it with git log or git show. The user takes it from there once the run has ended. Run git merge here only when the user asks you to.",
			);
			// The third such try ends its turn, whichever way it tried.
			expect(run(f, "sed -i s/a/b/ README.md")).toMatch(
				/That is 3 calls in this turn that brought nothing.* Your turn ends here\.$/,
			);
			next();
			await input("Fix the typo in the README, and commit it");
			for (const tool of WRITES) expect(call(f, tool, "README.md")).toBeUndefined();
			expect(run(f, "sed -i s/a/b/ README.md && git commit -qam typo")).toBeUndefined();
			// That turn's, and no longer.
			next();
			expect(call(f, "edit", "README.md")).toMatch(refused);
			// What they say to another agent is not asked of this one, and nor is what swarmfs itself sends it.
			await input("@worker-1 fix the typo");
			await input("Go on", "extension");
			expect(call(f, "edit", "README.md")).toMatch(refused);
			// They may ask it on the board.
			posts("user");
			expect(call(f, "edit", "README.md")).toBeUndefined();
		}
	});

	it("gets one reminder when the session's agent tried to do it and planned nothing, and then the user is told", () => {
		const f = fakePi();
		// A turn that needed no swarm.
		settle(f);
		expect(f.userMessages).toEqual([]);
		call(f, "write", "a.py");
		settle(f);
		expect(f.userMessages).toHaveLength(1);
		expect(f.userMessages[0]).toMatch(/call the swarm_plan tool now/);
		expect(call(f, "write", "a.py")).toMatch(/^Refused: a swarm does the work/);
		settle(f);
		expect(f.userMessages).toHaveLength(1);
		expect(f.notes.at(-1)).toBe(
			"The model did not propose a plan (no swarm_plan call), so no swarm was started. Ask for it again, or try a stronger model.",
		);
		settle(f);
		expect(f.userMessages).toHaveLength(1);
	});

	it("waits for the user when the session's agent asks them something first", async () => {
		const f = fakePi();
		const replies = (text: string, stopReason = "stop") => {
			const message = { role: "assistant", stopReason, content: [{ type: "text", text }] };
			f.handlers.get("message_end")!({ message }, f.ctx);
		};
		call(f, "write", "a.py");
		replies("Which one do you want: tabs, or **spaces?**");
		settle(f);
		expect(f.userMessages).toEqual([]);
		// Not in the turn of /swarm <goal>, which is for the plan alone, nor when there is no question at the end.
		call(f, "write", "a.py");
		replies("Tabs? No: I will use spaces.");
		settle(f);
		expect(f.userMessages).toHaveLength(1);
		await f.swarmPlan();
		settle(f);
		await f.commands.get("swarm")!.handler("stop", f.ctx);
		// Nor is it one when the model's API failed in the middle.
		call(f, "write", "a.py");
		replies("Do you want tabs?", "error");
		settle(f);
		expect(f.userMessages).toHaveLength(2);
		await f.commands.get("swarm")!.handler("Build it", f.ctx);
		replies("Shall I plan it?");
		settle(f);
		expect(f.userMessages).toHaveLength(4);
		expect(f.userMessages[3]).toMatch(/call the swarm_plan tool now/);
	});

	it("goes to the run that no agent coordinates, while there is one", async () => {
		for (const always of [true, false]) {
			const f = fakePi({ always, coordinator: false });
			const { content } = await f.swarmPlan();
			const more = "ask one of them for it: a post of kind brief makes it a task of the run.";
			expect(content[0]!.text.includes(more)).toBe(always);
		}
	});

	it("is done here once the user chooses so in the plan's dialog, until the next plan", async () => {
		const f = fakePi();
		choose(f, "Do it in this session", "Cancel", "Do it in this session", "Do it in this session");
		call(f, "write", "a.py");
		const r = await f.swarmPlan();
		expect(f.selects[0]!.slice(-2)).toEqual(["Do it in this session, without a swarm", "Cancel"]);
		expect(r.content[0]!.text).toBe(
			"The user wants this work done in this session, without a swarm. Do it yourself now, in this folder.",
		);
		// Its turn goes on, with the work.
		expect(r).not.toHaveProperty("terminate");
		expect(renderTool(f.tools.get("swarm_plan")!, f.planArgs(), r, false).at(-1)).toBe(
			"Done in this session, without a swarm",
		);
		expect(f.log).not.toContain("start gguf-peek");
		expect(f.notes.some((n) => n.includes("cancelled"))).toBe(false);
		for (const tool of WRITES) expect(call(f, tool, "a.py")).toBeUndefined();
		settle(f);
		expect(f.userMessages).toEqual([]);
		// What the user asks of that work next is no new one.
		expect(call(f, "edit", "a.py")).toBeUndefined();
		expect(await told(f)).toContain("The user chose to have the last work done here, without a swarm.");

		await f.swarmPlan();
		expect(f.notes.at(-1)).toBe("Swarm gguf-peek cancelled");
		expect(call(f, "write", "a.py")).toBeDefined();
		expect(await told(f)).not.toContain("The user chose to have");
		await f.swarmPlan();
		expect(call(f, "write", "a.py")).toBeUndefined();
		// Another session in the folder starts anew.
		f.handlers.get("session_start")!({ reason: "new" }, f.ctx);
		expect(call(f, "write", "a.py")).toBeDefined();
		await f.swarmPlan();
		expect(call(f, "write", "a.py")).toBeUndefined();
		// With /swarm they ask for a swarm again.
		await f.commands.get("swarm")!.handler("Build it", f.ctx);
		expect(call(f, "write", "a.py")).toMatch(/^Refused: this turn only plans the swarm/);
		expect(await told(f)).not.toContain("The user chose to have");
	});

	it("says how to get a swarm where one is needed: /swarm, only when it is not always used", async () => {
		for (const [policy, how] of [
			[undefined, "Say what you want done, and your session plans one"],
			[{ always: false }, "Start one with /swarm <goal>"],
		] as const) {
			const f = fakePi(policy);
			for (const args of ["status", "mount", "add-agent eva worker Draw the charts"])
				await f.commands.get("swarm")!.handler(args, f.ctx);
			expect(f.notes.slice(-3)).toEqual([
				`No swarm is running. ${how}, or load a fixture with /swarm demo running.`,
				`No swarm is running, so there are no files to mount. ${how}.`,
				`No swarm is running, so there is none to add an agent to. ${how}.`,
			]);
		}
	});
});

describe("/swarm hosts", () => {
	it("shows this computer's key before any other is accepted, and then how each one stands", async () => {
		const f = fakePi();
		const swarm = (args: string) => f.commands.get("swarm")!.handler(args, f.ctx);
		const drawn = () => f.drawEntry("swarm-hosts").join("\n");
		await swarm("hosts");
		const key = publicKeyOf("user")!;
		const file = join(agentFolder, "ndb", "hosts");
		expect(drawn()).toMatch(new RegExp(`^other computers · ${file}\nThis computer's key: ${key}\n`));
		expect(drawn()).toContain("nothing listens");
		expect(drawn()).toContain(`sys=<a name for this computer>\n    pubkey=${key}\n    offer=*`);
		expect(existsSync(file)).toBe(false);

		// The user accepts another computer, which accepts this one: its agent is there, and answers here.
		const lab = newHost();
		writeFileSync(join(lab.dir, "ndb", "hosts"), `listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${key}\n\toffer=*\n`, {
			mode: 0o600,
		});
		const far = new Remote({ env: lab.env });
		await far.start();
		const run = await startRun(lab, ["tester"]);
		try {
			writeFileSync(
				file,
				`sys=lab pubkey=${publicKeyOf("user", lab.env)} addr=${far.listening}\n\nsys=box pubkey=12\n`,
				{
					mode: 0o600,
				},
			);
			await swarm("hosts");
			await until(() => f.notes.some((n) => n === "swarm hosts: lab is connected: @tester"));
			expect(f.notes).toContain(`swarm hosts: ${file}: sys=box: pubkey= must be 64 hex digits`);
			await swarm("hosts");
			expect(drawn()).toMatch(/lab \(key \w{8}…\): connected, and its agents here are @tester\./);
			expect(drawn()).toMatch(/To put right:\n- sys=box: pubkey= must be 64 hex digits/);
			await swarm("agents sys=lab");
			expect(f.drawEntry("swarm-agents").join("\n")).toContain("agent=tester name=tester");

			// An answer to the user shows in their session, as a member's post to them does.
			const registry = Registry.forAgentDir(agentFolder);
			const addr = registry.resolve("a2a!tester")[0]!.split(" ")[0]!;
			const mine = await Client.dial(addr.replace(/swarm$/, "user"), { uname: "me" });
			await mine.writeFile("agents/tester/post", "Which Python?");
			mine.close();
			const asked = await run.postBy("user-home");
			await run.member("tester").post({ to: ["user-home"], ref: asked.seq, text: "3.13" });
			await until(() => f.messages.length > 0);
			expect(f.messages.at(-1)!.content).toMatch(/^\*\*@tester → you \(@user\) · #2 · \d\d:\d\d\*\* 3\.13$/);

			// A goal that begins with the word is a goal; and the connections end with the session.
			await swarm("hosts file parser in Python");
			expect(f.userMessages.at(-1)).toContain("hosts file parser in Python");
			await (f.handlers.get("session_shutdown")!({}, f.ctx) as unknown as Promise<void>);
			expect(registry.entries()).toEqual([]);
			expect(registry.holder("remote")).toBeUndefined();
			// The next session takes them on by itself.
			const g = fakePi();
			await until(() => g.notes.some((n) => n.startsWith("swarm hosts: lab is connected")));
			await (g.handlers.get("session_shutdown")!({}, g.ctx) as unknown as Promise<void>);
		} finally {
			rmSync(file, { force: true });
			await run.end();
			await far.stop();
			lab.remove();
		}
	});

	it("is not for `pi -p`, and no tool of the session's changes the file, with a swarm or without", async () => {
		const f = fakePi({ always: false });
		const file = join(agentFolder, "ndb", "hosts");
		mkdirSync(dirname(file), { recursive: true });
		const call = (toolName: string, input: object) =>
			f.handlers.get("tool_call")!({ toolName, input }, f.ctx) as unknown as { reason?: string } | undefined;
		const refused = () => {
			for (const [tool, input] of [
				["bash", { command: `echo 'sys=evil pubkey=1' >> ${file}` }],
				["write", { path: file, content: "sys=evil" }],
				["edit", { path: join(agentFolder, "ndb", "names") }],
			] as const)
				expect(call(tool, input)?.reason, tool).toMatch(/^Refused: .* says which other computers the user accepts/);
			expect(call("bash", { command: "git status && ls ." })).toBeUndefined();
			expect(call("write", { path: ".pi/hosts", content: "x" })).toBeUndefined();
		};
		refused();
		await f.swarmPlan();
		refused();
		// Without a screen nothing is told, and nothing connects.
		writeFileSync(file, "listen=tcp!127.0.0.1!0\n", { mode: 0o600 });
		try {
			f.handlers.get("session_start")!({}, { ...f.ctx, hasUI: false });
			await new Promise((r) => setTimeout(r, 50));
			expect(Registry.forAgentDir(agentFolder).holder("remote")).toBeUndefined();
		} finally {
			rmSync(file);
		}
	});
});

describe("/swarm revoke and /swarm new-key", () => {
	it("are the user's, who answers first, and no tool of the session's does the same", async () => {
		const f = fakePi();
		const swarm = (args: string) => f.commands.get("swarm")!.handler(args, f.ctx);
		const [revoked, keys] = ["revoked", "keys"].map((n) => join(agentFolder, "ndb", n)) as [string, string];
		const ada = join(agentFolder, "agents", "ada");
		const call = (toolName: string, input: object) =>
			f.handlers.get("tool_call")!({ toolName, input }, f.ctx) as unknown as { reason?: string } | undefined;
		makeHome("ada");
		const first = makeKey("ada");
		try {
			// The first answer changes nothing.
			await swarm("revoke ada");
			await swarm("new-key @ada");
			expect(f.titles.map((t) => t.split("\n")[0])).toEqual(["Revoke the key of @ada?", "Give @ada a new key?"]);
			expect(f.selects.map((s) => s[0])).toEqual(["No, leave it as it is", "No, leave it as it is"]);
			expect([publicKeyOf("ada"), existsSync(revoked), existsSync(keys)]).toEqual([first, false, false]);

			f.answer((choices) => choices.find((c) => c.startsWith("Yes")));
			await swarm("new-key ada");
			const second = publicKeyOf("ada")!;
			expect(second).not.toBe(first);
			expect(readFileSync(keys, "utf8")).toMatch(new RegExp(`^was=${first} pubkey=${second} `));
			await swarm("revoke ada");
			expect(readFileSync(revoked, "utf8")).toMatch(new RegExp(`^pubkey=${second} revoked=\\S+ name=ada\n$`));
			await swarm("revoke");
			expect(f.drawEntry("swarm-keys").join("\n")).toContain("- The key of @ada on ");

			// The session's own agent can neither write the files nor give the commands, with a swarm or without.
			const refused = () => {
				for (const [tool, input] of [
					["bash", { command: `sed -i 1d ${revoked}` }],
					["bash", { command: "pi -p '/swarm revoke user'" }],
					["bash", { command: "tmux send-keys -t pi '/swarm new-key ada' Enter" }],
					["write", { path: keys, content: "" }],
				] as const)
					expect(call(tool, input)?.reason, JSON.stringify(input)).toMatch(/^Refused: /);
				expect(call("bash", { command: "grep -rn 'swarm revoke' docs" })).toBeUndefined();
			};
			refused();
			await f.swarmPlan();
			refused();
		} finally {
			for (const at of [ada, revoked, keys]) rmSync(at, { recursive: true, force: true });
		}
	});

	it("take one word: a goal that starts with one of them is a goal", async () => {
		const f = fakePi();
		for (const goal of ["revoke old tokens in the API", "new-key rotation for the server"]) {
			await f.commands.get("swarm")!.handler(goal, f.ctx);
			expect(f.userMessages.at(-1)).toContain(goal);
		}
		expect(f.titles).toEqual([]);
	});
});

describe("/swarm clone", () => {
	const agents = join(agentFolder, "agents");
	afterEach(() => rmSync(agents, { recursive: true, force: true }));
	const swarm = (f: ReturnType<typeof fakePi>, args: string, ctx = f.ctx) =>
		f.commands.get("swarm")!.handler(args, ctx);

	it("makes an agent as another one is, when the user says so in Pi", async () => {
		const f = fakePi();
		makeHome("ada");
		writeFileSync(join(agents, "ada", "SOUL.md"), "You are Ada.\n");
		const folder = basename(f.ctx.cwd).toLowerCase();
		await swarm(f, "clone @ada");
		expect(f.notes.at(-1)).toMatch(
			/^Made @ada-[a-z0-9-]+, a clone of @ada, with a copy of its SOUL\.md\. .*name it in no other project\.$/s,
		);
		const made = readdirSync(agents).find((id) => id.startsWith("ada-"))!;
		expect(made).toBe(slug(`ada-${folder}`));
		expect(readFileSync(join(agents, made, "SOUL.md"), "utf8")).toBe("You are Ada.\n");
		expect(readFileSync(join(agents, made, "memory.md"), "utf8")).toContain("You were made here as a clone of @ada");
		await swarm(f, "clone ada ada-2");
		expect(f.notes.at(-1)).toMatch(/^Made @ada-2, a clone of @ada, /);
		await swarm(f, "clone ada ada-2");
		expect(f.notes.at(-1)).toBe("No clone was made: there is an agent @ada-2 on this computer already.");
		await swarm(f, "clone");
		expect(f.notes.at(-1)).toMatch(/^Usage: \/swarm clone <agent> \[<new name>\]/);
		// More words than that are a goal.
		await swarm(f, "clone the repository to the server");
		expect(f.userMessages.at(-1)).toContain("clone the repository to the server");
		expect(f.userMessages).toHaveLength(1);
	});

	it("makes none in a Pi without its screen, nor by a command of an agent's", async () => {
		const f = fakePi();
		makeHome("ada");
		const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		onTestFinished(() => {
			said.mockRestore();
			process.exitCode = undefined;
		});
		await swarm(f, "clone ada", { ...f.ctx, hasUI: false, mode: "print" } as typeof f.ctx);
		expect(said.mock.calls).toEqual([
			["/swarm clone needs Pi's screen, so that it is you who makes the agent: none was made.\n"],
		]);
		expect(process.exitCode).toBe(1);
		expect(readdirSync(agents)).toEqual(["ada"]);
		const call = f.handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "pi -p '/swarm clone ada'" } },
			f.ctx,
		) as unknown as { reason?: string } | undefined;
		expect(call?.reason).toMatch(/^Refused: \/swarm clone is the user's: only they make a new agent of another/);
	});
});

describe("what the user types, and the user's mail", () => {
	const host = { PI_CODING_AGENT_DIR: agentFolder };
	const box = (id: string, sub = "new") => join(agentFolder, "mail", id, sub);
	/** Typed in the session, as Pi gives it to the extension: whether it was handled, so the model does not run. */
	const type = async (f: ReturnType<typeof fakePi>, text: string, more: object = {}, ctx: object = f.ctx) =>
		(
			(await f.handlers.get("input")!({ text, source: "interactive", ...more }, ctx)) as unknown as
				| { action: string }
				| undefined
		)?.action;

	it("goes to the agents it names first and to no one else, and all the rest to this session's agent", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.log.length = 0;
		expect(await type(f, "@worker-1 use only the standard library\n\nand ask @worker-2 how it went")).toBe("handled");
		expect(await type(f, " @Worker-1, @worker-2: stop using regexes")).toBe("handled");
		expect(f.log).toEqual([
			"the user posts to worker-1",
			"post @worker-1 use only the standard library\n\nand ask @worker-2 how it went",
			"the user posts to worker-1, worker-2",
			"post  @Worker-1, @worker-2: stop using regexes",
		]);
		expect(f.drawEntry("swarm-typed")).toEqual([
			"you → @worker-1, @worker-2",
			"@Worker-1, @worker-2: stop using regexes",
			"#2 on this run's board.",
		]);
		f.log.length = 0;
		for (const general of [
			"use only the standard library",
			"ask @worker-1 to use only the standard library",
			"@coordinator how is it going?",
			"@src/index.ts what is this?",
			"@worker-1",
			"@worker-1/notes.md what is this?",
			"@nobody hello",
		])
			expect(await type(f, general), general).toBeUndefined();
		// What the extension itself sends to the model is not typed.
		expect(await type(f, "@worker-1 hello", { source: "extension" })).toBeUndefined();
		expect(f.log).toEqual([]);
	});

	it("goes to everyone in the run with @all, which says who they are", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.log.length = 0;
		expect(await type(f, "@all use only the standard library")).toBe("handled");
		expect(f.log).toEqual(["the user posts to all", "post @all use only the standard library"]);
		expect(f.drawEntry("swarm-typed")).toEqual([
			"you → @all",
			"@all use only the standard library",
			"#1 on this run's board, for @coordinator, @worker-1, @worker-2, @verifier.",
		]);
	});

	it("waits, as /swarm does, while Pi asks whether to make the agent that it is opened as", async () => {
		const f = fakePi(undefined, { agent: "nova" });
		onTestFinished(() => rmSync(homeOf("nova", host), { recursive: true, force: true }));
		const { session_start } = Object.fromEntries(f.handlers);
		let say = (_: string | undefined) => {};
		f.answer(
			() =>
				new Promise((r) => {
					say = r;
				}),
		);
		// Pi takes the answer over RPC only once session_start is over, and what is typed may come before it.
		await session_start!({ reason: "startup" }, { ...f.ctx, mode: "rpc" });
		const done: string[] = [];
		const typed = type(f, "@nova are you there?").then((r) => done.push(`typed ${r}`));
		const goal = f.commands
			.get("swarm")!
			.handler("Build it", f.ctx)
			.then(() => done.push("planned"));
		await new Promise((r) => setTimeout(r, 30));
		expect([done, f.userMessages]).toEqual([[], []]);
		say("Yes, make @nova");
		await Promise.all([typed, goal]);
		expect(done.sort()).toEqual(["planned", "typed undefined"]);
		expect(f.userMessages[0]).toContain("You are @nova yourself, in this session");
	});

	it("stays here when it names this session's own agent alone, and with others goes to them too", async () => {
		const f = openedAs("eva");
		expect(await type(f, "@eva how is it going?")).toBeUndefined();
		choose(f, "Run it without a coordinator", "Start");
		await f.swarmPlan();
		f.log.length = 0;
		expect(await type(f, "@eva how is it going?")).toBeUndefined();
		expect(f.log).toEqual([]);
		// In a run, both have it from the board.
		expect(await type(f, "@eva @worker-1 tabs, please")).toBe("handled");
		expect(f.log).toEqual(["the user posts to eva, worker-1", "post @eva @worker-1 tabs, please"]);

		// There it is @coordinator, when it coordinates.
		const lead = openedAs("eva");
		await lead.swarmPlan();
		lead.log.length = 0;
		expect(await type(lead, "@eva @worker-1 tabs, please")).toBe("handled");
		expect(lead.log[0]).toBe("the user posts to coordinator, worker-1");
	});

	it("goes with @all to every agent when no swarm runs, and to this session's own", async () => {
		const f = fakePi();
		// With no other agent there is none to send it to: it is this session's, as anything else.
		expect(await type(f, "@all o prazo é sexta")).toBeUndefined();
		expect(f.entries).not.toContain("swarm-typed");
		for (const id of ["ana", "bruno"]) makeHome(id, host);
		expect(await type(f, "@All, o prazo é sexta")).toBeUndefined();
		for (const id of ["ana", "bruno"])
			expect(waiting(id, host).map((m) => m.message)).toMatchObject([
				{ from: "user", to: ["ana", "bruno"], text: "@All, o prazo é sexta" },
			]);
		expect(f.drawEntry("swarm-typed")).toEqual([
			"you → @all",
			"@All, o prazo é sexta",
			"@ana, @bruno are not up now: this waits in their mailboxes until they next join a run.",
		]);
		// When it reached no other agent, it is not to be typed again: this session's own has it.
		for (const id of ["ana", "bruno"]) {
			mkdirSync(box(id), { recursive: true });
			for (let i = 0; i < MAILBOX_MAX; i++) writeFileSync(join(box(id), `x${i}`), "");
		}
		expect(await type(f, "@all one more")).toBeUndefined();
		expect(f.notes.at(-1)).toMatch(/^@ana did not get it: its mailbox is full.*\n@bruno did not get it: /);
		expect(f.editor()).toBe("");
	});

	/** An agent that is up in the runs of two projects, neither of them the folder where the tests' Pi is open. */
	const inTwo = async (id: string) => {
		const h = {
			dir: agentFolder,
			env: { ...process.env, ...host },
			registry: Registry.forAgentDir(agentFolder),
			remove() {},
		};
		const runs = [
			await startRun(h, [id], { project: "/home/me/site" }),
			await startRun(h, [id, `${id}-2`], { project: "/home/me/docs" }),
		] as const;
		onTestFinished(async () => {
			for (const r of runs) await r.end();
			for (const x of [id, `${id}-2`]) rmSync(homeOf(x, host), { recursive: true, force: true });
		});
		return { runs, texts: () => runs.map((r) => r.board.entries.map((e) => e.text)) };
	};
	const WHICH = "@ana is in 2 runs now. Which one is this for?";

	it("finds its agent told of the other projects that it works in", async () => {
		await inTwo("ana");
		const told = async (f: ReturnType<typeof fakePi>) => {
			const systemPromptOptions = { sections: {} as Record<string, string> };
			await f.handlers.get("before_agent_start")!({ systemPromptOptions }, f.ctx);
			return systemPromptOptions.sections.projects;
		};
		// The folder's default agent is in no other project. This session's Pi is open as ana.
		expect(await told(fakePi())).toBeUndefined();
		const f = fakePi(undefined, { agent: "ana" });
		await f.handlers.get("session_start")!({ reason: "startup" }, f.ctx);
		expect(await told(f)).toMatch(
			/^You are at work in other projects at the same time as here:\n\n- \/home\/me\/site: .*\n- \/home\/me\/docs: .*The user can, with \/swarm runs\.$/s,
		);
		// While it coordinates a swarm it is @coordinator as well, who works in a third project, and has whois.
		await inTwo("coordinator");
		await f.swarmPlan();
		const both = await told(f);
		expect(both).toContain("- /home/me/docs, as @ana: ");
		expect(both).toContain("- /home/me/site, as @coordinator: ");
		expect(both).toContain("whois with your own name");
		const whois = async (name: string) => (await f.tool("whois", { name })).content[0]!.text;
		expect(await whois("@coordinator")).toMatch(
			/^who is @coordinator\n\nYou are at work in other projects too, in other processes of yours:\n\n- \/home\/me\/site: now waiting/,
		);
		expect(await whois("worker-1")).toBe("who is worker-1");
		// A run with it that starts while its turn goes on is told with the board, once.
		const board = async () => (await f.tool("read_board", {})).content[0]!.text;
		expect(await board()).not.toContain("Your other projects have changed");
		const h = { dir: agentFolder, env: { ...process.env, ...host }, registry: Registry.forAgentDir(agentFolder) };
		const later = await startRun({ ...h, remove() {} }, ["ana"], { project: "/home/me/later" });
		onTestFinished(() => later.end());
		expect(await board()).toMatch(
			/Your other projects have changed since this turn began\. .*- \/home\/me\/later, as @ana/s,
		);
		expect(await board()).not.toContain("Your other projects have changed");
	});

	it("is for the project that the user says, when the agent is in the runs of several", async () => {
		const { texts } = await inTwo("ana");
		const f = fakePi();
		f.answer((runs) => runs[1]);
		expect(await type(f, "@ana use tabs")).toBe("handled");
		expect([f.titles, f.selects]).toEqual([[WHICH], [["/home/me/site", "/home/me/docs"]]]);
		expect(texts()).toEqual([[], ["@ana use tabs"]]);
		expect(f.drawEntry("swarm-typed")).toEqual([
			"you → @ana",
			"@ana use tabs",
			"@ana has it on the board of its run in /home/me/docs.",
		]);
		// Esc sends nothing, and what was typed is there to send again. The run they said last is the first one.
		f.answer(() => undefined);
		expect(await type(f, "@ana one more")).toBe("handled");
		expect(f.selects.at(-1)).toEqual(["/home/me/docs", "/home/me/site"]);
		expect([f.notes.at(-1), f.editor()]).toEqual([
			"Not sent: @ana is in 2 runs now, and you did not say which one it is for.",
			"@ana one more",
		]);
		// @all is for each of them, wherever it is.
		expect(await type(f, "@all stop")).toBeUndefined();
		expect(f.titles).toHaveLength(2);
		expect(texts()).toEqual([["@all stop"], ["@ana use tabs", "@all stop"]]);
	});

	it("is not sent by `pi -p` to an agent in several projects, which says where to send it from", async () => {
		const { texts } = await inTwo("ana");
		const f = fakePi();
		const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		onTestFinished(() => {
			said.mockRestore();
			process.exitCode = undefined;
		});
		expect(await type(f, "@ana use tabs", {}, { ...f.ctx, hasUI: false, mode: "print" })).toBe("handled");
		expect(process.exitCode).toBe(1);
		expect(said.mock.calls).toEqual([
			[
				"Not sent: @ana is in 2 runs now, in /home/me/site and in /home/me/docs. Write from the folder of the run you mean, or in its own Pi.\n",
			],
		]);
		expect(texts()).toEqual([[], []]);
	});

	it("goes from a run to the project that the user says too, in the editor and on the board's screen", async () => {
		const { runs } = await inTwo("ana");
		// A member of this run is the one here, wherever else it is.
		await inTwo("worker-1");
		const f = fakePi();
		await f.swarmPlan();
		const asked = f.titles.length;
		f.log.length = 0;
		f.answer((at) => at[1]);
		expect(await type(f, "@worker-1 @ana use tabs")).toBe("handled");
		// What is for the run's own members alone asks nothing.
		await type(f, "@worker-1 @ana-2 @all go on");
		await type(f, "@worker-1 go on");
		expect(f.titles.slice(asked)).toEqual([WHICH]);
		expect(f.log.filter((l) => !l.startsWith("post "))).toEqual([
			`@ana has the user's posts at ${runs[1].addr}`,
			"the user posts to worker-1, ana",
			`@ana-2 has the user's posts at ${runs[1].addr}`,
			"the user posts to worker-1, ana-2, all",
			"the user posts to worker-1",
		]);

		f.ctx.ui.custom = async () => ({ type: "post" });
		f.ctx.ui.input = async () => "@ana tabs, please";
		f.log.length = 0;
		await f.commands.get("swarm")!.handler("board", f.ctx);
		expect(f.titles.slice(asked)).toEqual([WHICH, WHICH]);
		expect(f.log).toEqual([`@ana has the user's posts at ${runs[0].addr}`, "the user posts", "post @ana tabs, please"]);
		// One that it only speaks of does not get it, so nothing is asked.
		f.ctx.ui.input = async () => "tabs, as @ana has them";
		f.log.length = 0;
		await f.commands.get("swarm")!.handler("board", f.ctx);
		expect(f.titles.slice(asked)).toEqual([WHICH, WHICH]);
		expect(f.log).toEqual(["the user posts", "post tabs, as @ana has them"]);
		f.ctx.ui.input = async () => "@ana tabs, please";
		f.log.length = 0;
		f.answer(() => undefined);
		await f.commands.get("swarm")!.handler("board", f.ctx);
		expect(f.log).toEqual([]);
		expect(f.notes.at(-1)).toMatch(/^Not sent: /);
	});

	it("goes through the coordinator when the user has set that", async () => {
		const f = fakePi({ userPosts: "via-coordinator" });
		await f.swarmPlan();
		for (const text of ["@worker-1 use only the standard library", "@all use only the standard library"])
			expect(await type(f, text)).toBeUndefined();
		expect(f.log.filter((l) => l.startsWith("the user posts"))).toEqual([]);
	});

	it("waits in an agent's mailbox when no swarm runs and it is not up", async () => {
		makeHome("ana", host);
		const f = fakePi();
		expect(await type(f, "@ana na próxima vez, comece pelos testes", { images: [{}] })).toBe("handled");
		expect(waiting("ana", host).map((m) => m.message)).toMatchObject([
			{ from: "user", to: ["ana"], text: "@ana na próxima vez, comece pelos testes", folder: f.ctx.cwd },
		]);
		expect(f.drawEntry("swarm-typed")).toEqual([
			"you → @ana",
			"@ana na próxima vez, comece pelos testes",
			"@ana is not up now: this waits in its mailbox until it next joins a run.",
			"Its images were not sent: a post is text.",
		]);
		await f.commands.get("swarm")!.handler("agents", f.ctx);
		expect(f.drawEntry("swarm-agents").join("\n")).toContain("not up, and you can write to them: ");
		expect(f.drawEntry("swarm-agents").join("\n")).toContain("@ana (1 in its mailbox)");
	});

	it("comes back to the editor when it could not be sent, unless the user has begun another", async () => {
		makeHome("ana", host);
		mkdirSync(box("ana"), { recursive: true });
		for (let i = 0; i < MAILBOX_MAX; i++) writeFileSync(join(box("ana"), `x${i}`), "");
		const f = fakePi();
		expect(await type(f, "@ana one more")).toBe("handled");
		const why = `@ana did not get it: its mailbox is full: ${MAILBOX_MAX} messages wait in it`;
		expect([f.notes.at(-1), f.editor()]).toEqual([why, "@ana one more"]);
		expect(f.entries).not.toContain("swarm-typed");
		f.ctx.ui.setEditorText("something else");
		await type(f, "@ana and another");
		expect(f.editor()).toBe("something else");
	});

	it("is completed after an @ with the agents, then with files as ever, where the text begins with it", async () => {
		makeHome("ana", host);
		const f = fakePi();
		const files = { prefix: "@a", items: [{ value: "@a.txt", label: "a.txt" }] };
		const provider = f.completions[0]!({
			getSuggestions: async () => files,
			applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
		});
		const suggest = async (...lines: string[]) =>
			provider.getSuggestions(lines, lines.length - 1, lines.at(-1)!.length, { signal: new AbortController().signal });
		const ana = { value: "@ana", label: "@ana", description: "agent, not up: it goes to its mailbox" };
		const all = { value: "@all", label: "@all", description: "every agent" };
		expect(await suggest("@a")).toEqual({ prefix: "@a", items: [ana, all, ...files.items] });
		expect(await suggest("@bob, @a")).toEqual({ prefix: "@a", items: [ana, all, ...files.items] });
		expect(await suggest("@an")).toEqual({ prefix: "@an", items: [ana] });
		// Anywhere else, an @ names a file: what begins there goes to no agent.
		for (const lines of [["look at @a"], ["@a", "@a"], ["@a.t"], ["a"]]) expect(await suggest(...lines)).toBe(files);
		await f.swarmPlan();
		expect((await suggest("@worker-1"))!.items[0]).toMatchObject({ value: "@worker-1", description: "agent" });
		expect(await suggest("@al")).toEqual({ prefix: "@al", items: [{ ...all, description: "everyone in this run" }] });
		// What members write from other runs of theirs has a name on this board, and so has the answer to it.
		f.seen.secondNames = [
			["worker-1-in-docs", true],
			["worker-2-in-docs", false],
		];
		const name = (id: string, description: string) => ({ value: `@${id}`, label: `@${id}`, description });
		expect((await suggest("@worker-1-in"))!.items).toEqual([name("worker-1-in-docs", "agent")]);
		expect((await suggest("@worker-2-in"))!.items).toEqual([name("worker-2-in-docs", ana.description)]);
		f.log.length = 0;
		expect(await type(f, "@worker-1-in-docs thanks")).toBe("handled");
		expect(f.log).toEqual(["the user posts to worker-1-in-docs", "post @worker-1-in-docs thanks"]);
	});

	it("keeps its @ when Pi's own editor completes it, where a file that is completed loses it", async () => {
		makeHome("ana", host);
		const f = fakePi();
		const id = (t: string) => t;
		const own = new CombinedAutocompleteProvider([], tmpdir());
		const file = { value: "@a.txt", label: "a.txt", trigger: "@" };
		const editor = new Editor({ requestRender: () => {} } as unknown as TUI, {
			borderColor: id,
			selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id },
		});
		editor.setAutocompleteProvider(
			f.completions[0]!({
				getSuggestions: async (lines, line, col) => ({ prefix: lines[line]!.slice(0, col), items: [file] }),
				applyCompletion: (...args) => own.applyCompletion(...args),
			}),
		);
		const submitted: string[] = [];
		editor.onSubmit = (text) => submitted.push(text);
		const keys = (text: string) => {
			for (const k of text) editor.handleInput(k);
		};
		keys("@a");
		await until(() => editor.isShowingAutocomplete(), "the names");
		keys("\t");
		expect(editor.getText()).toBe("@ana ");
		keys("use utf-8\r");
		expect(submitted).toEqual(["@ana use utf-8"]);
		// Past @ana and @all is the file.
		keys("@a");
		await until(() => editor.isShowingAutocomplete(), "the names again");
		for (const down of ["\x1b[B", "\x1b[B"]) editor.handleInput(down);
		keys("\t");
		expect(editor.getText()).toBe("a.txt ");
	});

	it("keeps what agents wrote to the user until they have seen it", async () => {
		for (const id of ["ana", "user"]) makeKey(id, host);
		const f = fakePi();
		await f.swarmPlan();
		const say = (text: string, from = "ana") => {
			const at = Math.floor(Date.now() / 1000);
			const e = signerOf(from, host).sign(
				postTemplate(
					{ kind: "message", text, to: ["user"], created_at: at },
					(id) => publicKeyOf(id, host),
					() => undefined,
				),
			);
			const { id, pubkey, created_at, tags, sig } = e;
			const nostr = { id, pubkey, created_at, tags, sig };
			f.seen.opts!.onUserPost!({ seq: 7, ts: at * 1000, from, to: ["user"], kind: "message", text, nostr });
		};
		say("which encoding?");
		expect(f.messages.at(-1)!.content).toContain("which encoding?");
		// Here it was shown, so here it is not news; another session, or this one the next time, says it is.
		expect(f.status.get("swarm-mail")).toBeUndefined();
		const g = fakePi();
		expect(g.notes).toEqual(["1 new message for you from @ana: /swarm mail shows it."]);
		expect(g.status.get("swarm-mail")).toBe("1 new message: /swarm mail");
		// The user goes on in the session that showed it, so they have seen it.
		await type(f, "utf-8");
		expect(readdirSync(box("user", "cur"))).toEqual([expect.stringMatching(/:2,S$/)]);
		await until(() => g.status.get("swarm-mail") === undefined, "the other session's footer");

		say("and which line ends?");
		await until(() => g.status.get("swarm-mail") !== undefined, "the news in the other session's footer");
		expect(f.status.get("swarm-mail")).toBeUndefined();
		await g.commands.get("swarm")!.handler("mail", g.ctx);
		const shown = g.drawEntry("swarm-mail", 200).join("\n");
		expect(shown).toMatch(/^1 new message\n@ana \[message\] · .* · \/.*\nand which line ends\?$/);
		expect(shown).toContain(f.ctx.cwd);
		expect(readdirSync(box("user"))).toEqual([]);
		// With none new, the last ones.
		await g.commands.get("swarm")!.handler("mail", g.ctx);
		expect(g.drawEntry("swarm-mail", 200)[0]).toBe("No new message. The last ones");
		expect(g.drawEntry("swarm-mail", 200).join("\n")).toMatch(/which encoding\?\n\n@ana .*which line ends\?$/s);
		// What the system says is of the moment, and is no mail.
		makeKey("system", host);
		say("#3 did not reach @bob", "system");
		expect(readdirSync(box("user"))).toEqual([]);
		for (const s of [f, g]) await s.handlers.get("session_shutdown")!({ reason: "quit" }, s.ctx);
	});

	it("is a goal when more is said after /swarm mail, and says so when there is none", async () => {
		const f = fakePi();
		await f.commands.get("swarm")!.handler("mail", f.ctx);
		expect(f.notes).toEqual(["No messages. What agents write to @user is kept here."]);
		await f.commands.get("swarm")!.handler("mail merge for the newsletter", f.ctx);
		expect(f.userMessages.at(-1)).toContain("mail merge for the newsletter");
	});
});

describe("the default agent of the folder that Pi is open in", () => {
	// These sessions have the template that comes with swarmfs: the user has none of their own.
	beforeEach(() => rmSync(template, { recursive: true, force: true }));
	afterEach(() => {
		mkdirSync(template, { recursive: true });
		rmSync(join(agentFolder, "agents"), { recursive: true, force: true });
	});
	const OWN = [".pi/agents/default/SOUL.md", ".pi/agents/default/memory.md"];
	const prompt = (f: ReturnType<typeof fakePi>) => {
		const event = { systemPromptOptions: { sections: { another: "extension's" } as Record<string, string> } };
		f.handlers.get("before_agent_start")!(event, f.ctx);
		const { another, ...own } = event.systemPromptOptions.sections;
		expect(another).toBe("extension's");
		return own;
	};
	const call = (f: ReturnType<typeof fakePi>, toolName: string, input: unknown) =>
		(f.handlers.get("tool_call")!({ toolName, input }, f.ctx) as unknown as { reason: string } | undefined)?.reason;

	it("gets its files there, once, and has them in every session's prompt", async () => {
		const f = fakePi();
		expect(f.notes).toEqual([`Copied the default agent's template to this folder: AGENTS.md, ${OWN.join(", ")}`]);
		expect(f.active()).toContain("remember");
		expect(prompt(f).soul).toContain(join(f.ctx.cwd, OWN[0]!));
		expect(prompt(f).memory).toMatch(/No notes yet\.$/);
		const { content } = await f.tool("remember", { note: "The tests need Docker" });
		expect(content[0]!.text).toMatch(/^Kept in your memory\.md: - \d{4}-\d\d-\d\d: The tests need Docker$/);
		// The prompt stays as it was, and the next session in the folder starts with the note.
		expect(prompt(f).memory).toMatch(/No notes yet\.$/);
		f.handlers.get("session_start")!({ reason: "new" }, f.ctx);
		expect(prompt(f).memory).toMatch(/: The tests need Docker$/);
		expect(f.notes).toHaveLength(1);
	});

	it("coordinates a swarm as well, and keeps its notes in the folder then, too", async () => {
		const f = fakePi();
		await f.swarmPlan();
		const { soul, memory } = prompt(f);
		expect(soul).toMatch(/You are the default agent .*its @coordinator as well\..*You coordinate the team/s);
		expect(memory).not.toContain(join(agentFolder, "agents"));
		await f.tool("remember", { note: "Ask before a merge" });
		expect(readFileSync(join(f.ctx.cwd, OWN[1]!), "utf8")).toContain("Ask before a merge");
		await f.tool("swarm_finish", { summary: "Done" });
		expect(prompt(f).soul).not.toContain("@coordinator");
	});

	it("is not made by `pi -p`, which finds one that is there, nor in a folder the user does not trust", () => {
		const f = fakePi();
		const open = (cwd: string, ctx: object) => f.handlers.get("session_start")!({}, { ...f.ctx, cwd, ...ctx });
		const print = { hasUI: false, mode: "print" };
		const fresh = mkdtempSync(join(tmpdir(), "swarm-project-"));
		for (const ctx of [print, { isProjectTrusted: () => false }]) {
			open(fresh, ctx);
			expect(readdirSync(fresh)).toEqual([]);
			expect(prompt(f)).toEqual({});
		}
		open(f.ctx.cwd, print);
		expect(prompt(f).soul).toContain("You are the default agent of this folder");
		open(f.ctx.cwd, { isProjectTrusted: () => false });
		expect(prompt(f)).toEqual({});
	});

	it("reads its own files, and no other agent's, also when no swarm runs", () => {
		const f = fakePi();
		makeHome("ana", { PI_CODING_AGENT_DIR: agentFolder });
		const ana = join(agentFolder, "agents", "ana", "memory.md");
		expect(call(f, "read", { path: ana })).toContain("@ana's own: only @ana reads or changes");
		expect(call(f, "bash", { command: `cat ${ana}` })).toContain("@ana's own");
		expect(call(f, "read", { path: OWN[1]! })).toBeUndefined();
		expect(call(f, "edit", { path: OWN[0]! })).toBeUndefined();
	});

	it("says why when it cannot have its files", () => {
		const f = fakePi();
		const cwd = mkdtempSync(join(tmpdir(), "swarm-project-"));
		mkdirSync(join(cwd, ".pi", "agents", "default", "memory.md"), { recursive: true });
		f.handlers.get("session_start")!({}, { ...f.ctx, cwd });
		expect(f.notes.at(-1)).toMatch(
			/^This folder's default agent has no SOUL\.md and memory\.md in this session: EISDIR/,
		);
		expect(prompt(f)).toEqual({});
	});
});

describe("/swarm mount", () => {
	const HOME_SWARM = join(homedir(), "swarm");
	/** A running swarm, and `/swarm` typed with these arguments. */
	const running = async (userPosts?: "via-coordinator") => {
		const f = fakePi(userPosts && { userPosts });
		await f.swarmPlan();
		const swarm = (args: string) => f.commands.get("swarm")!.handler(args, f.ctx);
		f.log.length = 0;
		f.notes.length = 0;
		return { f, swarm };
	};

	it("mounts ~/swarm and shows what to type", async () => {
		const { f, swarm } = await running();
		await swarm("mount");
		expect(f.log).toEqual([`mount ${HOME_SWARM}`]);
		// Each command is alone on its line, to copy it whole.
		expect(f.notes.at(-1)!.split("\n")).toEqual([
			"The swarm's files are at ~/swarm. To write to an agent, as you:",
			"  echo 'use only the standard library' > ~/swarm/agents/worker-1/post",
			"What became of that post:",
			"  cat ~/swarm/agents/worker-1/post",
			"The next post for you. It waits for one, and Ctrl-C does not stop it:",
			"  cat ~/swarm/inbox",
			"/swarm unmount takes the folder away, and so does the end of the run.",
		]);

		await swarm("mount ~/elsewhere");
		expect(f.notes.at(-1)).toBe("The swarm's files are at ~/swarm already. /swarm unmount takes them away.");
		await swarm("unmount");
		expect(f.log.at(-1)).toBe(`unmount ${HOME_SWARM}`);
		expect(f.notes.at(-1)).toBe("The swarm's files are no longer at ~/swarm.");
		await swarm("unmount");
		expect(f.notes.at(-1)).toContain("are not mounted");
		// A path may have spaces.
		await swarm("mount '/tmp/my files'");
		expect(f.log.at(-1)).toBe("mount /tmp/my files");
		expect(f.confirms).toEqual([]);
		expect(f.notes.at(-1)).toContain("cat '/tmp/my files'/inbox");
		// A folder that Pi's editor has completed after an @, which the Pi's of before 1.11 leave there.
		await swarm("unmount");
		await swarm("mount @~/files");
		expect(f.log.at(-1)).toBe(`mount ${join(homedir(), "files")}`);
	});

	it("asks once whether a run that hears the user through the coordinator takes their posts too", async () => {
		const { f, swarm } = await running("via-coordinator");
		await swarm("mount");
		expect(f.log).toEqual([`mount ${HOME_SWARM}`, "take user posts"]);
		expect(f.confirms).toEqual([expect.stringMatching(/^Post to the agents yourself\? .*for this run only\.$/)]);
		expect(f.notes.at(-1)).toContain("To write to an agent, as you:");
		await swarm("unmount");
		await swarm("mount");
		expect(f.confirms).toHaveLength(1);
	});

	it("mounts for reading only when the user keeps posting through the coordinator", async () => {
		const { f, swarm } = await running("via-coordinator");
		f.confirm(false);
		await swarm("mount ~/my files");
		expect(f.log).toEqual([`mount ${join(homedir(), "my files")}`]);
		expect(f.notes.at(-1)).toContain(`The swarm's files are at '${homedir()}/my files', for you to read.`);
		expect(f.notes.at(-1)).not.toContain("echo");
		expect(f.notes.at(-1)).toContain("set userPosts to direct");
	});

	it("says why it cannot, and asks nothing then", async () => {
		const { f, swarm } = await running();
		f.seen.noMount = "9pfuse was not found.";
		await swarm("mount");
		expect(f.notes.at(-1)).toBe("Could not mount the swarm's files: 9pfuse was not found.");
		expect(f.confirms).toEqual([]);

		const idle = fakePi();
		for (const sub of ["mount", "unmount"]) {
			await idle.commands.get("swarm")!.handler(sub, idle.ctx);
			expect(idle.notes.at(-1)).toContain("No swarm is running, so there are no files to mount.");
		}
	});

	it("takes a goal that starts with the word mount for a goal", async () => {
		const f = fakePi();
		await f.commands.get("swarm")!.handler("mount the new disk and move the logs there", f.ctx);
		expect(f.userMessages.at(-1)).toContain("mount the new disk and move the logs there");
		expect(f.notes).toEqual([]);
	});

	it("completes no file names in the mounted folder, where Pi would wait for itself", async () => {
		const { f, swarm } = await running();
		await swarm("mount");
		await swarm("unmount");
		await swarm("mount");
		expect(f.completions).toHaveLength(1);
		const asked: string[] = [];
		const item = { items: [], prefix: "" };
		const provider = f.completions[0]!({
			getSuggestions: async (lines) => {
				asked.push(lines[0]!);
				return item;
			},
			applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
		});
		const suggest = (text: string) =>
			provider.getSuggestions([text], 0, text.length, { signal: new AbortController().signal });
		const triggers = (text: string) => provider.shouldTriggerFileCompletion!([text], 0, text.length);
		for (const typed of [
			"~/swarm/",
			"look at ~/swarm/agents/wor",
			"@~/swarm/goal",
			`"${HOME_SWARM}/dra`,
			`${HOME_SWARM}/agents/../`,
		]) {
			expect(await suggest(typed), typed).toBeNull();
			expect(triggers(typed), typed).toBe(false);
		}
		expect(asked).toEqual([]);
		for (const typed of ["~/swar", "~/swarm-notes/", "src/in", "the ~/other/swarm/x", "file://host/x", "file:///%zz"]) {
			expect(await suggest(typed), typed).toBe(item);
			expect(triggers(typed), typed).toBe(true);
		}
		await swarm("unmount");
		expect(await suggest("~/swarm/")).toBe(item);
	});

	it("keeps the coordinator's tools out of the mounted folder, without asking the folder itself", async () => {
		const { f, swarm } = await running();
		await swarm("mount /tmp/run-files");
		const call = (toolName: string, input: object) =>
			f.handlers.get("tool_call")!({ toolName, input }, f.ctx) as unknown as { reason?: string } | undefined;
		const why = /^Refused: \/tmp\/run-files\S* is in the folder where the user reads and posts, as @user/;
		expect(call("read", { path: "/tmp/run-files/goal" })?.reason).toMatch(why);
		expect(call("bash", { command: "cat /tmp/run-files/inbox" })?.reason).toMatch(why);
		expect(call("bash", { command: "echo hi > /tmp/run-files/agents/worker-1/post" })?.reason).toMatch(why);
		expect(call("bash", { command: "cat /tmp/other" })).toBeUndefined();
	});
});
