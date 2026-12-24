// Work that goes from agent to agent. An agent with a task may ask others for parts of it, or hand the
// whole of it on to one of them, with a brief whose Ref leads to the task (tasks.ts). What a brief says
// of the work, besides its text and whom it asks, is in tags of its signed event (../identity.ts), so
// that it holds on another computer's board too:
//
//	["had", "<key>"]               who had the work before the brief's author, a tag for each: first
//	                               whoever asked for it, then every agent that it went through
//	["whole", "<key>"]             it is the whole of its author's task, not a part; the key is of
//	                               whoever waits for the result, who asked for that task first
//	["expiration", "<seconds>"]    by when it is needed, in Unix time (Nostr's NIP-40)
//	["review", "<what>"]           it asks for a check of work, and of which (review.ts). In a result:
//	                               what the check found, and at which commit
//
// Nobody gets the same work twice: no board takes a brief for someone in its had tags. So a chain of
// briefs ends by itself, however long it is. To check work is not to do it, so a review begins a chain
// of its own: whoever asked for the work may be asked to check it.
import { parseReview } from "./review.ts";

/** What a brief says of the work it asks for, besides its text. */
export interface Work {
	/** Those who had the work before the brief's author, by public key, the first first. */
	had?: string[];
	/** It is the whole of its author's task, not a part. */
	whole?: boolean;
	/** Then who waits for the result, by public key: whoever asked for the task first, before it was handed on. */
	asker?: string;
	/** By when it is needed, in ms, a whole number of seconds. */
	due?: number;
	/** What it asks to be checked, or, in a result, what the check found (review.ts). */
	review?: string;
}

/** The tags that say it. */
export const workTags = (w: Work): string[][] => [
	...(w.had ?? []).map((key) => ["had", key]),
	...(w.whole ? [["whole", ...(w.asker ? [w.asker] : [])]] : []),
	...(w.due === undefined ? [] : [["expiration", String(Math.floor(w.due / 1000))]]),
	...(w.review ? [["review", ...w.review.split(" ")]] : []),
];

/** The review in an event's tags; undefined when there is none that can be read. */
function reviewOf(tags: readonly string[][]): string | undefined {
	const tag = tags.find(([name]) => name === "review");
	try {
		return tag && parseReview(tag.slice(1).join(" "));
	} catch {
		return undefined;
	}
}

/** What an event's tags say of the work. */
export function workOf(tags: readonly string[][]): Work {
	const had = tags.flatMap(([name, key]) => (name === "had" && key ? [key] : []));
	const whole = tags.find(([name]) => name === "whole");
	const at = tags.find(([name]) => name === "expiration")?.[1];
	const review = reviewOf(tags);
	return {
		...(had.length ? { had } : {}),
		...(whole ? { whole: true, ...(whole[1] ? { asker: whole[1] } : {}) } : {}),
		...(at && /^\d{1,11}$/.test(at) ? { due: Number(at) * 1000 } : {}),
		...(review ? { review } : {}),
	};
}

/** The latest time that the tag says, in 11 digits: in the year 5138. */
export const DUE_MAX = 99_999_999_999_000;

/** By when something is needed, as an event can say it: a whole number of seconds, and no later than `most`. */
export const dueBy = (due: number | undefined, most?: number): number | undefined =>
	due === undefined ? most : Math.min(Math.floor(due / 1000) * 1000, most ?? Number.POSITIVE_INFINITY);

const UNITS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 } as const;

/** By when, as a person writes it: a time, or how long from now (30m, 2h, 1h30m). */
export function parseDue(text: string, now = Date.now()): number {
	const v = text.trim();
	const spans = /^(?:\d+[dhms]\s*)+$/.test(v) ? [...v.matchAll(/(\d+)([dhms])/g)] : undefined;
	const at = spans
		? now + spans.reduce((sum, [, n, unit]) => sum + Number(n) * UNITS[unit as keyof typeof UNITS], 0)
		: /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)
			? Date.parse(v)
			: Number.NaN;
	if (!Number.isSafeInteger(at) || at > DUE_MAX)
		throw new Error(
			`Due must be a time, such as 2026-12-22T15:00:00Z, or how long from now, such as 30m or 2h, not ${JSON.stringify(text)}`,
		);
	return at;
}

const TASK = "\n\nThe task, as it was asked for:\n\n";

/**
 * What hands a task on has the task's text after its author's words: whoever gets it may be on another
 * board, where the brief it came from cannot be read.
 */
export const withTask = (words: string, task: string): string =>
	words.includes(task) ? words : `${words.trimEnd()}${TASK}${task}`;

/** The author's own words in a text that withTask made. */
export const ownWords = (text: string, task: string): string =>
	text.endsWith(TASK + task) ? text.slice(0, -(TASK.length + task.length)) : text;
