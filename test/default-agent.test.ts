import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUNDLED_TEMPLATE, copyTemplate, defaultAgent } from "../src/default-agent.ts";
import { othersRefusal } from "../src/guard.ts";
import { defaultHome, homeOf, loadSoul, othersFiles, rememberIn } from "../src/home.ts";
import { RESERVED } from "../src/plan.ts";
import { selfSections } from "../src/session-agent.ts";
import { DEFAULT_AGENT } from "../src/types.ts";

const OWN = [".pi/agents/default/SOUL.md", ".pi/agents/default/memory.md"];
let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "swarm-default-")));
	env = { HOME: home };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** A folder in the home folder, with these files. */
function project(name: string, files: Record<string, string> = {}): string {
	const dir = join(home, name);
	mkdirSync(dir, { recursive: true });
	for (const [f, text] of Object.entries(files)) {
		mkdirSync(join(dir, f, ".."), { recursive: true });
		writeFileSync(join(dir, f), text);
	}
	return dir;
}
const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });

describe("the template of the default agent", () => {
	it("is copied to the folder that Pi is opened in", () => {
		const dir = project("work");
		expect(copyTemplate(dir, env)).toEqual(["AGENTS.md", ...OWN]);
		for (const f of ["AGENTS.md", "SOUL.md", "memory.md"])
			expect(read(dir, f === "AGENTS.md" ? f : `.pi/agents/default/${f}`)).toBe(read(BUNDLED_TEMPLATE, f));
		expect(read(dir, OWN[1]!)).toBe("");
		// Only this user reads what the agent notes.
		expect(statSync(defaultHome(dir)).mode & 0o777).toBe(0o700);
		expect(statSync(join(dir, OWN[1]!)).mode & 0o777).toBe(0o600);
	});

	it("is copied every time, but only the files that are missing", () => {
		const dir = project("work", { "AGENTS.md": "Run make.", [OWN[0]!]: "I am Ana.", [OWN[1]!]: "- a note" });
		expect(copyTemplate(dir, env)).toEqual([]);
		expect([read(dir, "AGENTS.md"), read(dir, OWN[0]!), read(dir, OWN[1]!)]).toEqual([
			"Run make.",
			"I am Ana.",
			"- a note",
		]);
		rmSync(join(dir, OWN[0]!));
		expect(copyTemplate(dir, env)).toEqual([OWN[0]]);
		expect(read(dir, OWN[1]!)).toBe("- a note");
	});

	it("leaves the agent's own files out of git, unless the user takes that back, and AGENTS.md in it", () => {
		const dir = project("work");
		git(dir, "init", "-q");
		copyTemplate(dir, env);
		expect(git(dir, "status", "--porcelain", "-uall")).toBe("?? AGENTS.md\n");
		rmSync(join(defaultHome(dir), ".gitignore"));
		copyTemplate(dir, env);
		expect(git(dir, "status", "--porcelain", "-uall")).toContain(OWN[0]!);
	});

	it("brings no AGENTS.md where agents have instructions already, which it could hide", () => {
		expect(copyTemplate(project("claude", { "CLAUDE.md": "Run make." }), env)).toEqual(OWN);
		// In a repository, those of a folder above are its own. Outside one, the folder above is another matter.
		const repo = project("repo", { "AGENTS.md": "Run make.", "packages/one/x": "" });
		git(repo, "init", "-q");
		expect(copyTemplate(join(repo, "packages/one"), env)).toEqual(OWN);
		const plain = project("plain", { "AGENTS.md": "Run make.", "one/x": "" });
		expect(copyTemplate(join(plain, "one"), env)).toEqual(["AGENTS.md", ...OWN]);
	});

	it("is not for the home folder or one above it, nor for a folder of Pi's own", () => {
		const member = project("work/.pi/swarms/run/worktrees/worker-1");
		for (const dir of [home, join(home, ".."), "/", member, project(".pi/agent/agents/ana")])
			expect(copyTemplate(dir, env)).toEqual([]);
		expect(existsSync(join(home, "AGENTS.md"))).toBe(false);
		expect(readdirSync(member)).toEqual([]);
	});

	it("can be the user's own, which is copied in its place", () => {
		const template = project(".pi/agent/template", { "SOUL.md": "You are Ana." });
		const dir = project("work");
		expect(copyTemplate(dir, env)).toEqual([OWN[0]]);
		expect(read(dir, OWN[0]!)).toBe("You are Ana.");
		// Without a memory.md in it, the agent keeps no notes.
		expect(defaultAgent(dir)).toEqual({ home: defaultHome(dir), soul: "You are Ana." });
		// Empty, it copies nothing, not even a folder.
		rmSync(join(template, "SOUL.md"));
		const other = project("other");
		expect(copyTemplate(other, env)).toEqual([]);
		expect(readdirSync(other)).toEqual([]);
	});

	it.skipIf(process.getuid?.() === 0)("says so when the folder takes no files", () => {
		const dir = project("work");
		chmodSync(dir, 0o500);
		expect(() => copyTemplate(dir, env)).toThrow(/EACCES/);
	});

	it("follows no link out of the folder, to read or to write", () => {
		const secret = project("elsewhere", { key: "SECRET", "memory.md": "SECRET" });
		const linked = project("linked", { ".pi/x": "" });
		symlinkSync(secret, join(linked, ".pi", "agents"));
		expect(() => copyTemplate(linked, env)).toThrow("is a link to outside this folder");
		expect(readdirSync(secret).sort()).toEqual(["key", "memory.md"]);
		for (const f of OWN) {
			const dir = project(`file-${f.at(-4)}`, { ".pi/agents/default/x": "" });
			symlinkSync(join(secret, "key"), join(dir, f));
			expect(() => defaultAgent(dir)).toThrow("is a link to outside this folder");
		}
	});
});

describe("the default agent", () => {
	it("is what its files say, and keeps notes there", () => {
		const dir = project("work");
		expect(defaultAgent(dir)).toBeUndefined();
		copyTemplate(dir, env);
		writeFileSync(join(dir, OWN[0]!), "\nYou are Ana.\n");
		rememberIn(defaultHome(dir), "The tests\nneed Docker", undefined, new Date("2026-12-23T10:00:00Z"));
		expect(read(dir, OWN[1]!)).toBe("- 2026-12-23: The tests need Docker\n");
		const self = { id: DEFAULT_AGENT, ...defaultAgent(dir)! };
		expect(self).toMatchObject({ soul: "You are Ana.", memory: { text: "- 2026-12-23: The tests need Docker" } });
		const { soul, memory } = selfSections(self);
		expect(soul).toContain(join(dir, OWN[0]!));
		expect(soul).toMatch(/what the user types without naming an agent is for you\..*\n\nYou are Ana\.$/s);
		expect(memory).toContain("notes you kept in earlier sessions in this folder, oldest first");
		expect(memory).toMatch(/\n\n- 2026-12-23: The tests need Docker$/);
	});

	it("coordinates a swarm as well while one runs, with that agent's duty and notes", () => {
		const dir = project("work");
		copyTemplate(dir, env);
		const duty = loadSoul("coordinator", "coordinator", env);
		const notes = (text: string) => ({ text, path: "/a/memory.md", cut: false });
		const self = { id: DEFAULT_AGENT, ...defaultAgent(dir)! };
		const both = selfSections(self, { soul: duty, memory: notes("- ask first") });
		expect(both.soul).toMatch(
			/You are the default agent.*its @coordinator as well\. While it runs, this comes first\./s,
		);
		expect(both.soul!.endsWith(duty.text)).toBe(true);
		expect(both.memory).toMatch(/No notes yet\.\n\nYou have notes from coordinating.*\n\n- ask first$/s);
		// No notes from coordinating: nothing is said of them.
		expect(selfSections(self, { soul: duty, memory: notes("") }).memory).not.toContain("coordinating");
		// In a folder without a default agent, a swarm's coordinator is what it was.
		const alone = selfSections(undefined, { soul: duty, memory: notes("") });
		expect(alone.soul).toMatch(/^This is your role's default SOUL\.md/);
		expect(alone.memory).toMatch(
			/^This is your memory\.md, at \/a\/memory\.md: notes you kept in earlier runs.*No notes yet\.$/s,
		);
		expect(selfSections(undefined)).toEqual({});
	});

	it("is the only one that reads its files, and reads no other agent's", () => {
		const dir = project("work");
		const other = project("other");
		for (const d of [dir, other]) copyTemplate(d, env);
		const session = othersFiles("coordinator", { env, defaultHome: defaultHome(dir) });
		const member = othersFiles("worker-1", { env });
		const soul = join(dir, OWN[0]!);
		expect(session(soul)).toBeUndefined();
		expect(session(join(dir, ".pi", "agents"))).toBeUndefined();
		const not = /is a default agent's own, the one that answers the user in Pi: only that agent reads/;
		expect(member(soul)).toMatch(not);
		expect(session(join(other, OWN[1]!))).toMatch(not);
		expect(member(join(dir, ".pi", "agents"))).toContain("holds a default agent's own folder");
		expect(othersRefusal(`cat ${OWN[0]}`, dir, member, env)).toMatch(not);
		expect(othersRefusal(`cat ${OWN[0]}`, dir, session, env)).toBeUndefined();
		// The host's agents have theirs to themselves, too.
		expect(session(join(homeOf("worker-1", env), "SOUL.md"))).toContain("@worker-1's own");
		// Files that other extensions keep in either folder are nobody's.
		expect(member(join(dir, ".pi", "agents", "scout.md"))).toBeUndefined();
		expect(member(join(project("none", { ".pi/agents/scout.md": "" }), ".pi", "agents"))).toBeUndefined();
		expect(session(join(home, ".pi", "agent", "agents", "scout.md"))).toBeUndefined();
	});

	it("shares its name with no member", () => {
		expect(RESERVED.has("default")).toBe(true);
	});
});
