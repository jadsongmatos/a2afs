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
// Any post may open some of its author's work to those it is to, which nobody else may do for it (../ns.ts):
//
//	["copy", "commit", "<sha>"]    it sends them a copy of its author's work: a commit or, without git, the
//	                               files of its folder, as ["copy", "files", "<their hash>"]
//	["share", "<name>"]            it founds a space that its author shares with them or, from one of them,
//	                               agrees to use it
//
// Nobody gets the same work twice: no board takes a brief for someone in its had tags. So a chain of
// briefs ends by itself, however long it is. To check work is not to do it, so a review begins a chain
// of its own: whoever asked for the work may be asked to check it.
import { type MemberId, USER } from "../types.ts";
import { parseReview } from "./review.ts";

/** The agents that a draft's `to` names. */
export const agentsIn = (to: readonly MemberId[] = []): MemberId[] =>
	to.map((id) => id.replace(/^@/, "")).filter((id) => id !== USER);

/**
 * Whether a brief asks only agents that had its work before, by public key. None of them gets it again, so
 * its author can only mean to tell or ask them something, as models do with a brief: an agent's tools post
 * it as a message. With whole, due or review, it does ask for work.
 */
export const goesBack = (d: Work, asked: readonly (string | undefined)[], had: readonly string[]): boolean =>
	!d.whole && !d.review && d.due === undefined && asked.length > 0 && asked.every((key) => key && had.includes(key));

/** What a post says of work, besides its text: a brief of the work it asks for, any post of what it opens. */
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
	/** The copy of its author's work that it sends: "commit <sha>" or, without git, "files <hash>". */
	copy?: string;
	/** The space that it founds, or agrees to use, by name. */
	share?: string;
}

/** A copy, as a post says it, with all the digits of the commit or of the hash. */
export function parseCopy(text: string): string {
	const v = text.trim().toLowerCase().replace(/\s+/g, " ");
	if (!/^(commit [0-9a-f]{40}([0-9a-f]{24})?|files [0-9a-f]{64})$/.test(v))
		throw new Error(
			`Copy must be a commit in full, as in "commit <sha>", or "files <hash>", not ${JSON.stringify(text)}`,
		);
	return v;
}

/** The name of a space: one word, which is a folder's name too. */
export function parseShare(text: string): string {
	const v = text.trim().toLowerCase();
	if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(v))
		throw new Error(
			`Share must be a name for the space, such as parser: lowercase letters, digits and inner hyphens, at most 32, not ${JSON.stringify(text)}`,
		);
	return v;
}

/** The tags that say it. */
export const workTags = (w: Work): string[][] => [
	...(w.had ?? []).map((key) => ["had", key]),
	...(w.whole ? [["whole", ...(w.asker ? [w.asker] : [])]] : []),
	...(w.due === undefined ? [] : [["expiration", String(Math.floor(w.due / 1000))]]),
	...(w.review ? [["review", ...w.review.split(" ")]] : []),
	...(w.copy ? [["copy", ...w.copy.split(" ")]] : []),
	...(w.share ? [["share", w.share]] : []),
];

/** What an event's tag `name` says, as `parse` reads it; undefined when there is none that can be read. */
function said(tags: readonly string[][], name: string, parse: (text: string) => string): string | undefined {
	const tag = tags.find((t) => t[0] === name);
	try {
		return tag && parse(tag.slice(1).join(" "));
	} catch {
		return undefined;
	}
}

/** What an event's tags say of the work. */
export function workOf(tags: readonly string[][]): Work {
	const had = tags.flatMap(([name, key]) => (name === "had" && key ? [key] : []));
	const whole = tags.find(([name]) => name === "whole");
	const at = tags.find(([name]) => name === "expiration")?.[1];
	const review = said(tags, "review", parseReview);
	const copy = said(tags, "copy", parseCopy);
	const share = said(tags, "share", parseShare);
	return {
		...(had.length ? { had } : {}),
		...(whole ? { whole: true, ...(whole[1] ? { asker: whole[1] } : {}) } : {}),
		...(at && /^\d{1,11}$/.test(at) ? { due: Number(at) * 1000 } : {}),
		...(review ? { review } : {}),
		...(copy ? { copy } : {}),
		...(share ? { share } : {}),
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
