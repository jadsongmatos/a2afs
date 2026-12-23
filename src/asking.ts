// What an agent's tools have for work that agents ask of each other (board/work.ts), the same in a
// member (member.ts) and in the coordinator's session (index.ts): the fields of post_message, how a
// brief reads to those who get it and to its author, and who has a skill.
import { Type } from "typebox";
import type { AgentCard } from "./a2a.ts";
import { DUE_MAX } from "./board/work.ts";
import { waitText } from "./controller/resume.ts";
import type { Draft } from "./message.ts";
import { type BoardEntry, USER } from "./types.ts";

/** The fields of post_message that only a brief has. */
export const ASK_FIELDS = {
	whole: Type.Optional(
		Type.Boolean({
			description:
				"With a brief, true hands on all of your task in `ref`, not a part of it: its result goes to whoever asked you for the task, and you are done with it",
		}),
	),
	due: Type.Optional(
		Type.Number({
			description:
				"With a brief: in how many minutes you need the result. After that it is canceled. Left out: no limit",
		}),
	),
};

/** What they say in a draft. Handing a task on is asking for work, whether its kind says so or not. */
export function asked(
	p: { kind?: Draft["kind"]; whole?: boolean; due?: number },
	now = Date.now(),
): Pick<Draft, "kind" | "whole" | "due"> {
	const kind = p.kind ?? (p.whole ? "brief" : undefined);
	const due = p.due ? now + p.due * 60_000 : undefined;
	// A model may give a time where the field asks for minutes.
	if (due !== undefined && !(due <= DUE_MAX))
		throw new Error(`Post not sent: due is in how many minutes you need the result, such as 30, not ${p.due}.`);
	return {
		...(kind ? { kind } : {}),
		...(p.whole ? { whole: true } : {}),
		...(due === undefined ? {} : { due }),
	};
}

/** What a brief says beside its text, for whoever reads the post. */
export const askedWords = (e: Pick<BoardEntry, "whole" | "due">, now = Date.now()): string[] => [
	...(e.whole ? ["all of that task"] : []),
	...(e.due === undefined ? [] : [e.due > now ? `needed in ${waitText(e.due - now)}` : "its time is over"]),
];

/** What a brief's author can expect next, once it is posted; "" for any other post. */
export function nextText(e: BoardEntry): string {
	if (e.kind !== "brief") return "";
	const who = `@${e.to.find((id) => id !== USER)}`;
	if (e.whole)
		return ` That task is ${who}'s now: the result goes to whoever asked you for it. If ${who} refuses it, it is yours again, and you are woken.`;
	// The answers to the coordinator's briefs reach it when they name it (concerns, board/tasks.ts).
	return e.from === "coordinator" ? "" : " The answer wakes you.";
}

/** What the user types to post on the board: a message, or, after "brief:", work for the agents that it names first. */
export function userDraft(typed: string): Pick<Draft, "text" | "kind" | "to"> {
	const [, names = "", work = ""] = /^\s*brief:\s*((?:@[\w.-]+[\s,:]+)*)([\s\S]*)$/i.exec(typed) ?? [];
	if (!work) return { text: typed };
	const to = [...names.matchAll(/@([\w.-]+)/g)].map((m) => m[1]!);
	return { text: work, kind: "brief", ...(to.length ? { to } : {}) };
}

const short = (s: string) => (s.length > 200 ? `${s.slice(0, 199)}…` : s);

/** The agents that have a skill, in one form wherever they are; when none has it, the skills there are. */
export function skillText(skill: string, agents: readonly { id: string; card: AgentCard }[], self: string): string {
	const want = skill.trim().toLowerCase();
	const others = agents.filter((a) => a.id !== self);
	const found = others.filter((a) => a.card.skills.some((s) => [s.id, s.name].some((x) => x.toLowerCase() === want)));
	if (found.length)
		return [`With the skill ${want}:`, ...found.map((a) => `@${a.id}: ${short(a.card.description)}`)].join("\n");
	const skills = new Map<string, string[]>();
	for (const a of others) for (const s of a.card.skills) skills.set(s.id, [...(skills.get(s.id) ?? []), `@${a.id}`]);
	const all = [...skills].map(([id, who]) => `${id} (${who.join(", ")})`).join("; ");
	return `No other agent has the skill ${want}. ${all ? `These are there: ${all}.` : "There is no other agent now."}`;
}
