// The mailboxes of this host: one for each of its agents, and the user's. What is written to one of
// them while it is in no run waits there, and stays when every run is over. Each is a Maildir, a folder
// with one file per message, which is also how Plan 9 keeps mail now (mdir(6) of 9front):
//
//	<Pi's agent folder>/mail/<id>/tmp/   messages being written
//	<Pi's agent folder>/mail/<id>/new/   messages that <id> does not have yet
//	<Pi's agent folder>/mail/<id>/cur/   messages that it has: their names end in :2,S
//
// A message is written whole in tmp and then moved to new, so nobody ever reads half of one. Nothing
// has to run to take it in, and nothing is locked: whoever writes and whoever reads need only the
// folder, and any program that reads a Maildir can open one.
//
// A message is a post, in the text that the run's files give one in (../message.ts), with the project
// folder it was written in:
//
//	Date: Wed, 23 Dec 2026 01:50:00 +0000
//	From: user
//	To: worker-1
//	Kind: message
//	Folder: /home/me/wordcount
//	Content-Type: text/plain; charset=utf-8
//	Id: 5c83…                                     and Pubkey, Created, Tags and Sig
//
//	use only the standard library
//
// Its author's process, or the board that took it, has signed it (../identity.ts), and whoever reads it
// checks that against the key this host has for the author. A file that does not check, one written by
// hand for instance, is nobody's word: it is set aside, and not shown as from anyone.
//
// Agents that are up get a post on their board. A brief goes to no mailbox: it asks for work in a run
// that is going on.
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { isAgentId } from "../a2a.ts";
import { hasHome, mailboxOf } from "../home.ts";
import { eventOf, makeKey, POST_KINDS, publicKeyOf, verifyEvent } from "../identity.ts";
import { namesIn, shownText, signatureIn, signatureLines, splitMessage } from "../message.ts";
import { RESERVED } from "../plan.ts";
import { agentDir } from "../registry.ts";
import { namesPath } from "../remote/hosts.ts";
import { Names } from "../remote/names.ts";
import type { BoardEntry, PostKind } from "../types.ts";

/** The most messages that may wait in one mailbox. */
export const MAILBOX_MAX = 500;
/** The most text of its mailbox that an agent is given in one turn, in characters; one longer message comes alone. */
export const MAIL_MAX = 16 * 1024;

const HEADERS = ["date", "from", "to", "kind", "folder", "content-type", "id", "pubkey", "created", "tags", "sig"];

/** A post as a mailbox keeps it. Its number is left out: it counts only on the board it came from. */
export type Message = Pick<BoardEntry, "ts" | "from" | "to" | "kind" | "text" | "nostr"> & { folder?: string };

/** A file of a mailbox: a message, or why it is none, or not from who it says. */
export type Mail = { file: string } & ({ message: Message; bad?: undefined } | { bad: string; message?: undefined });

/** Whether this host has an agent called `id`, up or not: one with a folder of its own (../home.ts). */
export const isAgent = (id: string, env: NodeJS.ProcessEnv = process.env): boolean =>
	isAgentId(id) && !RESERVED.has(id) && hasHome(id, env);

export function mailText(m: Message): string {
	const head = [
		`Date: ${new Date(m.ts).toUTCString().replace("GMT", "+0000")}`,
		`From: ${m.from}`,
		`To: ${m.to.join(", ")}`,
		`Kind: ${m.kind}`,
		...(m.folder ? [`Folder: ${m.folder.replace(/\s+/g, " ")}`] : []),
		"Content-Type: text/plain; charset=utf-8",
		...signatureLines(m.nostr),
	];
	return `${head.join("\n")}\n\n${m.text}\n`;
}

export function parseMail(text: string): Message {
	const { headers: h, body } = splitMessage(text, HEADERS);
	const [date, from, kind, folder] = ["date", "from", "kind", "folder"].map((name) => h.get(name));
	const ts = Date.parse(date ?? "");
	if (!from || Number.isNaN(ts) || !Object.hasOwn(POST_KINDS, kind ?? "")) throw new Error("it is no message");
	const nostr = signatureIn(h);
	return {
		ts,
		from,
		to: namesIn(h.get("to")),
		kind: kind as PostKind,
		text: body.replace(/\n$/, ""),
		...(folder ? { folder } : {}),
		...(nostr ? { nostr } : {}),
	};
}

/** Throws, with why, unless a message is from who it says: an author of this host, or another computer's agent that has a name here. */
function check(m: Message, env: NodeJS.ProcessEnv): void {
	const e = eventOf(m);
	if (!e) throw new Error("it is not signed");
	const bad = verifyEvent(e);
	if (bad) throw new Error(`its signature does not check, since ${bad}`);
	const own = publicKeyOf(m.from, env);
	const far = () => new Names(namesPath(agentDir(env)), () => false).of(e.pubkey)?.name;
	if (own ? own !== e.pubkey : far() !== m.from) throw new Error(`the key that signed it is not ${m.from}'s`);
}

function open(file: string, env: NodeJS.ProcessEnv): Mail {
	try {
		const message = parseMail(readFileSync(file, "utf8"));
		check(message, env);
		return { file, message };
	} catch (err) {
		return { file, bad: (err as Error).message };
	}
}

const HOST = hostname().replaceAll("/", "\\057").replaceAll(":", "\\072");
let delivered = 0;

/** A name that no other message has, now or later, on any computer that shares the folder. In order of names, messages are in order of time. */
function uniqueName(): string {
	const now = Date.now();
	const [s, ms] = [Math.floor(now / 1000), String(now % 1000).padStart(3, "0")];
	const n = String(++delivered).padStart(6, "0");
	return `${s}.M${ms}P${process.pid}Q${n}R${randomBytes(4).toString("hex")}.${HOST}`;
}

/** Put a message in `id`'s mailbox, and return its file. Throws when the mailbox is full. */
export function deliver(id: string, m: Message, env: NodeJS.ProcessEnv = process.env): string {
	const box = mailboxOf(id, env);
	for (const d of ["tmp", "new", "cur"]) mkdirSync(join(box, d), { recursive: true, mode: 0o700 });
	if (readdirSync(join(box, "new")).length >= MAILBOX_MAX)
		throw new Error(`its mailbox is full: ${MAILBOX_MAX} messages wait in it`);
	const name = uniqueName();
	const [writing, there] = [join(box, "tmp", name), join(box, "new", name)];
	writeFileSync(writing, mailText(m), { mode: 0o600, flag: "wx", flush: true });
	renameSync(writing, there);
	return there;
}

function filesIn(dir: string): string[] {
	try {
		return readdirSync(dir)
			.filter((f) => !f.startsWith("."))
			.sort()
			.map((f) => join(dir, f));
	} catch {
		return [];
	}
}

/** The messages that wait in `id`'s mailbox, the oldest first. */
export const waiting = (id: string, env: NodeJS.ProcessEnv = process.env): Mail[] =>
	filesIn(join(mailboxOf(id, env), "new")).map((f) => open(f, env));

/** The last `n` messages that `id` has had, the oldest first. */
export const had = (id: string, n: number, env: NodeJS.ProcessEnv = process.env): Mail[] =>
	filesIn(join(mailboxOf(id, env), "cur"))
		.slice(-n)
		.map((f) => open(f, env));

/** The owner of the mailbox has it now. One that is not from who it says goes with it, marked as thrown away. */
export function take({ file, bad }: Pick<Mail, "file" | "bad">): void {
	try {
		renameSync(file, join(dirname(dirname(file)), "cur", `${basename(file)}:2,${bad ? "T" : "S"}`));
	} catch (err) {
		// Another process of the same owner took it meanwhile.
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
}

/** One message, as an agent is given it. */
const given = (m: Message): string =>
	`@${m.from} [${m.kind}] on ${new Date(m.ts).toISOString().slice(0, 16).replace("T", " at ")} UTC${m.folder ? `, in ${m.folder}` : ""}\n${shownText(m.text)}`;

/** What an agent is told of the files that are not from who they say, which are in `cur` from now on. */
function notShown(odd: Mail[], cur: string): string {
	const files = odd.map((m) => `${basename(m.file)} (${m.bad})`).join(", ");
	return odd.length === 1
		? `A file in your mailbox is not shown, since it did not come from who it says: ${files}. The user finds it in ${cur}.`
		: `${odd.length} files in your mailbox are not shown, since they did not come from who they say: ${files}. The user finds them in ${cur}.`;
}

/**
 * What `id` is given of its mailbox when it starts a turn: the oldest messages, as many as fit, and how
 * to say that it has them. What does not fit waits for its next turn.
 */
export function mailFor(
	id: string,
	env: NodeJS.ProcessEnv = process.env,
): { text: string; taken: () => void } | undefined {
	const all = waiting(id, env);
	const now: Mail[] = [];
	const texts: string[] = [];
	let size = 0;
	for (const m of all) {
		const text = m.message ? given(m.message) : "";
		size += text.length;
		if (texts.length && size > MAIL_MAX) break;
		now.push(m);
		if (text) texts.push(text);
	}
	if (!now.length) return undefined;
	const odd = now.filter((m) => m.bad);
	const left = all.length - now.length;
	const many = texts.length === 1 ? "a message" : `${texts.length} messages, the oldest first,`;
	const parts = [
		...(texts.length
			? [
					`From your mailbox: ${many} written to you while you were in no run. Do what the user asks of you there, where it applies to this run. To answer an author, name them in \`to\` of a post: one that is not up now gets it in its mailbox.`,
					...texts,
				]
			: []),
		...(odd.length ? [notShown(odd, join(mailboxOf(id, env), "cur"))] : []),
		...(left
			? [
					`${left} more ${left === 1 ? "waits" : "wait"} there: you get ${left === 1 ? "it" : "them"} at your next turn.`,
				]
			: []),
	];
	return { text: parts.join("\n\n"), taken: () => now.forEach(take) };
}

/** The mailboxes of this host's agents, as the board of a run in `folder` uses them for those that are not up (../board/outside.ts). */
export interface Mailboxes {
	/** The public key of an agent of this host, or undefined when it has no agent by that name. */
	keyOf(id: string): string | undefined;
	deliver(id: string, m: Message): void;
}

export const mailboxes = (folder: string, env: NodeJS.ProcessEnv = process.env): Mailboxes => ({
	// The user may have made the folder by hand, with a SOUL.md: the agent gets its key here.
	keyOf: (id) => (isAgent(id, env) ? makeKey(id, env) : undefined),
	deliver: (id, m) => {
		deliver(id, { ...m, folder }, env);
	},
});
