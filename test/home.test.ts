// Each agent's own folder: its SOUL.md and memory.md, which only it reads and changes.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	defaultSoul,
	hasHome,
	homeOf,
	loadMemory,
	loadSoul,
	MEMORY_MAX,
	mailboxOf,
	makeHome,
	memorySection,
	NOTE_MAX,
	othersFiles,
	remember,
	soulSection,
	unmakeHome,
	usersFiles,
} from "../src/home.ts";
import { makeKey } from "../src/identity.ts";

/** A host of its own: Pi's agent folder in a fresh temporary folder. */
function host() {
	const root = mkdtempSync(join(tmpdir(), "swarm-home-"));
	const env = { HOME: root, PI_CODING_AGENT_DIR: join(root, ".pi", "agent") };
	return { root, env, agents: join(root, ".pi", "agent", "agents") };
}

describe("an agent's own folder", () => {
	it("is one folder per agent, under Pi's agent folder, and an id is one path segment", () => {
		const { env, agents } = host();
		expect(homeOf("worker-1", env)).toBe(join(agents, "worker-1"));
		for (const bad of ["", ".", "..", "a/b", "a\\b"]) expect(() => homeOf(bad, env)).toThrow(/Not an agent id/);
	});

	it("is made with an empty memory.md that only its owner may open, keeping what is there", () => {
		const { env, agents } = host();
		expect(hasHome("worker-1", env)).toBe(false);
		const home = makeHome("worker-1", env);
		expect(home).toBe(join(agents, "worker-1"));
		expect(hasHome("worker-1", env)).toBe(true);
		expect(statSync(home).mode & 0o777).toBe(0o700);
		expect(statSync(join(home, "memory.md")).mode & 0o777).toBe(0o600);
		expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("");
		// No SOUL.md is made: without one the agent has its role's default, which can change.
		expect(existsSync(join(home, "SOUL.md"))).toBe(false);
		writeFileSync(join(home, "memory.md"), "- 2026-12-01: keep me\n");
		makeHome("worker-1", env);
		expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("- 2026-12-01: keep me\n");
	});

	it("is taken away again only while it holds no more than it was made with", () => {
		const { env } = host();
		const make = (id: string) => {
			const home = makeHome(id, env);
			makeKey(id, env);
			return home;
		};
		const fresh = make("fresh");
		unmakeHome("fresh", env);
		expect(existsSync(fresh)).toBe(false);
		unmakeHome("fresh", env);
		for (const [file, text] of [
			["memory.md", "- 2026-12-01: keep me\n"],
			["SOUL.md", ""],
			["contacts", ""],
		] as const) {
			const home = make("known");
			writeFileSync(join(home, file), text);
			unmakeHome("known", env);
			expect(existsSync(join(home, "key")), file).toBe(true);
			rmSync(join(home, file));
		}
	});

	it("loads the agent's own SOUL.md, or its role's default when it has none or an empty one", () => {
		const { env } = host();
		const home = makeHome("ana", env);
		expect(loadSoul("ana", "worker", env)).toEqual({
			text: defaultSoul("worker"),
			path: join(home, "SOUL.md"),
			own: false,
		});
		writeFileSync(join(home, "SOUL.md"), "  \n");
		expect(loadSoul("ana", "worker", env).own).toBe(false);
		writeFileSync(join(home, "SOUL.md"), "I am Ana. I write parsers, and I test them first.\n");
		expect(loadSoul("ana", "worker", env)).toMatchObject({
			text: "I am Ana. I write parsers, and I test them first.",
			own: true,
		});
		// An agent that does not exist yet has the default too.
		expect(loadSoul("bruno", "verifier", env)).toMatchObject({ text: defaultSoul("verifier"), own: false });
	});

	it("keeps each note on one dated line, and refuses an empty, a long or a homeless note", () => {
		const { env } = host();
		const day = new Date("2026-12-18T10:00:00Z");
		const note = (text: string, project?: string, at = day) => remember("ana", text, project, env, at);
		expect(() => note("the tests need make")).toThrow(/no folder at .*ana yet/);
		const home = makeHome("ana", env);
		expect(note("  the tests\n need   make  ")).toBe("- 2026-12-18: the tests need make");
		note("the parser is src/reader.py");
		expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(
			"- 2026-12-18: the tests need make\n- 2026-12-18: the parser is src/reader.py\n",
		);
		// The same note again, as models do, is there once, with its first date.
		expect(note("the tests need make", undefined, new Date())).toBe("- 2026-12-18: the tests need make");
		expect(readFileSync(join(home, "memory.md"), "utf8").match(/need make/g)).toHaveLength(1);
		expect(() => note(" \n ")).toThrow(/needs a note/);
		expect(() => note("x".repeat(NOTE_MAX + 1))).toThrow(`keep it to ${NOTE_MAX} at most`);
	});

	it("says of each note in which project it was kept, for an agent that works in several", () => {
		const { env } = host();
		const day = new Date("2026-12-18T10:00:00Z");
		const home = makeHome("ana", env);
		const note = (text: string, project?: string) => remember("ana", text, project, env, day);
		const site = join(homedir(), "site");
		expect(memorySection(loadMemory("ana", env)!)).not.toContain("in which project");
		expect(note("The tests need Docker", site)).toBe("- 2026-12-18 in ~/site: The tests need Docker");
		// The same note once of each project: in another, it says that it holds there too.
		note("The tests need Docker", site);
		note("The tests need Docker", "/srv/docs");
		// One from before notes said this counts for every project.
		note("The user likes tabs");
		expect(note("The user likes tabs", site)).toBe("- 2026-12-18: The user likes tabs");
		const notes = [
			"- 2026-12-18 in ~/site: The tests need Docker",
			"- 2026-12-18 in /srv/docs: The tests need Docker",
			"- 2026-12-18: The user likes tabs",
		];
		expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(`${notes.join("\n")}\n`);
		expect(memorySection(loadMemory("ana", env)!)).toContain(
			"oldest first. Each says in which project you kept it: what it says of that one may not hold in another.",
		);
	});

	it("loads memory.md whole, or its newest whole notes when it is too long", () => {
		const { env } = host();
		expect(loadMemory("ana", env)).toBeUndefined();
		const home = makeHome("ana", env);
		expect(loadMemory("ana", env)).toEqual({ text: "", path: join(home, "memory.md"), cut: false });
		const notes = Array.from({ length: 400 }, (_, i) => `- 2026-12-01: note ${i} ${"x".repeat(60)}`);
		writeFileSync(join(home, "memory.md"), `${notes.join("\n")}\n`);
		const m = loadMemory("ana", env)!;
		expect(m.cut).toBe(true);
		expect(Buffer.byteLength(m.text)).toBeLessThanOrEqual(MEMORY_MAX);
		expect(m.text.endsWith(notes.at(-1)!)).toBe(true);
		expect(m.text.startsWith("- 2026-12-01: note ")).toBe(true);
		expect(m.text).not.toContain("note 0 ");
	});

	it("puts the soul and the memory in the system prompt as the agent's alone", () => {
		const { env } = host();
		const home = makeHome("ana", env);
		const soul = soulSection(loadSoul("ana", "worker", env));
		expect(soul).toContain(
			`This is your role's default SOUL.md: you have none of your own at ${join(home, "SOUL.md")}.`,
		);
		expect(soul).toContain("it is yours alone: no other agent reads it.");
		expect(soul.endsWith(defaultSoul("worker"))).toBe(true);
		writeFileSync(join(home, "SOUL.md"), "I am Ana.\n");
		expect(soulSection(loadSoul("ana", "worker", env))).toMatch(
			/^This is your SOUL\.md, at .*SOUL\.md\. .*\n\nI am Ana\.$/s,
		);
		expect(memorySection(loadMemory("ana", env)!)).toMatch(/use the remember tool\.\n\nNo notes yet\.$/);
		remember("ana", "the tests need make", undefined, env);
		expect(memorySection(loadMemory("ana", env)!)).toMatch(
			/oldest first\..*\n\n- \d{4}-\d\d-\d\d: the tests need make$/s,
		);
		expect(memorySection({ text: "- n", path: "/m", cut: true })).toContain(
			"Older notes are left out here; read the file for them.",
		);
	});
});

describe("other agents' files", () => {
	it("are another agent's folder, the folder of them all, teammates' sessions and Pi's sessions", () => {
		const { root, env, agents } = host();
		for (const id of ["ana", "bruno"]) makeHome(id, env);
		const sessions = join(root, "project", ".pi", "swarms", "run-1", "sessions");
		for (const s of ["ana", "bruno"]) mkdirSync(join(sessions, s), { recursive: true });
		const pi = join(env.PI_CODING_AGENT_DIR, "sessions");
		mkdirSync(pi, { recursive: true });
		const others = othersFiles("ana", {
			env,
			sessions: { root: sessions, own: join(sessions, "ana") },
			piSessions: true,
		});
		// Its own folder and session are its own.
		expect(others(join(agents, "ana", "memory.md"))).toBeUndefined();
		expect(others(join(agents, "ana", "SOUL.md"))).toBeUndefined();
		expect(others(join(sessions, "ana", "x.jsonl"))).toBeUndefined();
		expect(others(join(root, "project", "src", "app.py"))).toBeUndefined();
		expect(others(join(agents, "bruno", "memory.md"))).toBe(
			`${join(agents, "bruno", "memory.md")} is @bruno's own: only @bruno reads or changes its SOUL.md and memory.md, and only its process uses its key.`,
		);
		expect(others(join(agents, "bruno"))).toContain("is @bruno's own");
		expect(others(agents)).toContain(
			`holds every agent's own folder: each agent reads only its own. Yours is ${join(agents, "ana")}.`,
		);
		expect(others(join(sessions, "bruno", "x.jsonl"))).toContain("is in the run's sessions");
		expect(others(sessions)).toContain("is in the run's sessions");
		expect(others(join(pi, "s.jsonl"))).toContain("holds the user's Pi sessions, the coordinator's among them");
		// Without piSessions (the coordinator), Pi's sessions are not refused: its own session is there.
		expect(othersFiles("coordinator", { env })(join(pi, "s.jsonl"))).toBeUndefined();
		expect(othersFiles("coordinator", { env })(join(agents, "ana", "SOUL.md"))).toContain("is @ana's own");
	});

	it("are the mailboxes of others: an agent reads its own, and the coordinator the user's", () => {
		const { env } = host();
		for (const id of ["ana", "bruno", "coordinator"]) makeHome(id, env);
		const letter = (id: string) => join(mailboxOf(id, env), "new", "1766454600.M1P1Q1R0.host");
		mkdirSync(join(mailboxOf("bruno", env), "new"), { recursive: true });
		writeFileSync(letter("bruno"), "From: user\n\nfor Bruno\n");
		const ana = othersFiles("ana", { env });
		expect(ana(letter("ana"))).toBeUndefined();
		for (const path of [letter("bruno"), mailboxOf("bruno", env), dirname(mailboxOf("bruno", env)), letter("user")])
			expect(ana(path)).toBe(
				`${path} is not your mailbox, which is ${mailboxOf("ana", env)}: only its owner reads it. To write to an agent, post to it on the board of a run.`,
			);
		// A link from elsewhere is no way in.
		const link = join(dirname(env.PI_CODING_AGENT_DIR), "link");
		symlinkSync(mailboxOf("bruno", env), link);
		expect(ana(join(link, "new"))).toContain("is not your mailbox");
		// The coordinator is the user's own session, where what is written to the user is shown.
		const coordinator = othersFiles("coordinator", { env });
		expect(coordinator(letter("user"))).toBeUndefined();
		expect(coordinator(letter("bruno"))).toContain(`is not your mailbox, which is ${mailboxOf("user", env)}`);
	});

	it("are the agent's own key too, and the user's socket for the shell", () => {
		const { root, env, agents } = host();
		makeHome("ana", env);
		const socket = join(root, "swarmfs-1", "user");
		const others = othersFiles("ana", { env, userSocket: socket });
		const key = join(agents, "ana", "key");
		expect(others(key)).toBe(
			`${key} is your secret key: your process signs your posts with it, and no tool reads or changes it.`,
		);
		expect(others(join(agents, "ana", "pubkey"))).toBeUndefined();
		expect(others(join(agents, "user", "key"))).toContain("is @user's own");
		expect(others(socket)).toBe(
			`${socket} is the user's socket for the shell: what comes through it is posted as @user, so only the user uses it.`,
		);
		expect(others(join(root, "swarmfs-1", "swarm"))).toBeUndefined();
	});

	it("are the folder the user mounted the run's files in too, for as long as it is mounted", () => {
		const { root, env } = host();
		makeHome("ana", env);
		const run = join(root, "swarmfs-1");
		const folder = join(root, "my files");
		for (const d of [run, folder]) mkdirSync(d);
		symlinkSync(folder, join(root, "link"));
		const others = othersFiles("ana", { env, userSocket: join(run, "user") });
		expect(others(join(folder, "inbox"))).toBeUndefined();

		// mountRun (src/mount.ts) lists it beside the socket.
		writeFileSync(join(run, "mounts"), `${folder}\n`);
		const why = "is in the folder where the user reads and posts, as @user, to this swarm: only the user uses it.";
		expect(others(join(folder, "inbox"))).toContain(`${join(folder, "inbox")} ${why}`);
		expect(others(folder)).toContain(why);
		expect(others(join(root, "link", "agents", "bruno", "post"))).toContain(why);
		expect(others(join(root, "my files 2"))).toBeUndefined();
		rmSync(join(run, "mounts"));
		expect(others(join(folder, "inbox"))).toBeUndefined();
	});

	it("are, whoever asks, the files that say which other computers the user accepts, and the user's sockets", () => {
		const { root, env } = host();
		makeHome("ana", env);
		const ndb = join(env.PI_CODING_AGENT_DIR, "ndb");
		for (const others of [othersFiles("ana", { env }), othersFiles("coordinator", { env }), usersFiles(env)]) {
			// Before the file is there too: making it is what an agent must not do.
			for (const f of ["hosts", "names"])
				expect(others(join(ndb, f))).toBe(
					`${join(ndb, f)} says which other computers the user accepts, and their agents' names here: only the user reads or changes it. To them, /swarm hosts explains it.`,
				);
			expect(others(ndb)).toContain("no agent uses the folder itself");
			for (const f of ["agents", "presence", "local"]) expect(others(join(ndb, f))).toBeUndefined();
			expect(others(join(root, "ndb", "hosts"))).toBeUndefined();
			expect(others(join(root, "swarmfs-x1", "user"))).toContain("is a socket of the user's for the shell");
			expect(others(join(root, "swarmfs-x1", "swarm"))).toBeUndefined();
		}
		mkdirSync(ndb);
		symlinkSync(ndb, join(root, "elsewhere"));
		expect(usersFiles(env)(join(root, "elsewhere", "hosts"))).toContain("which other computers the user accepts");
	});

	it("are, whoever asks, the files that say which keys the user revoked and which are new", () => {
		const { root, env } = host();
		makeHome("ana", env);
		const dir = env.PI_CODING_AGENT_DIR;
		for (const others of [othersFiles("ana", { env }), othersFiles("coordinator", { env }), usersFiles(env)])
			for (const f of ["revoked", "keys"]) {
				expect(others(join(dir, "ndb", f))).toBe(
					`${join(dir, "ndb", f)} says which keys the user does not believe any more, and which are new: only the user reads or changes it, with /swarm revoke and /swarm new-key.`,
				);
				expect(others(join(root, "ndb", f))).toBeUndefined();
			}
		// A new key is written beside the old one, before it takes its place: it is as secret.
		const key = join(dir, "agents", "ana", "key.new");
		expect(othersFiles("ana", { env })(key)).toContain("is your secret key");
		expect(othersFiles("bob", { env })(key)).toContain("is @ana's own");
	});

	it("are found through a symbolic link too", () => {
		const { root, env, agents } = host();
		makeHome("ana", env);
		makeHome("bruno", env);
		symlinkSync(join(agents, "bruno"), join(root, "b"));
		const others = othersFiles("ana", { env });
		expect(others(join(root, "b", "memory.md"))).toContain("is @bruno's own");
		expect(others(join(root, "b", "SOUL.md"))).toContain("is @bruno's own");
	});
});
