import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyPolicy, DEFAULT_POLICY, loadPolicy } from "../src/policy.ts";

describe("policy", () => {
	it("defaults match the decisions for v1", () => {
		expect(DEFAULT_POLICY).toEqual({
			always: true,
			coordinator: true,
			merge: "user",
			userPosts: "direct",
			stallTriage: "shortcut",
			maxActiveTurns: 2,
			board: { wake: ["mention"] },
			warnMinutes: 10,
			finalMinutes: 3,
			keepGoing: false,
			resumeDelaysS: [30, 60, 120, 240],
			modelSilenceS: 240,
			suggestAgents: 3,
		});
	});

	it("takes whether work is a swarm's without being asked for as true or false", () => {
		const warnings: string[] = [];
		const has = (v: unknown) => applyPolicy({ ...DEFAULT_POLICY }, { always: v }, "x", (m) => warnings.push(m)).always;
		expect([has(false), has(true)]).toEqual([false, true]);
		expect(warnings).toEqual([]);
		expect(has("no")).toBe(true);
		expect(warnings).toEqual(["x: always must be true or false"]);
	});

	it("takes whether a run has a coordinator as true or false", () => {
		const warnings: string[] = [];
		const has = (v: unknown) =>
			applyPolicy({ ...DEFAULT_POLICY }, { coordinator: v }, "x", (m) => warnings.push(m)).coordinator;
		expect([has(false), has(true)]).toEqual([false, true]);
		expect(warnings).toEqual([]);
		for (const bad of ["no", 0, null]) expect(has(bad)).toBe(true);
		expect(warnings).toEqual(Array(3).fill("x: coordinator must be true or false"));
	});

	it("takes how many agents may be suggested as an integer ≥ 0, and 0 to turn suggestions off", () => {
		const warnings: string[] = [];
		const most = (v: unknown) =>
			applyPolicy({ ...DEFAULT_POLICY }, { suggestAgents: v }, "x", (m) => warnings.push(m)).suggestAgents;
		expect([most(0), most(5)]).toEqual([0, 5]);
		expect(warnings).toEqual([]);
		for (const bad of [-1, 1.5, "2", true]) expect(most(bad)).toBe(3);
		expect(warnings).toEqual(Array(4).fill("x: suggestAgents must be an integer ≥ 0 (0 turns suggestions off)"));
	});

	it("takes resume waits as seconds ≥ 0, and an empty list to turn resuming off", () => {
		const warnings: string[] = [];
		const warn = (m: string) => warnings.push(m);
		expect(applyPolicy({ ...DEFAULT_POLICY }, { resumeDelaysS: [5, 0.5, 0] }, "x", warn).resumeDelaysS).toEqual([
			5, 0.5, 0,
		]);
		expect(applyPolicy({ ...DEFAULT_POLICY }, { resumeDelaysS: [] }, "x", warn).resumeDelaysS).toEqual([]);
		for (const bad of [30, [10, -1], ["30"], [Number.NaN]])
			expect(applyPolicy({ ...DEFAULT_POLICY }, { resumeDelaysS: bad }, "x", warn).resumeDelaysS).toEqual([
				30, 60, 120, 240,
			]);
		expect(warnings).toEqual(Array(4).fill("x: resumeDelaysS must be a list of numbers ≥ 0 (seconds)"));
	});

	it("takes the model's longest silence as seconds ≥ 0, and 0 to turn the watch off", () => {
		const warnings: string[] = [];
		const warn = (m: string) => warnings.push(m);
		const limit = (v: unknown) => applyPolicy({ ...DEFAULT_POLICY }, { modelSilenceS: v }, "x", warn).modelSilenceS;
		expect([limit(90), limit(0.5), limit(0)]).toEqual([90, 0.5, 0]);
		expect(warnings).toEqual([]);
		for (const bad of [-1, "90", null, Number.POSITIVE_INFINITY]) expect(limit(bad)).toBe(240);
		expect(warnings).toEqual(Array(4).fill("x: modelSilenceS must be a number ≥ 0 (seconds; 0 turns it off)"));
	});

	it("validates board rules and run timing", () => {
		const warnings: string[] = [];
		const p = applyPolicy(
			{ ...DEFAULT_POLICY },
			{
				board: { maxLen: 4000, minPostGapS: 5, maxPosts: 40, wake: ["mention", "thread", "channel"], bogus: 1 },
				timeLimitMinutes: 60,
				keepGoing: true,
				warnMinutes: -1,
			},
			"swarm.json",
			(m) => warnings.push(m),
		);
		expect(p.board).toEqual({ maxLen: 4000, minPostGapS: 5, maxPosts: 40, wake: ["mention", "thread", "channel"] });
		expect(p.timeLimitMinutes).toBe(60);
		expect(p.keepGoing).toBe(true);
		expect(p.warnMinutes).toBe(10);
		expect(warnings).toEqual([
			"swarm.json: unknown key board.bogus",
			"swarm.json: warnMinutes must be a positive number",
		]);
		const bad: string[] = [];
		expect(applyPolicy({ ...DEFAULT_POLICY }, { board: { wake: ["shout"] } }, "x", (m) => bad.push(m)).board).toEqual({
			wake: ["mention"],
		});
		expect(bad).toEqual(["x: board.wake must list some of mention, thread, channel"]);
	});

	it("applies valid overrides and reports bad ones", () => {
		const warnings: string[] = [];
		const p = applyPolicy(
			{ ...DEFAULT_POLICY },
			{ merge: "coordinator", stallTriage: "sometimes", maxActiveTurns: 0, budgetUsd: 2, extra: 1 },
			"test",
			(m) => warnings.push(m),
		);
		expect(p.merge).toBe("coordinator");
		expect(p.stallTriage).toBe("shortcut");
		expect(p.maxActiveTurns).toBe(2);
		expect(p.budgetUsd).toBe(2);
		expect(warnings).toHaveLength(3);
	});

	it("layers the project file over the personal file", () => {
		const home = mkdtempSync(join(tmpdir(), "swarm-home-"));
		const cwd = mkdtempSync(join(tmpdir(), "swarm-cwd-"));
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(home, ".pi", "agent", "swarm.json"),
			JSON.stringify({ merge: "coordinator", maxActiveTurns: 3 }),
		);
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ userPosts: "via-coordinator", maxActiveTurns: 4 }));
		const p = loadPolicy(cwd, () => {}, home);
		expect(p).toMatchObject({ merge: "coordinator", userPosts: "via-coordinator", maxActiveTurns: 4 });
	});

	it("survives malformed JSON", () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-cwd-"));
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "swarm.json"), "{nope");
		const warnings: string[] = [];
		expect(loadPolicy(cwd, (m) => warnings.push(m), cwd)).toEqual(DEFAULT_POLICY);
		expect(warnings).toHaveLength(1);
	});
});
