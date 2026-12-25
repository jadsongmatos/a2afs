// What an agent's tools have for work that agents ask of each other (board/work.ts), the same in a
// member (member.ts) and in the coordinator's session (index.ts): the fields of post_message, how a
// brief reads to those who get it and to its author, and who has a skill. A post may also offer a space
// to share work in (ns.ts).
import { Type } from "typebox";
import type { AgentCard } from "./a2a.ts";
import { parseReview, reviewWords } from "./board/review.ts";
import { DUE_MAX, parseShare } from "./board/work.ts";
import { waitText } from "./controller/resume.ts";
import type { Draft } from "./message.ts";
import { type BoardEntry, USER } from "./types.ts";

/** Words for nothing, alone in a field. */
const NOTHING =
	/^[^\p{L}\p{N}]*(?:none|null|nil|undefined|nothing|empty|no|false|n\/?a|not applicable|no blockers?|nenhum|nada)?[^\p{L}\p{N}]*$/iu;

/**
 * What a model gave in an optional field; undefined when it left the field out or, as models do, filled
 * it with a word that says there is nothing, such as "None".
 */
export function given(text: string | undefined): string | undefined {
	const v = text?.trim();
	return v && !NOTHING.test(v) ? v : undefined;
}

/** The fields of post_message that only a post about work has, and the one that shares a space. */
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
	review: Type.Optional(
		Type.String({
			description:
				"With a brief: ask for a review, a check of work. Say of which: the number of a task, a commit, or all for the team's work as it stands. With a result: what you found when you checked others' work, good or fault, with the number of its task in `ref`. Left out in any other post",
		}),
	),
	share: Type.Optional(
		Type.String({
			description:
				"A name, such as parser, for a space that you offer to the agents in `to`: a folder that you all read and write once they agree. To agree to a space that you were offered, post with its name here",
		}),
	),
};

/**
 * What they say in a draft. Handing a task on is asking for work, whether its kind says so or not, and
 * so is asking for a review. One that says what was found answers it, and the rest of that field, if
 * any, is no more than words: the text of the post is for those.
 */
export function asked(
	p: { kind?: Draft["kind"]; whole?: boolean; due?: number; review?: string; share?: string },
	now = Date.now(),
): Pick<Draft, "kind" | "whole" | "due" | "review" | "share"> {
	const of = given(p.review);
	const found = /^(good|fault)\b/i.exec(of ?? "")?.[1]?.toLowerCase();
	const review = found ?? (of ? parseReview(of) : undefined);
	const share = given(p.share);
	const kind = p.kind ?? (found ? "result" : p.whole || review ? "brief" : undefined);
	const due = p.due ? now + p.due * 60_000 : undefined;
	// A model may give a time where the field asks for minutes.
	if (due !== undefined && !(due <= DUE_MAX))
		throw new Error(`Post not sent: due is in how many minutes you need the result, such as 30, not ${p.due}.`);
	return {
		...(kind ? { kind } : {}),
		...(p.whole ? { whole: true } : {}),
		...(due === undefined ? {} : { due }),
		...(review ? { review } : {}),
		...(share ? { share: parseShare(share) } : {}),
	};
}

/** What a post about work says beside its text, for whoever reads the post. */
export const askedWords = (e: Pick<BoardEntry, "whole" | "due" | "review">, now = Date.now()): string[] => [
	...(e.whole ? ["all of that task"] : []),
	...(e.review ? [reviewWords(e.review)] : []),
	...(e.due === undefined ? [] : [e.due > now ? `needed in ${waitText(e.due - now)}` : "its time is over"]),
];

/** What a brief's author can expect next, once it is posted; "" for any other post. */
export function nextText(e: BoardEntry): string {
	if (e.kind !== "brief") return "";
	const who = `@${e.to.find((id) => id !== USER)}`;
	if (e.whole)
		return ` That task is ${who}'s now: the result goes to whoever asked you for it. If ${who} refuses it, it is yours again, and you are woken.`;
	// The answers to the coordinator's briefs reach it when they name it, but for reviews (concerns, board/tasks.ts).
	return e.from === "coordinator" && !e.review ? "" : " The answer wakes you.";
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
