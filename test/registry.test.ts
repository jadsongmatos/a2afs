import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cardText, memberCard } from "../src/card.ts";
import { attrValue } from "../src/ndb.ts";
import { agentDir, Registry } from "../src/registry.ts";

const dirs: string[] = [];
const registry = () => {
	const d = mkdtempSync(join(tmpdir(), "registry-"));
	dirs.push(d);
	return Registry.forAgentDir(d);
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const card = (id: string, run: string, inputModes = ["text/plain"]) => {
	const c = memberCard(
		{ id, role: "worker", brief: `brief of ${id}` },
		{ version: "0.1.0", addr: `unix!/tmp/${run}/swarm` },
	);
	c.skills[0]!.inputModes = inputModes;
	return { id, card: c };
};

/** The pid of a process that has exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

describe("Registry", () => {
	it("lives in Pi's agent folder", () => {
		expect(agentDir({ PI_CODING_AGENT_DIR: "/x/agent" })).toBe("/x/agent");
		expect(agentDir({ HOME: "/home/u" })).toBe("/home/u/.pi/agent");
		expect(Registry.forAgentDir("/x/agent").root).toBe("/x/agent/ndb/agents");
	});

	it("creates its files first, presence before local", () => {
		const a = registry();
		a.ensure();
		expect(readFileSync(a.root, "utf8")).toBe("database=\n\tfile=presence\n\tfile=local\n");
		expect(readFileSync(a.presence, "utf8")).toBe("");
		expect(existsSync(a.local)).toBe(true);
	});

	it("registers a run's agents, finds them by name and by what they take, and takes them out", async () => {
		const a = registry();
		await a.register("run-a", [card("graficos", "run-a", ["text/csv"]), card("pesquisador", "run-a")]);
		await a.register("run-b", [card("worker-1", "run-b")]);
		expect(a.search("inputmode", "text/csv").map((m) => attrValue(m.entry, "agent"))).toEqual(["graficos"]);
		expect(a.resolve("a2a!graficos")).toEqual(["unix!/tmp/run-a/swarm graficos"]);
		expect(a.resolve("!inputmode=text/csv")).toEqual(["agent=graficos addr=unix!/tmp/run-a/swarm tenant=graficos"]);
		expect(a.search("run", "run-a")[0]?.entry[0]).toContainEqual({ attr: "pid", val: String(process.pid) });
		// The agent of the user's own session is marked, whatever its name is.
		await a.register("run-c", [{ ...card("ana", "run-c"), session: true }, card("bruno", "run-c")]);
		expect(a.search("session", "yes").map((m) => attrValue(m.entry, "agent"))).toEqual(["ana"]);
		await a.unregister("run-c");
		// So is the project, by its folder, unless ndb has no way to write that.
		const folderOf = async (folder: string) => {
			await a.register("run-c", [card("ana", "run-c")], folder);
			return attrValue(a.search("run", "run-c")[0]!.entry, "folder");
		};
		expect(await folderOf("/home/ana/my site")).toBe("/home/ana/my site");
		expect(await folderOf('/home/ana/"site"')).toBeUndefined();
		await a.unregister("run-c");
		await a.unregister("run-a");
		expect(() => a.resolve("a2a!graficos")).toThrow(/no such agent is up/);
		expect(a.resolve("a2a!worker-1")).toEqual(["unix!/tmp/run-b/swarm worker-1"]);
		await a.register("run-b", [card("worker-2", "run-b")]);
		expect(a.entries().map((e) => attrValue(e, "agent"))).toEqual(["worker-2"]);
	});

	it("has an agent once for each run that it is in", async () => {
		const a = registry();
		for (const run of ["site", "docs"]) await a.register(run, [card("worker-1", run)], `/home/ana/${run}`);
		const at = () =>
			a.search("agent", "worker-1").map(({ entry }) => [attrValue(entry, "run"), attrValue(entry, "folder")]);
		expect(at()).toEqual([
			["site", "/home/ana/site"],
			["docs", "/home/ana/docs"],
		]);
		await a.unregister("site");
		expect(at()).toEqual([["docs", "/home/ana/docs"]]);
	});

	it("skips the agents of a process that is gone, and prunes them at the next change", async () => {
		const a = registry();
		a.ensure();
		writeFileSync(
			a.presence,
			`${cardText("ghost", card("ghost", "old").card).replace("\n", ` run=old pid=${deadPid()}\n`)}`,
		);
		expect(a.search("agent", "ghost")).toEqual([]);
		await a.register("run-c", [card("worker-1", "run-c")]);
		expect(readFileSync(a.presence, "utf8")).not.toContain("ghost");
	});

	it("keeps every run's entries when runs register at once", async () => {
		const a = registry();
		await Promise.all(Array.from({ length: 8 }, (_, i) => a.register(`run-${i}`, [card(`w${i}`, `run-${i}`)])));
		expect(
			a
				.entries()
				.map((e) => attrValue(e, "agent"))
				.sort(),
		).toEqual(Array.from({ length: 8 }, (_, i) => `w${i}`).sort());
		expect(existsSync(`${a.presence}.lock`)).toBe(false);
	});

	it("gives a member the persistent card that local keeps for its id", () => {
		const a = registry();
		a.ensure();
		const kept = { ...card("pesquisador", "x").card, description: "Reads C code", supportedInterfaces: [] };
		writeFileSync(a.local, cardText("pesquisador", kept));
		expect(a.identity("pesquisador")?.description).toBe("Reads C code");
		expect(a.identity("other")).toBeUndefined();
		expect(() => a.resolve("a2a!pesquisador")).toThrow(/no such agent is up/);
		expect(() => a.resolve("pesquisador")).toThrow(/a2a!<agent>/);
	});

	it("is read the same by plan9port's ndbquery", async () => {
		const ndbquery = join(process.env.PLAN9 ?? "/usr/local/plan9", "bin", "ndbquery");
		if (!existsSync(ndbquery)) return;
		const a = registry();
		await a.register("run-a", [card("graficos", "run-a", ["text/csv"])]);
		const q = (...args: string[]) => execFileSync(ndbquery, ["-f", a.root, ...args], { encoding: "utf8" }).trim();
		expect(q("agent", "graficos", "addr")).toBe("unix!/tmp/run-a/swarm");
		expect(q("inputmode", "text/csv", "agent")).toBe("graficos");
	});
});
