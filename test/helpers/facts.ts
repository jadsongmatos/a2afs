// What a run tells its agents about itself, for tests that have no run going (types.ts RunFacts).
import { leadOf } from "../../src/plan.ts";
import type { RunFacts, SwarmPlan } from "../../src/types.ts";

export const factsOf = (plan: SwarmPlan, more: Partial<RunFacts> = {}): RunFacts => ({
	...plan,
	runId: "run",
	root: "/proj",
	branch: "swarm/run/main",
	checker: plan.members.find((m) => m.role === "verifier")?.id ?? leadOf(plan),
	specWriters: ["coordinator"],
	...more,
});
