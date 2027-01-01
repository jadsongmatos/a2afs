// What an agent knows of the other projects that it works in at the same time (src/projects.ts). The real
// members' side of it is in controller.test.ts, and the user's session in extension.test.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memberCard } from "../src/card.ts";
import { makeKey } from "../src/identity.ts";
import { OtherProjects } from "../src/projects.ts";
import type { MemberState } from "../src/types.ts";
import { type Host, newHost, type Run, startRun } from "./helpers/run.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

const host = (): Host => {
	const h = newHost();
	cleanups.push(() => h.remove());
	return h;
};
const run = async (h: Host, ids: string[], project: string, goal: string, more: object = {}): Promise<Run> => {
	const r = await startRun(h, ids, { project, goal, ...more });
	cleanups.push(() => r.end());
	return r;
};
/** The run's id, as its members' processes have it: the name of its folder (helpers/run.ts). */
const idOf = (r: Run): string => r.addr.split("/").at(-2)!;

const SITE = "/home/ana/site";
const DOCS = "/home/ana/docs";

describe("the other projects that an agent is told of", () => {
	it("are those that it works in at the same time, each with its goal", async () => {
		const h = host();
		const site = await run(h, ["worker-1", "helper"], SITE, "Put up the page");
		const mine = new OtherProjects(h.env);
		const here = { run: idOf(site) };
		expect(here.run).toMatch(/^swarmfs-/);
		// It is in one alone.
		expect(await mine.section(["worker-1"], here)).toBeUndefined();

		const docs = await run(h, ["worker-1"], DOCS, "Document the registry,\nwith examples.");
		expect(await mine.section(["worker-1"], here)).toBe(
			`You are at work in another project at the same time as here:

- ${DOCS}: Document the registry, with examples.

Another process of yours does that work, in a conversation of its own: you do not see here what it does, nor does it see what is said here. Do only the work here that is asked for here. Before you say how you get on there, look: whois with your own name says how you stand there now.`,
		);
		// So is its process there of this one, and the others of this run work nowhere else.
		expect(await new OtherProjects(h.env).section(["worker-1"], { run: idOf(docs) })).toContain(
			`- ${SITE}: Put up the page\n`,
		);
		expect(await mine.section(["helper"], here)).toBeUndefined();

		const notes = await run(h, ["worker-1"], "/home/ana/notes", "Sort them");
		expect(await mine.section(["worker-1"], here)).toContain(
			`You are at work in other projects at the same time as here:

- ${DOCS}: Document the registry, with examples.
- /home/ana/notes: Sort them

Other processes of yours do that work, each in a conversation of its own: you do not see here what they do, nor do they see`,
		);
		await docs.end();
		expect(await mine.section(["worker-1"], here)).toContain(
			"another project at the same time as here:\n\n- /home/ana/notes",
		);
		await notes.end();
		expect(await mine.section(["worker-1"], here)).toBeUndefined();
	});

	it("are told in the middle of a turn too, once, when they have changed since it began", async () => {
		const h = host();
		const site = await run(h, ["worker-1", "helper"], SITE, "Put up the page");
		const mine = new OtherProjects(h.env);
		const here = { run: idOf(site) };
		const news = () => mine.news(["worker-1"], here);
		expect(await news()).toBeUndefined();
		// Its turn begins while it is nowhere else. Then a run with it starts, and after that ends.
		expect(await mine.section(["worker-1"], here)).toBeUndefined();
		const docs = await run(h, ["worker-1"], DOCS, "Document the registry");
		expect(await news()).toMatch(
			new RegExp(
				`^Your other projects have changed since this turn began\\. You are at work in another project at the same time as here:\n\n- ${DOCS}: Document the registry\n\nAnother process`,
			),
		);
		expect(await news()).toBeUndefined();
		await docs.end();
		expect(await news()).toBe(
			"Your other projects have changed since this turn began. You are at work in no other project now.",
		);
		expect(await news()).toBeUndefined();
		// What it has in its prompt is no news, nor is another order of the same runs.
		const notes = await run(h, ["worker-1"], "/home/ana/notes", "Sort them");
		const talk = await run(h, ["worker-1"], "/home/ana/talk", "Write it");
		expect(await mine.section(["worker-1"], here)).toContain(
			"- /home/ana/notes: Sort them\n- /home/ana/talk: Write it\n",
		);
		const card = memberCard({ id: "worker-1", role: "worker", brief: "" }, { version: "0.1.0", addr: notes.addr });
		const pubkey = makeKey("worker-1", h.env);
		await h.registry.register(idOf(notes), [{ id: "worker-1", card: { ...card, pubkey } }], "/home/ana/notes");
		expect(await news()).toBeUndefined();
		await talk.end();
		expect(await news()).toContain(
			"You are at work in another project at the same time as here:\n\n- /home/ana/notes: ",
		);
	});

	it("are told by both names to who coordinates and is a member elsewhere too", async () => {
		const h = host();
		const site = await run(h, ["coordinator", "helper"], SITE, "Put up the page");
		await run(h, ["ana", "coordinator"], DOCS, "Document the registry");
		const said = await new OtherProjects(h.env).section(["ana", "coordinator"], { run: idOf(site), folder: SITE });
		expect(said).toContain(
			`- ${DOCS}, as @ana: Document the registry\n- ${DOCS}, as @coordinator: Document the registry\n`,
		);
	});

	it("are told in a session that is in no run, which has no whois to look with", async () => {
		const h = host();
		await run(h, ["ana"], DOCS, "Document the registry");
		const session = new OtherProjects(h.env);
		const said = await session.section(["ana"], { folder: SITE });
		expect(said).toMatch(
			new RegExp(`^You are at work in another project at the same time as here:\n\n- ${DOCS}: Document`),
		);
		expect(said).toMatch(/You cannot see from here how you get on there\. The user can, with \/swarm runs\.$/);
		// In the very folder of that run, it is the run that is another.
		expect(await session.section(["ana"], { folder: DOCS })).toMatch(
			/^You are at work in another run at the same time as here:/,
		);
	});

	it("are named by their runs when two are in one folder", async () => {
		const h = host();
		const one = await run(h, ["worker-1"], SITE, "Put up the page");
		const two = await run(h, ["worker-1"], SITE, "Mend the links");
		const said = await new OtherProjects(h.env).section(["worker-1"], { run: idOf(one) });
		expect(said).toContain(
			`in another run at the same time as here:\n\n- ${SITE}, in the run ${idOf(two)}: Mend the links\n`,
		);
	});

	it("are none for a folder's default agent, nor those of another computer's agent with its name", async () => {
		const h = host();
		await run(h, ["default"], DOCS, "Document the registry");
		const mine = new OtherProjects(h.env);
		expect(await mine.section(["default"], { folder: SITE })).toBeUndefined();
		expect(await mine.standing("default", { folder: SITE })).toBe("You are at work in no other project now.");

		const pubkey = makeKey("far-1", h.env);
		const card = memberCard({ id: "far-1", role: "worker", brief: "" }, { version: "0.1.0", addr: "unix!/tmp/none" });
		await h.registry.publish("lab", [{ id: "far-1", card: { ...card, pubkey } }]);
		cleanups.push(() => h.registry.publish("lab", []));
		expect(
			h.registry
				.entries()
				.flat(2)
				.some((p) => p.val === "far-1"),
		).toBe(true);
		for (const here of [{ folder: SITE }, { run: "swarmfs-here" }])
			expect(await mine.section(["far-1"], here)).toBeUndefined();
	});

	it("have no goal while their run does not answer, and hold up a turn for a moment at most", async () => {
		const h = host();
		const dir = mkdtempSync(join(tmpdir(), "swarm-dumb-"));
		const path = join(dir, "swarm");
		const held = new Set<Socket>();
		// A Pi that the user has stopped: it takes the connection, and says nothing.
		const dumb = createServer((s) => void held.add(s));
		await new Promise<void>((ok) => dumb.listen(path, ok));
		cleanups.push(async () => {
			for (const s of held) s.destroy();
			await new Promise((ok) => dumb.close(ok));
			rmSync(dir, { recursive: true, force: true });
		});
		const pubkey = makeKey("worker-1", h.env);
		const card = memberCard({ id: "worker-1", role: "worker", brief: "" }, { version: "0.1.0", addr: `unix!${path}` });
		await h.registry.register("swarmfs-dumb", [{ id: "worker-1", card: { ...card, pubkey } }], DOCS);
		const mine = new OtherProjects(h.env);
		const from = Date.now();
		const [said, standing] = await Promise.all([
			mine.section(["worker-1"], { folder: SITE }),
			mine.standing("worker-1", { folder: SITE }),
		]);
		expect(Date.now() - from).toBeLessThan(6_000);
		expect(said).toContain(`at the same time as here:\n\n- ${DOCS}\n\nAnother process`);
		expect(standing).toBe(
			`You are at work in another project too, in another process of yours:\n\n- ${DOCS}: that run does not answer now.`,
		);
		expect(held.size).toBe(2);
		// The goal is asked for again at the next turn.
		await mine.section(["worker-1"], { folder: SITE });
		expect(held.size).toBe(3);
	});
});

describe("whois of one's own name", () => {
	it("says how the agent stands in its other projects now", async () => {
		const h = host();
		const site = await run(h, ["worker-1", "helper"], SITE, "Put up the page");
		const mine = new OtherProjects(h.env);
		const here = { run: idOf(site) };
		expect(await mine.standing("worker-1", here)).toBe("You are at work in no other project now.");

		let state: MemberState = "waiting";
		const docs = await run(h, ["coordinator", "worker-1", "friend"], DOCS, "Document the registry.", {
			status: (id: string) => (id === "worker-1" ? { state, activity: "bash: npm test" } : "parked"),
		});
		const standing = () => mine.standing("worker-1", here);
		expect(await standing()).toBe(
			`You are at work in another project too, in another process of yours:\n\n- ${DOCS}: now waiting (bash: npm test), with no task open. The goal there: Document the registry.`,
		);
		const ask = (to: string, text: string) => docs.board.postSync("coordinator", { to: [to], kind: "brief", text });
		ask("worker-1", "Write the intro\n\nTwo paragraphs.");
		ask("friend", "Check the links");
		const done = ask("worker-1", "Fix the typo");
		await docs.member("worker-1").post({ kind: "result", ref: done.seq, text: "Fixed" });
		// Its own open tasks, and no one else's.
		expect(await standing()).toContain("with these tasks open: #1 Write the intro. The goal there:");
		// While a tool of its runs there, it is at work.
		state = "tool";
		expect(await standing()).toContain(`- ${DOCS}: now working (bash: npm test), with`);
	});
});
