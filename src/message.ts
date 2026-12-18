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
//
//	Landed 3f2a9c1 on swarm/x/main. @verifier, please check it.
import type { Message } from "./a2a.ts";
import type { BoardEntry, MemberId, PostKind } from "./types.ts";

/** What a member posts: the post's own fields, and what its last command ran on (a verifier's sign-off). */
export interface Draft {
	text: string;
	to?: MemberId[];
	kind?: "message" | "result" | "reject";
	ref?: number;
	/** The commit the member's checkout was at when its last bash command ended. */
	tested?: string;
	/** Without git: the member's folder just before its last bash command started and just after it ended. */
	ran?: { before: Record<string, string>; after: Record<string, string> };
}

const ENTRY_HEADERS = ["seq", "date", "from", "to", "kind", "ref", "wake"] as const;
const DRAFT_HEADERS = ["to", "kind", "ref", "tested", "ran"] as const;
const KINDS: PostKind[] = ["brief", "result", "message", "reject", "system", "alert"];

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
		const m = /^([A-Za-z-]+):[ \t]*(.*?)\r?$/.exec(lines[i]!);
		const name = m?.[1]?.toLowerCase();
		if (!m || !name || !known.includes(name)) break;
		if (headers.has(name)) throw new Error(`Header ${m[1]} given twice`);
		headers.set(name, m[2] ?? "");
	}
	if (lines[i] !== undefined && /^\r?$/.test(lines[i]!)) i++;
	return { headers, body: lines.slice(i).join("\n") };
}

const ids = (v: string | undefined): MemberId[] =>
	(v ?? "")
		.split(/[\s,]+/)
		.map((t) => t.replace(/^@/, ""))
		.filter(Boolean);

function positive(name: string, v: string): number {
	const n = Number(v);
	if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a post number, not ${JSON.stringify(v)}`);
	return n;
}

/** A post as it is served. */
export function entryText(e: BoardEntry): string {
	const head = [
		`Seq: ${e.seq}`,
		`Date: ${new Date(e.ts).toISOString()}`,
		`From: ${e.from}`,
		...(e.to.length ? [`To: ${e.to.join(" ")}`] : []),
		`Kind: ${e.kind}`,
		...(e.ref ? [`Ref: ${e.ref}`] : []),
		...(e.wake ? [`Wake: ${e.wake.join(" ")}`] : []),
	];
	return `${head.join("\n")}\n\n${e.text}`;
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
	const wake = h.get("wake");
	return {
		seq: positive("Seq", seq),
		ts,
		from,
		to: ids(h.get("to")),
		kind,
		text: body,
		...(ref ? { ref: positive("Ref", ref) } : {}),
		...(wake !== undefined ? { wake: ids(wake) } : {}),
	};
}

/** What a member writes to post: its headers, then the text. Without headers, the text follows a blank line. */
export function draftText(d: Draft): string {
	const head = [
		...(d.to?.length ? [`To: ${d.to.join(" ")}`] : []),
		...(d.kind ? [`Kind: ${d.kind}`] : []),
		...(d.ref ? [`Ref: ${d.ref}`] : []),
		...(d.tested ? [`Tested: ${d.tested}`] : []),
		...(d.ran ? [`Ran: ${JSON.stringify(d.ran)}`] : []),
	];
	return head.length ? `${head.join("\n")}\n\n${d.text}` : `\n${d.text}`;
}

const isMap = (v: unknown): v is Record<string, string> =>
	typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");

/** A draft from what was written to post. Errors say what to fix. */
export function parseDraft(text: string): Draft {
	const { headers: h, body } = splitMessage(text, DRAFT_HEADERS);
	const d: Draft = { text: body };
	const to = ids(h.get("to"));
	if (to.length) d.to = to;
	const kind = h.get("kind");
	if (kind !== undefined) {
		if (kind !== "message" && kind !== "result" && kind !== "reject")
			throw new Error(`Kind must be message, result or reject, not ${kind}`);
		d.kind = kind;
	}
	const ref = h.get("ref");
	if (ref) d.ref = positive("Ref", ref);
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
		metadata: { from: e.from, to: e.to, kind: e.kind, ...(e.ref ? { ref: e.ref } : {}) },
	};
}
