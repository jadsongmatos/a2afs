// What the user asks for, in their own words. A plan's goal and briefs are what this session's agent made of it, and
// a model leaves out what counts: the format of a line, a command that has to work. So each member also gets what the
// user typed for the plan ({{request}} in SWARM.md), and does its part of the work, or checks it, by that.
import type { MemberRole } from "./types.ts";

/** The most of it that a member gets, in characters: room for a specification that the user pasted. */
export const REQUEST_MAX = 12_000;
/** The most of a question that this session's agent asked back. */
const QUESTION_MAX = 1_000;

/** A text of at most `max` characters: of a longer one the beginning and the end, which say the most, and what is missing. */
export function shorten(text: string, max = REQUEST_MAX): string {
	if (text.length <= max) return text;
	const half = Math.floor(max / 2);
	const left = text.length - 2 * half;
	return `${text.slice(0, half).trimEnd()}\n\n[… ${left} characters are left out here …]\n\n${text.slice(-half).trimStart()}`;
}

/** What a reply asks the user at its end, if it does. After a question often comes what the agent will do with the answer. */
function askedBack(reply: string): string | undefined {
	const paragraphs = reply.trim().split(/\n\s*\n/);
	const end = paragraphs.slice(-2).join("\n\n");
	return /[?？؟](?![\p{L}\p{N}=&/.])/u.test(end) ? end.slice(-QUESTION_MAX) : undefined;
}

/**
 * What the user typed to this session's agent for the work that it plans next: the request or, when the agent asked back,
 * its question and the answer too. What was answered without a plan is over, so the members read nothing that is not
 * theirs to do. A request whose plan the user did not start goes on, with what they type then.
 */
export class UserRequest {
	private said: { by?: "User" | "Agent"; text: string }[] = [];
	/** The last text, when it is a skill or a prompt template that Pi has yet to write out. */
	private short: string | undefined;
	private planDeclined = false;

	/** The user typed this. `short`: it is a skill or a prompt template, as typed. */
	typed(text: string, short = text.trimStart().startsWith("/")): void {
		const t = text.replaceAll("\0", "").trim();
		const last = this.said.at(-1);
		if (t && !(last?.by === "User" && last.text === t)) this.said.push({ by: "User", text: t });
		this.short = short ? t : undefined;
	}

	/** Pi starts a turn with this prompt: what the user typed, with a skill or a prompt template written out. */
	prompt(text: string): void {
		const last = this.said.at(-1);
		if (this.short !== undefined && last?.text === this.short) last.text = text.replaceAll("\0", "").trim();
		this.short = undefined;
	}

	/** The user did not start the plan that was made of it. */
	declined(): void {
		this.planDeclined = true;
		if (this.said.length) this.said.push({ text: "(The user did not start the plan that was made of this.)" });
	}

	/** A turn has ended by itself, with this reply. */
	answered(reply: string): void {
		const question = askedBack(reply);
		if (!question) {
			if (!this.planDeclined) this.clear();
			return;
		}
		if (this.said.at(-1)?.by === "Agent") this.said.pop();
		this.said.push({ by: "Agent", text: question });
	}

	/** A run has it now, or it is done without one. */
	clear(): void {
		this.said = [];
		this.short = undefined;
		this.planDeclined = false;
	}

	/** The words, as the members read them; none when the user typed none. */
	get text(): string | undefined {
		const [first, ...more] = this.said;
		if (!first || !this.said.some((s) => s.by === "User")) return undefined;
		return shorten(
			more.length ? this.said.map((s) => (s.by ? `${s.by}: ${s.text}` : s.text)).join("\n\n") : first.text,
		);
	}
}

/** The words, once the user has changed a brief of the plan that was made of them: what they say later holds. */
export const withBrief = (words: string, id: string, brief: string): string =>
	`${words}\n\n(In the plan, the user then changed the brief of @${id} to: ${brief})`;

/**
 * {{request}}: the words, and what a member of this role does with them. Nothing without them, and nothing for the
 * session's own agent, which the user typed them to.
 */
export function requestText(words: string | undefined, role: MemberRole): string {
	if (!words || (role !== "worker" && role !== "verifier")) return "";
	return [
		"What the user asked for, word for word:",
		`<user_request>\n${words}\n</user_request>`,
		role === "worker"
			? "The goal and the briefs only sum it up. Your brief says which part of it is yours: do that part the way the user asks, also where the brief leaves something out."
			: "The goal and the briefs only sum it up: check the work against the user's own words.",
	].join("\n\n");
}
