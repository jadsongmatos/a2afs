// Adding an agent to a run without Pi: the checks a plan's member passes, whether it starts the run or
// joins it later. test/joining.test.ts has the runs, with real Pi processes.
import { describe, expect, it } from "vitest";
import { parseMentions } from "../src/board/mentions.ts";
import { buildPlan, type MemberInput, planMember, slug } from "../src/plan.ts";
import type { HostedModel, PlanMember } from "../src/types.ts";

const MODEL: HostedModel = {
	provider: "stub",
	model: "fake",
	route: "stub",
	contextWindow: 32_768,
	maxOutputTokens: 4096,
	price: { input: 1, output: 1 },
};

describe("a member of a plan", () => {
	const docs: MemberInput = { id: "docs", role: "worker", brief: "Write the README" };
	const team: PlanMember[] = [
		{ id: "coordinator", role: "coordinator", workspace: { kind: "session" }, brief: "" },
		{ id: "worker-1", role: "worker", workspace: { kind: "worktree", branch: "swarm/worker-1" }, brief: "Own wc" },
	];

	it("gets the same entry whether it starts the run or joins it later", () => {
		const plan = buildPlan({ id: "x", goal: "g", members: [docs] }, MODEL);
		expect(planMember(docs, team)).toEqual(plan.members.find((m) => m.id === "docs"));
		expect(planMember({ ...docs, role: "verifier" }, team).workspace).toEqual({ kind: "readonly" });
		expect(planMember(docs, team, { git: false }).workspace).toEqual({ kind: "folder" });
		expect(planMember({ ...docs, workspace: "shared" }, team, { snapshot: true }).workspace.kind).toBe("worktree");
		expect(planMember({ ...docs, id: " Docs Writer! " }, team).id).toBe("docs-writer");
	});

	it("is refused a taken or reserved id, one with nothing to call it by, and an empty brief", () => {
		expect(() => planMember({ ...docs, id: "Worker 1" }, team)).toThrow("@worker-1 is taken");
		// Each of these is an author of the board, the reader with no key, or the team branch's name.
		for (const id of ["coordinator", "monitor", "user", "system", "none", "main"]) {
			expect(() => planMember({ ...docs, id }, team)).toThrow(`@${id} is a name swarmfs uses itself`);
			expect(() => buildPlan({ id: "x", goal: "g", members: [{ ...docs, id }] }, MODEL)).toThrow("uses itself");
		}
		for (const id of ["", "!!", "—"]) expect(() => planMember({ ...docs, id }, team)).toThrow("letters or digits");
		expect(() => planMember({ ...docs, brief: " \n" }, team)).toThrow("@docs needs a brief");
	});

	it("has an id a post can mention, whatever its first character and however long its name", () => {
		const id = planMember({ ...docs, id: "3D artist" }, team).id;
		expect(parseMentions(`please check it, @${id}.`, [id])).toEqual([id]);
		// The cut at 32 characters may fall on a dash.
		expect(slug("a-very-long-name-for-one-agent-x-y")).toBe("a-very-long-name-for-one-agent-x");
		expect(slug("a-very-long-name-for-an-agent-12-3")).toBe("a-very-long-name-for-an-agent-12");
		expect(slug("a-very-long-name-for-the-agent1-23")).toBe("a-very-long-name-for-the-agent1");
	});
});
