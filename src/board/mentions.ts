// @mention parsing for board posts. Only names on the roster count, and code is ignored,
// so `@pytest.fixture` in a snippet or an unknown @name never wakes anyone.
import type { MemberId } from "../types.ts";

const FENCED = /```[\s\S]*?(```|$)/g;
const INLINE = /`[^`\n]*`/g;
const MENTION = /(^|[^\w@./-])@([a-z0-9][\w-]*)/gi;
/** A name at the start of a text, or after another there. */
const ADDRESS = /\s*@([a-z0-9-]+)[,:;.!?]?(?=[\s—–]|$)/iy;

/** Roster members mentioned in `text`, in order of first mention, without duplicates. */
export function parseMentions(text: string, roster: readonly MemberId[]): MemberId[] {
	const known = new Map(roster.map((id) => [id.toLowerCase(), id]));
	const prose = text.replace(FENCED, " ").replace(INLINE, " ");
	const out: MemberId[] = [];
	for (const m of prose.matchAll(MENTION)) {
		const id = known.get((m[2] ?? "").toLowerCase());
		if (id && !out.includes(id)) out.push(id);
	}
	return out;
}

/** The agents that a text names first, before its other words: none when it begins with anything else, or has nothing else. */
export function addressees(text: string, known: (id: string) => boolean): string[] {
	const name = new RegExp(ADDRESS);
	const to: string[] = [];
	let end = 0;
	for (;;) {
		const id = name.exec(text)?.[1]?.toLowerCase();
		if (!id || !known(id)) break;
		if (!to.includes(id)) to.push(id);
		end = name.lastIndex;
	}
	return text.slice(end).trim() ? to : [];
}
