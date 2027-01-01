// The agent that the user's own Pi session is (session-agent.ts): the folder's default agent, or the one
// that Pi was opened as with --agent.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyTemplate } from "../src/default-agent.ts";
import { defaultHome, homeOf, loadSoul, mailboxOf, makeHome, othersFiles } from "../src/home.ts";
import { makeKey, postTemplate, publicKeyOf, signerOf } from "../src/identity.ts";
import { deliver } from "../src/mail/maildir.ts";
import { namesPath } from "../src/remote/hosts.ts";
import { AGENT_FLAG, notToBe, selfSections, sessionAgent } from "../src/session-agent.ts";

const dirs: string[] = [];
const folder = (name: string) => {
	const d = mkdtempSync(join(tmpdir(), `swarm-self-${name}-`));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Open = {
	flag?: string;
	ui?: boolean;
	trusted?: boolean;
	reason?: string;
	/** How Pi runs (ctx.mode): in RPC mode it takes an answer only once session_start is over. */
	mode?: "tui" | "rpc";
	answer?: (choices: string[]) => unknown;
};

/** A computer with a project folder, where Pi can be opened as the user says. */
function computer() {
	const pi = folder("pi");
	const env = { PI_CODING_AGENT_DIR: pi } as NodeJS.ProcessEnv;
	const cwd = folder("project");
	const open = async ({ flag, ui = true, trusted = true, reason = "startup", mode = "tui", answer }: Open = {}) => {
		let active = ["read"];
		const flags: string[] = [];
		const notes: string[] = [];
		const asked: { title: string; choices: string[] }[] = [];
		const status = new Map<string, string | undefined>();
		const self = sessionAgent(
			{
				registerFlag: (name: string) => flags.push(name),
				getFlag: (name: string) => (name === AGENT_FLAG ? flag : undefined),
				getActiveTools: () => active,
				setActiveTools: (names: string[]) => {
					active = names;
				},
			} as never,
			env,
		);
		const ctx = {
			cwd,
			mode,
			hasUI: ui,
			isProjectTrusted: () => trusted,
			ui: {
				theme: { fg: (_: string, s: string) => s },
				notify: (text: string) => notes.push(text),
				setStatus: (k: string, v?: string) => status.set(k, v),
				select: async (title: string, choices: string[]) => {
					asked.push({ title, choices });
					return answer?.(choices);
				},
			},
		} as never;
		await self.start(ctx, reason);
		return { self, ctx, flags, notes, asked, footer: () => status.get("swarm-agent"), tools: () => active };
	};
	/** An agent of this computer, with these files of its own. */
	const agent = (id: string, files: Record<string, string> = {}) => {
		const home = makeHome(id, env);
		for (const [f, text] of Object.entries(files)) writeFileSync(join(home, f), text);
		return home;
	};
	return { env, cwd, open, agent };
}

describe("the agent of the user's own session", () => {
	it("is the folder's default agent, whose files are in that folder and whose key is this computer's", async () => {
		const { env, cwd, open } = computer();
		const { self, flags, notes, asked, footer, tools } = await open();
		expect(flags).toEqual([AGENT_FLAG]);
		expect(self.id).toBe("default");
		expect(self.folder()).toBe(defaultHome(cwd));
		expect(self.sections().soul).toMatch(/^This is your SOUL\.md, at .*You are the default agent of this folder/);
		expect(self.forPlan()).toEqual({});
		expect(self.names()).toEqual(["default", "coordinator"]);
		expect(notes).toEqual([expect.stringContaining("Copied the default agent's template")]);
		expect([asked, footer()]).toEqual([[], undefined]);
		expect(tools()).toEqual(["read", "remember"]);
		// It has a folder beside the other agents', with its key. Its SOUL.md and memory.md are the project's.
		const home = homeOf("default", env);
		expect(readdirSync(home).sort()).toEqual(["key", "pubkey"]);
		expect(statSync(join(home, "key")).mode & 0o777).toBe(0o600);
		// What it notes stays in the project.
		self.remember("The tests need Docker");
		expect(readFileSync(join(defaultHome(cwd), "memory.md"), "utf8")).toMatch(/^- \S+: The tests need Docker\n$/);
		// It has no mailbox: what is for it is typed here.
		expect(self.mail(false)).toBeUndefined();
	});

	it("is another one with --agent: that agent's SOUL.md, memory.md, key and footer", async () => {
		const { env, cwd, open, agent } = computer();
		const home = agent("worker-1", { "SOUL.md": "You are Ana.\n", "memory.md": "- 2026-12-01: use tabs\n" });
		copyTemplate(cwd, env);
		writeFileSync(join(defaultHome(cwd), "SOUL.md"), "You are Bia.\n");
		for (const flag of ["worker-1", " @Worker-1 "]) {
			const { self, asked, footer, tools } = await open({ flag });
			expect([self.id, footer(), asked]).toEqual(["worker-1", "@worker-1", []]);
			const { soul, memory } = self.sections();
			expect(soul).toBe(
				`This is your SOUL.md, at ${join(home, "SOUL.md")}. You are @worker-1, and this is the user's own Pi session, which they opened as you: what the user types without naming an agent is for you. This file is yours alone: no other agent reads it.\n\nYou are Ana.`,
			);
			expect(memory).toContain(`at ${join(home, "memory.md")}: notes you kept in earlier runs and sessions`);
			expect(memory).toMatch(/\n\n- 2026-12-01: use tabs$/);
			expect(tools()).toContain("remember");
			expect(self.forPlan()).toEqual({ session: "worker-1" });
			expect(self.names()).toEqual(["worker-1", "coordinator"]);
			// The folder's default agent is another agent now.
			expect(self.folder()).toBeUndefined();
		}
		expect(publicKeyOf("worker-1", env)).toMatch(/^[0-9a-f]{64}$/);
		const { self } = await open({ flag: "worker-1" });
		self.remember("Ask before a new dependency");
		// Its notes go with it to other folders, so each says which one it is of.
		const [, note] = readFileSync(join(home, "memory.md"), "utf8").trim().split("\n");
		expect(note!.replace(/^- \d{4}-\d\d-\d\d/, "")).toBe(` in ${cwd}: Ask before a new dependency`);
		expect(readFileSync(join(defaultHome(cwd), "memory.md"), "utf8")).toBe("");
	});

	it("is that agent in any folder, one whose files the user does not trust among them", async () => {
		const { cwd, open, agent } = computer();
		agent("worker-1", { "SOUL.md": "You are Ana.\n" });
		const { self, notes } = await open({ flag: "worker-1", trusted: false });
		expect(self.sections().soul).toMatch(/You are Ana\.$/);
		// Nothing is copied to such a folder, and it has no default agent.
		expect([notes, existsSync(join(cwd, ".pi"))]).toEqual([[], false]);
		const plain = await open({ trusted: false });
		expect([plain.self.id, plain.self.sections()]).toEqual(["default", {}]);
		// What such a session notes of a run is the coordinator's, whose notes are of every project.
		const notesOf = join(agent("coordinator"), "memory.md");
		plain.self.remember("Ask before a merge");
		expect(readFileSync(notesOf, "utf8")).toContain(` in ${cwd}: Ask before a merge\n`);
	});

	it("says who it is without a SOUL.md, and where that would be", async () => {
		const { open, agent } = computer();
		const home = agent("reviewer");
		const { self } = await open({ flag: "reviewer" });
		expect(self.sections().soul).toBe(
			`You are @reviewer, and this is the user's own Pi session, which they opened as you: what the user types without naming an agent is for you. You have no SOUL.md yet. It would be at ${join(home, "SOUL.md")}, say who you are and what your duty is, and be yours alone.`,
		);
		expect(self.sections().memory).toMatch(/No notes yet\.$/);
	});

	it("makes an agent that does not exist only when the user says so, and asks once", async () => {
		const { env, open, agent } = computer();
		agent("worker-1");
		makeKey("user", env);
		const no = await open({ flag: "tester", answer: () => undefined });
		expect(no.asked).toEqual([
			{
				title: "There is no agent @tester on this computer yet, which has @worker-1. Make it?",
				choices: ["Yes, make @tester", "No, open Pi as the default agent of this folder"],
			},
		]);
		expect([no.self.id, existsSync(homeOf("tester", env))]).toEqual(["default", false]);
		// A new session in the same Pi, or one resumed there, does not ask again.
		for (const reason of ["new", "resume", "reload"]) {
			await no.self.start(no.ctx, reason);
			expect(no.self.id).toBe("default");
		}
		expect(no.asked).toHaveLength(1);
		const yes = await open({ flag: "tester", answer: (choices) => choices[0] });
		expect([yes.self.id, yes.footer()]).toEqual(["tester", "@tester"]);
		expect(yes.notes.at(-1)).toMatch(/^Made @tester\. Say who it is in .*tester\/SOUL\.md\.$/);
		expect(readdirSync(homeOf("tester", env)).sort()).toEqual(["key", "memory.md", "pubkey"]);
		// It is that agent in the next session of this Pi too.
		await yes.self.start(yes.ctx, "new");
		expect([yes.self.id, yes.asked.length]).toEqual(["tester", 1]);
	});

	it("over RPC, does not hold Pi up for the answer, without which Pi would take none", async () => {
		const { env, open } = computer();
		let say = (_: string | undefined) => {};
		const said = new Promise<string | undefined>((resolve) => {
			say = resolve;
		});
		// Pi goes on although nobody has answered: open awaits start, as Pi awaits session_start.
		const { self, asked, footer } = await open({ flag: "ana", mode: "rpc", answer: () => said });
		expect(asked.map((a) => a.choices[0])).toEqual(["Yes, make @ana"]);
		let settled = false;
		const opened = self.opened.then(() => {
			settled = true;
		});
		await new Promise((r) => setTimeout(r, 20));
		expect([settled, existsSync(homeOf("ana", env))]).toEqual([false, false]);
		say("Yes, make @ana");
		await opened;
		expect([self.id, footer(), existsSync(homeOf("ana", env))]).toEqual(["ana", "@ana", true]);
	});

	it("without a screen, takes nothing for an agent that does not exist, and makes none", async () => {
		const { env, open } = computer();
		const { self, asked } = await open({ flag: "tester", ui: false });
		expect(self.refused).toBe(
			"there is no agent @tester on this computer yet. Open Pi with its screen to make it: pi --agent tester",
		);
		expect([asked, existsSync(homeOf("tester", env))]).toEqual([[], false]);
		// As the default agent, or as one that exists, there is nothing to refuse, and no file is left behind.
		expect((await open({ ui: false })).self.refused).toBeUndefined();
		expect(existsSync(homeOf("default", env))).toBe(false);
		makeHome("tester", env);
		const there = await open({ flag: "tester", ui: false });
		expect([there.self.id, there.self.refused]).toEqual(["tester", undefined]);
		expect(readdirSync(homeOf("tester", env))).toEqual(["memory.md"]);
	});

	it("is none with a name that is no agent's here", async () => {
		const { env, open } = computer();
		mkdirSync(dirname(namesPath(env.PI_CODING_AGENT_DIR!)), { recursive: true });
		writeFileSync(namesPath(env.PI_CODING_AGENT_DIR!), `name=ana-lab agent=ana sys=lab pubkey=${"a1".repeat(32)}\n`);
		const why = {
			user: "@user is a name that swarmfs uses itself, and no agent's",
			all: "@all is a name that swarmfs uses itself, and no agent's",
			"two words": '"two words" is no agent\'s name, which has only lowercase letters, digits and inner hyphens',
			"../user": '"../user" is no agent\'s name, which has only lowercase letters, digits and inner hyphens',
			"": '"" is no agent\'s name, which has only lowercase letters, digits and inner hyphens',
			"ana-lab": "@ana-lab is an agent of another computer, lab: open Pi there, with --agent ana",
		};
		for (const [flag, text] of Object.entries(why)) {
			expect(notToBe(flag, env)).toBe(text);
			const { self, notes, asked } = await open({ flag });
			expect([self.id, notes.at(-1), asked]).toEqual(["default", `This session is the default agent's: ${text}.`, []]);
			expect((await open({ flag, ui: false })).self.refused).toBe(text);
		}
		// `default` is the same as no flag.
		const { self, notes } = await open({ flag: "default" });
		expect([self.id, self.forPlan(), notes.filter((n) => n.startsWith("This session"))]).toEqual(["default", {}, []]);
	});

	it("as the coordinator has that agent's own files, said once while it coordinates", async () => {
		const { env, open, agent } = computer();
		agent("coordinator", { "SOUL.md": "You are Rui.\n", "memory.md": "- 2026-12-01: ask first\n" });
		const { self } = await open({ flag: "coordinator" });
		expect(self.names()).toEqual(["coordinator"]);
		// In a run without a coordinator it takes part as the default agent.
		expect(self.forPlan()).toEqual({});
		const duty = loadSoul("coordinator", "coordinator", env);
		const memory = { text: "- 2026-12-01: ask first", path: "/x/memory.md", cut: false };
		for (const s of [self.sections(), self.sections({ soul: duty, memory })]) {
			expect(s.soul!.match(/You are Rui\./g)).toHaveLength(1);
			expect(s.memory!.match(/ask first/g)).toHaveLength(1);
		}
		// Without a SOUL.md of its own, it has the role's while a swarm runs.
		const plain = selfSections({ id: "coordinator", home: "/x" }, { soul: { ...duty, text: "Duty.", own: false } });
		expect(plain.soul).toMatch(/^You are @coordinator, .*A swarm runs now, and you coordinate it\..*\n\nDuty\.$/s);
	});

	it("is given its mail with the turn that starts, once", async () => {
		const { env, open, agent } = computer();
		agent("worker-1");
		const { self } = await open({ flag: "worker-1" });
		expect(self.mail(false)).toBeUndefined();
		makeKey("user", env);
		const post = { kind: "message" as const, text: "use only the standard library", to: ["worker-1"] };
		const ts = Date.UTC(2026, 11, 24);
		const { id, pubkey, created_at, tags, sig } = signerOf("user", env).sign(
			postTemplate(
				{ ...post, created_at: ts / 1000 },
				(x) => publicKeyOf(x, env),
				() => undefined,
			),
		);
		deliver("worker-1", { ts, from: "user", ...post, nostr: { id, pubkey, created_at, tags, sig } }, env);
		const waiting = () => readdirSync(join(mailboxOf("worker-1", env), "new"));
		const text = self.mail(false)!;
		expect(text).toMatch(
			/^From your mailbox: a message written to you before this turn\. What the user typed here now comes first\. .*You have no board now, so if another agent needs an answer, tell the user what you would say\./,
		);
		expect(text).toContain("use only the standard library");
		// A turn that did not start leaves it there.
		expect(waiting()).toHaveLength(1);
		expect(self.mail(true)).toContain("To answer another agent, name it in `to` of a post.");
		self.began();
		expect(waiting()).toEqual([]);
		expect(self.mail(false)).toBeUndefined();
	});

	it("reads its own files alone: neither the default agent's nor another's", async () => {
		const { env, cwd, open, agent } = computer();
		for (const id of ["worker-1", "worker-2", "coordinator"]) agent(id);
		copyTemplate(cwd, env);
		const others = async (flag?: string) => {
			const { self } = await open(flag ? { flag } : {});
			const own = self.folder();
			return othersFiles(self.names(), { env, ...(own ? { defaultHome: own } : {}) });
		};
		const of = (id: string) => join(homeOf(id, env), "memory.md");
		const box = (id: string) => join(mailboxOf(id, env), "new");
		const default1 = join(defaultHome(cwd), "SOUL.md");
		const flagged = await others("worker-1");
		for (const own of [of("worker-1"), of("coordinator"), box("worker-1"), box("user")])
			expect(flagged(own)).toBeUndefined();
		expect(flagged(of("worker-2"))).toContain("is @worker-2's own");
		expect(flagged(default1)).toContain("is a default agent's own");
		expect(flagged(box("worker-2"))).toMatch(
			/is not your mailbox, which is .*worker-1 or .*user: only its owner reads it/,
		);
		expect(flagged(join(homeOf("worker-1", env), "key"))).toContain("is your secret key");
		const plain = await others();
		for (const own of [default1, of("coordinator"), box("user")]) expect(plain(own)).toBeUndefined();
		expect(plain(of("worker-1"))).toContain("is @worker-1's own");
		expect(plain(box("worker-1"))).toContain("is not your mailbox");
		expect(plain(join(homeOf("default", env), "key"))).toContain("is your secret key");
	});
});
