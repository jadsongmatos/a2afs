// A new agent for a run that is going: what an agent suggests, or the user asks for, and what the user
// answers. Shared by the tool that suggests (member.ts, index.ts), the run, which keeps it until the
// user has decided (controller/suggestions.ts), and the question the user sees (ui/suggest.ts).
//
// As text, it is what is written to the run's file `suggest`, headers first, like a post (message.ts):
//
//	Id: docs
//	Role: worker
//	Why: the goal asks for a README, and nobody owns one
//
//	Write README.md: what the program does and how to run it. Done when its commands work as written.
//
// Reading that file then waits for the user, and gives their answer:
//
//	Answer: no
//
//	The user said no to a new agent, docs (#12): the README can wait.
import { Type } from "typebox";
import { cleanText } from "./identity.ts";
import { splitMessage } from "./message.ts";
import type { MemberInput } from "./plan.ts";
import type { MemberId, PlanMember } from "./types.ts";

/** What is asked for: a member for the run (its id, role and brief), and why the team needs it. */
export interface Suggestion extends Omit<MemberInput, "workspace"> {
	why: string;
}

/** The longest reason and brief an agent may give: the user reads them before they say yes. */
export const WHY_MAX = 300;
export const BRIEF_MAX = 4000;

/** What the user is asked. */
export interface AgentAsk {
	/** The agent that suggests it, or "user" for one written to the file by the user; undefined when it is the user's own /swarm add-agent. */
	by?: MemberId | "user";
	/** The member it would be: its id, its role, where it would work and its brief. */
	member: PlanMember;
	why: string;
	/** Whether this host knows the agent: it has a folder of its own, from an earlier run. */
	known: boolean;
	/** The post that says it was suggested. */
	seq?: number;
	/** Minutes left, in a timed run. */
	minutesLeft?: number;
}

/** What the user says: yes, with the brief as they left it, or no, perhaps with why, or with no more of these. */
export type Decision = { add: true; brief?: string } | { add: false; reason?: string; noMore?: boolean };

/**
 * Text an agent wrote, for the user's screen: without the characters that move a terminal's cursor or
 * reorder what is on the line, so what the user reads is what the new agent will read.
 */
export const plainText = (text: string): string =>
	cleanText(text)
		.replace(/\r\n?/g, "\n")
		.replace(/[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");

/** A suggestion as it is kept: its texts plain, and its reason on one line. Throws what an agent must fix. */
export function checkSuggestion(s: Suggestion): Suggestion {
	const why = plainText(s.why).replace(/\s+/g, " ").trim();
	const brief = plainText(s.brief).trim();
	if (s.role !== "worker" && s.role !== "verifier")
		throw new Error(`the role is worker or verifier, not ${JSON.stringify(s.role)}`);
	if (!why) throw new Error("say why the team needs it: the user decides by that");
	if (why.length > WHY_MAX)
		throw new Error(`the reason has ${why.length} characters; keep it to a sentence, ${WHY_MAX} at most`);
	if (!brief) throw new Error("it needs a brief: what the new agent is to do, and what done looks like");
	if (brief.length > BRIEF_MAX)
		throw new Error(`the brief has ${brief.length} characters; keep it to ${BRIEF_MAX}, which the user can read`);
	return { id: plainText(s.id).trim(), role: s.role, why, brief };
}

/** A suggestion from what was written to `suggest`. Errors say what to fix. */
export function parseSuggestion(text: string): Suggestion {
	const { headers: h, body } = splitMessage(text, ["id", "role", "why"]);
	const missing = ["Id", "Role", "Why"].filter((n) => !h.get(n.toLowerCase())?.trim());
	if (missing.length)
		throw new Error(
			`it needs ${missing.join(", ")}: write the headers Id, Role (worker or verifier) and Why, a blank line, then its brief`,
		);
	const role = h.get("role")!.trim().toLowerCase() as Suggestion["role"];
	return checkSuggestion({ id: h.get("id")!, role, why: h.get("why")!, brief: body });
}

/** A suggestion as text for `suggest`. */
export const suggestionText = (s: Suggestion): string =>
	`Id: ${s.id}\nRole: ${s.role}\nWhy: ${s.why.replace(/\s+/g, " ").trim()}\n\n${s.brief}`;

/** The suggest_agent tool's texts, for members and the coordinator. */
export const SUGGEST = {
	description:
		"Suggest a new agent for this run to the user. Only the user can add one: nothing is made unless they say yes, and their answer reaches you as a board post.",
	snippet: "Suggest a new agent for this run to the user",
	guidelines: [
		"Use suggest_agent only when the goal needs work that no one on the team can take, and carry on without waiting for the answer. Never suggest again what the user refused.",
	],
} as const;

export const SUGGEST_PARAMETERS = Type.Object({
	id: Type.String({
		description:
			"A short name, such as docs. An id is an agent: one this host knows keeps its SOUL.md and memory.md, and a new id makes a new agent",
	}),
	role: Type.Union([Type.Literal("worker"), Type.Literal("verifier")]),
	why: Type.String({
		description: `Why the team needs it, in one sentence, for the user (at most ${WHY_MAX} characters)`,
	}),
	brief: Type.String({
		description: "What it would do: the files it owns, what done looks like, who to @mention when done",
	}),
});

/** What the tool returns once the user has the suggestion. */
export const suggestedText = (id: string): string =>
	`The user has your suggestion of ${id}, and decides. Nothing is made unless they say yes; their answer reaches you as a board post. Carry on without waiting for it.`;
