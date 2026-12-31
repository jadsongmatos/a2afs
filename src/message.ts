// A board post as text: mail-style headers, a blank line, then the body, the way upas and the
// a2afs marshal write a message. The swarm's files serve posts in this form (board/<seq>) and take
// new ones in it (board/post).
//
//	Seq: 12
//	Date: 2026-12-18T15:40:00.000Z
//	From: worker-1
//	To: verifier coordinator
//	Kind: result
//	Ref: 10
//	Introduces: tester
//	Copy: commit 3f2a9c1…
//	Id: 5c83…
//	Pubkey: 3bf0…
//	Created: 1766072400
//	Tags: [["p","79be…"],["e","a1f2…","","reply"]]
//	Sig: 908a…
//
//	Landed 3f2a9c1 on swarm/x/main. @verifier, please check it.
//
// The last five headers are the post's Nostr event (identity.ts): with the kind and the text, they
// are the whole signed event, so anyone can check a post from its file alone. A member signs what it
// writes with Pubkey, Created and Sig; the board rebuilds the tags from To, Ref and Card, which has the
// signed card (introduction.ts) of the agent that the post introduces.
import type { Message } from "./a2a.ts";
import { parseReview } from "./board/review.ts";
import { parseCopy, parseDue, parseShare, type Work } from "./board/work.ts";
import { POST_KINDS } from "./identity.ts";
import type { BoardEntry, MemberId, PostKind, PostSignature } from "./types.ts";

/**
 * What a member posts: the post's own fields, and what its last command ran on (a verifier's sign-off).
 * Who `had` the work of a brief before, and its `asker`, are for its signature alone, and are not
 * written: the board works them out again from the brief's Ref.
 */
export interface Draft extends Work {
	text: string;
	to?: MemberId[];
	kind?: "message" | "result" | "reject" | "brief";
	ref?: number;
	/** The commit the member's checkout was at when its last bash command ended. */
	tested?: string;
	/** Without git: the member's folder just before its last bash command started and just after it ended. */
	ran?: { before: Record<string, string>; after: Record<string, string> };
	/** An agent that the post introduces to those it is for, and that agent's signed card, as text (introduction.ts). */
	introduces?: string;
	card?: string;
	/** The author's signature of the post as a Nostr event: its key, when it signed, and the signature. */
	signed?: Signed;
}

/** A draft's signature: the rest of the event is the draft itself (identity.ts). */
export interface Signed {
	pubkey: string;
	created_at: number;
	sig: string;
}

const ENTRY_HEADERS = [
	"seq",
	"date",
	"from",
	"to",
	"kind",
	"ref",
	"introduces",
	"whole",
	"due",
	"review",
	"copy",
	"share",
	"told",
	"wake",
	"id",
	"pubkey",
	"created",
	"tags",
	"sig",
] as const;
const DRAFT_HEADERS = [
	"to",
	"kind",
	"ref",
	"introduces",
	"card",
	"whole",
	"due",
	"review",
	"copy",
	"share",
	"tested",
	"ran",
	"pubkey",
	"created",
	"sig",
] as const;
const KINDS: PostKind[] = ["brief", "result", "message", "reject", "system", "alert"];

/** `line` as one of the headers `known` (any case), or undefined when it is not one. */
function headerOf(line: string, known: readonly string[]): { name: string; as: string; value: string } | undefined {
	const m = /^([A-Za-z-]+):[ \t]*(.*?)\r?$/.exec(line);
	const name = m?.[1]?.toLowerCase();
	return m && name && known.includes(name) ? { name, as: m[1]!, value: m[2] ?? "" } : undefined;
}

/**
 * Headers and body. Headers are the leading lines of the form `Name: value` whose name is one of
 * `known` (any case); a blank line after them is dropped. Text that starts with a blank line, or
 * whose first line is not such a header, is all body: `echo hello | 9p write …/board/post` posts
 * "hello".
 */
export function splitMessage(text: string, known: readonly string[]): { headers: Map<string, string>; body: string } {
	const headers = new Map<string, string>();
	const lines = text.split("\n");
	let i = 0;
	for (; i < lines.length; i++) {
		const h = headerOf(lines[i]!, known);
		if (!h) break;
		if (headers.has(h.name)) throw new Error(`Header ${h.as} given twice`);
		headers.set(h.name, h.value);
	}
	if (lines[i] !== undefined && /^\r?$/.test(lines[i]!)) i++;
	return { headers, body: lines.slice(i).join("\n") };
}

/** The first line of a post, as its readers are shown it: `#12 @worker-1 → @verifier [message]`. In a mailbox it has no number. */
const FIRST_LINE = new RegExp(
	`^(?=[^\\S\\n]*(?:#\\d+[^\\S\\n]+)?@[\\w-]+[^\\[\\n]*\\[(?:${Object.keys(POST_KINDS).join("|")})\\])`,
	"gmi",
);

/**
 * A post's text, as its readers are shown it under the line that says who wrote it. A line in it that
 * looks like that one gets "> " before it, so that no text passes for a post by someone else.
 */
export const shownText = (text: string): string => text.replace(FIRST_LINE, "> ");

/**
 * The names in a To or Wake header, or in a tool's `to`: between spaces or commas, with or without
 * their @. A model at times writes its list as one text, such as `[@worker-1, "verifier"]`.
 */
export const namesIn = (v: string | undefined): MemberId[] =>
	(v ?? "")
		.split(/[\s,;[\]"'`]+/)
		.map((t) => t.replace(/^@/, ""))
		.filter(Boolean);

/** The agent that a post introduces: one name. */
function introduced(h: Map<string, string>): MemberId | undefined {
	const [id, ...more] = namesIn(h.get("introduces"));
	if (more.length) throw new Error("Introduces takes one agent's name: make a post for each one you introduce");
	return id;
}

function positive(name: string, v: string): number {
	const n = Number(v);
	if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a post number, not ${JSON.stringify(v)}`);
	return n;
}

/** The headers that have a post's signature, if it is signed. */
export const signatureLines = (s: PostSignature | undefined): string[] =>
	s
		? [
				`Id: ${s.id}`,
				`Pubkey: ${s.pubkey}`,
				`Created: ${s.created_at}`,
				`Tags: ${JSON.stringify(s.tags)}`,
				`Sig: ${s.sig}`,
			]
		: [];

/** What a post says of work, as headers. */
const workHeaders = (w: Work): string[] => [
	...(w.whole ? ["Whole: yes"] : []),
	...(w.due === undefined ? [] : [`Due: ${new Date(w.due).toISOString()}`]),
	...(w.review ? [`Review: ${w.review}`] : []),
	...(w.copy ? [`Copy: ${w.copy}`] : []),
	...(w.share ? [`Share: ${w.share}`] : []),
];

/** The same, from its headers. */
function parseWork(h: Map<string, string>): Pick<BoardEntry, "whole" | "due" | "review" | "copy" | "share"> {
	const [whole, due, review] = [h.get("whole")?.trim(), h.get("due"), h.get("review")];
	const [copy, share] = [h.get("copy"), h.get("share")];
	if (whole && whole !== "yes") throw new Error(`Whole must be yes, or left out, not ${JSON.stringify(whole)}`);
	return {
		...(whole ? { whole: true } : {}),
		...(due?.trim() ? { due: parseDue(due) } : {}),
		...(review?.trim() ? { review: parseReview(review) } : {}),
		...(copy?.trim() ? { copy: parseCopy(copy) } : {}),
		...(share?.trim() ? { share: parseShare(share) } : {}),
	};
}

/**
 * A post as it is served: its headers, a blank line and its text. `event: false` leaves out its
 * Nostr event's headers: the board checked the event before it took the post, so a reader who only
 * needs the message does not need them.
 */
export function entryText(e: BoardEntry, opts: { event?: boolean } = {}): string {
	const head = [
		`Seq: ${e.seq}`,
		`Date: ${new Date(e.ts).toISOString()}`,
		`From: ${e.from}`,
		...(e.to.length ? [`To: ${e.to.join(" ")}`] : []),
		`Kind: ${e.kind}`,
		...(e.ref ? [`Ref: ${e.ref}`] : []),
		...(e.introduces ? [`Introduces: ${e.introduces}`] : []),
		...workHeaders(e),
		...(e.told ? [`Told: ${e.told.join(" ")}`] : []),
		...(e.wake ? [`Wake: ${e.wake.join(" ")}`] : []),
		...(opts.event === false ? [] : signatureLines(e.nostr)),
	];
	return `${head.join("\n")}\n\n${e.text}`;
}

const isTags = (v: unknown): v is string[][] =>
	Array.isArray(v) && v.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"));

/** Unix seconds, as Created has them. */
function seconds(v: string): number {
	const n = Number(v);
	if (!/^\d+$/.test(v) || !Number.isSafeInteger(n))
		throw new Error(`Created must be Unix seconds, not ${JSON.stringify(v)}`);
	return n;
}

/** A served post's signature, from its Id, Pubkey, Created, Tags and Sig headers: all or none. */
export function signatureIn(h: Map<string, string>): PostSignature | undefined {
	const [id, pubkey, created, tags, sig] = ["id", "pubkey", "created", "tags", "sig"].map((k) => h.get(k));
	if ([id, pubkey, created, tags, sig].every((v) => v === undefined)) return undefined;
	if (!id || !pubkey || !created || !tags || !sig)
		throw new Error("A signed post needs Id, Pubkey, Created, Tags and Sig");
	let t: unknown;
	try {
		t = JSON.parse(tags);
	} catch {
		t = undefined;
	}
	if (!isTags(t)) throw new Error("Tags must be a JSON array of arrays of strings");
	return { id, pubkey, created_at: seconds(created), tags: t, sig };
}

/** A post from its served text (entryText). */
export function parseEntry(text: string): BoardEntry {
	const { headers: h, body } = splitMessage(text, ENTRY_HEADERS);
	const seq = h.get("seq");
	const date = h.get("date");
	const from = h.get("from");
	const kind = h.get("kind") as PostKind | undefined;
	if (!seq || !date || !from || !kind) throw new Error("A post needs Seq, Date, From and Kind");
	if (!KINDS.includes(kind)) throw new Error(`Unknown kind ${kind}`);
	const ts = Date.parse(date);
	if (Number.isNaN(ts)) throw new Error(`Bad date ${date}`);
	const ref = h.get("ref");
	const introduces = introduced(h);
	const told = h.get("told");
	const wake = h.get("wake");
	const nostr = signatureIn(h);
	return {
		seq: positive("Seq", seq),
		ts,
		from,
		to: namesIn(h.get("to")),
		kind,
		text: body,
		...(ref ? { ref: positive("Ref", ref) } : {}),
		...(introduces ? { introduces } : {}),
		...parseWork(h),
		...(told ? { told: namesIn(told) } : {}),
		...(wake !== undefined ? { wake: namesIn(wake) } : {}),
		...(nostr ? { nostr } : {}),
	};
}

/** What a member writes to post: its headers, then the text. Without headers, the text follows a blank line. */
export function draftText(d: Draft): string {
	const head = [
		...(d.to?.length ? [`To: ${d.to.join(" ")}`] : []),
		...(d.kind ? [`Kind: ${d.kind}`] : []),
		...(d.ref ? [`Ref: ${d.ref}`] : []),
		...(d.introduces ? [`Introduces: ${d.introduces}`] : []),
		...(d.card ? [`Card: ${d.card}`] : []),
		...workHeaders(d),
		...(d.tested ? [`Tested: ${d.tested}`] : []),
		...(d.ran ? [`Ran: ${JSON.stringify(d.ran)}`] : []),
		...(d.signed ? [`Pubkey: ${d.signed.pubkey}`, `Created: ${d.signed.created_at}`, `Sig: ${d.signed.sig}`] : []),
	];
	return head.length ? `${head.join("\n")}\n\n${d.text}` : `\n${d.text}`;
}

/** Whether a draft written so far has all its headers: one of its lines is not a header, nor, for the last, the start of one. */
export function headersOver(text: string): boolean {
	const lines = text.split("\n");
	const last = lines.pop()!.toLowerCase();
	const canBe = DRAFT_HEADERS.some((h) => `${h}:`.startsWith(last) || last.startsWith(`${h}:`));
	return !canBe || lines.some((line) => !headerOf(line, DRAFT_HEADERS));
}

const isMap = (v: unknown): v is Record<string, string> =>
	typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");

/** A draft from what was written to post. Errors say what to fix. */
export function parseDraft(text: string): Draft {
	const { headers: h, body } = splitMessage(text, DRAFT_HEADERS);
	const d: Draft = { text: body };
	const to = namesIn(h.get("to"));
	if (to.length) d.to = to;
	const kind = h.get("kind");
	if (kind !== undefined) {
		if (kind !== "message" && kind !== "result" && kind !== "reject" && kind !== "brief")
			throw new Error(`Kind must be message, result, reject or brief, not ${kind}`);
		d.kind = kind;
	}
	const ref = h.get("ref");
	if (ref) d.ref = positive("Ref", ref);
	const introduces = introduced(h);
	const card = h.get("card");
	if (introduces) d.introduces = introduces;
	if (card) {
		if (!introduces) throw new Error("Card goes with Introduces: it is the signed card of the agent named there");
		d.card = card;
	}
	Object.assign(d, parseWork(h));
	const tested = h.get("tested");
	if (tested) d.tested = tested;
	const ran = h.get("ran");
	if (ran) {
		let v: unknown;
		try {
			v = JSON.parse(ran);
		} catch {
			throw new Error("Ran must be JSON: {before, after}");
		}
		const r = v as { before?: unknown; after?: unknown };
		if (!isMap(r.before) || !isMap(r.after)) throw new Error("Ran must be JSON: {before, after}");
		d.ran = { before: r.before, after: r.after };
	}
	const [pubkey, created, sig] = ["pubkey", "created", "sig"].map((k) => h.get(k));
	if (pubkey !== undefined || created !== undefined || sig !== undefined) {
		if (!pubkey || !created || !sig) throw new Error("A signed post needs Pubkey, Created and Sig");
		d.signed = { pubkey, created_at: seconds(created), sig };
	}
	return d;
}

/**
 * A post as an A2A Message in the run's context (the board is one conversation). A2A has no
 * sender or recipients, so they go in metadata.
 */
export function entryToA2a(e: BoardEntry, contextId: string): Message {
	return {
		messageId: `${contextId}/${e.seq}`,
		role: e.from === "user" ? "ROLE_USER" : "ROLE_AGENT",
		parts: [{ text: e.text, mediaType: "text/plain" }],
		contextId,
		metadata: {
			from: e.from,
			to: e.to,
			kind: e.kind,
			...(e.ref ? { ref: e.ref } : {}),
			...(e.review ? { review: e.review } : {}),
			...(e.copy ? { copy: e.copy } : {}),
			...(e.share ? { share: e.share } : {}),
		},
	};
}
