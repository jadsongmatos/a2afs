// The swarm as files, served over 9P (../ninep). The controller serves this tree on a Unix socket
// in a folder only the user can enter; members, the user's shell (plan9port's 9p, 9pfuse) and
// other programs use the same files. Text everywhere: cards and status lines are ndb, posts are
// mail-style messages (../message.ts).
//
//	ndb                every agent of the run, its card with the run's address
//	cs                 write a2a!<agent> or !<attr>=<value>, read where agents on this host answer
//	goal               the run's goal
//	board/log          one line per post, "seq from kind to…"; a read at its end waits for the next
//	                   post, and the log ends with the run
//	board/events       each post as its signed Nostr event, one JSON object per line; reads wait
//	                   at its end like the log's
//	board/post         write a signed post; read back "Seq: n" and the controller's note
//	board/<seq>        a post, headers and body, its Nostr event's among them
//	agents/<id>/card   the agent's AgentCard
//	agents/<id>/status what it is doing now, one ndb line
//	agents/<id>/ctl    the agent's own requests: "read [after|- [limit]]" and "park [reason]"
//
// To post and to use your ctl, authenticate as your member id (NIP-42 over Tauth: identity.ts),
// and sign each post with your key; an attach that did not authenticate is the user none, who
// only reads. The attach name <id> roots the tree at agents/<id>, the way A2A's tenant picks an agent.
// Next to the run's socket, <folder>/user serves the same files as the user, through a connection
// the run authenticated with the user's key (USER_SOCKET): the user's shell posts there.
import { dirname, join } from "node:path";
import type { AgentCard } from "../a2a.ts";
import { cardText, ndbText } from "../card.ts";
import { authAnswer, cleanText, eventOf, parseAuthMessage, postTemplate, type Signer } from "../identity.ts";
import { type Draft, draftText, entryText, parseDraft, parseEntry, splitMessage } from "../message.ts";
import { formatNdb, parseNdb } from "../ndb.ts";
import { Client } from "../ninep/client.ts";
import { askFile, Change, dir, logFile, type Node, textFile } from "../ninep/tree.ts";
import type { BoardEntry, MemberId, MemberView } from "../types.ts";
import type { BoardDraft, BoardPage, LocalBoard } from "./store.ts";

export type BoardRequest =
	/**
	 * `tested`: the commit the member's checkout was at when its last bash command ended (none: no
	 * command yet), so a sign-off counts only for a commit that was there while something ran.
	 */
	| {
			op: "post";
			draft: BoardDraft;
			tested?: string;
			/**
			 * Without git: the member's folder (file fingerprints by path, see folderFiles) just before
			 * its last bash command started and just after it ended, so a sign-off counts only for files
			 * that were there, unchanged, the whole time the command ran.
			 */
			ran?: { before: Record<string, string>; after: Record<string, string> };
	  }
	| { op: "read"; since?: number; limit?: number }
	| { op: "park"; reason?: string };

/** A reply; `note` is a line from the controller for the member (where its checkout is, say). */
export type BoardReply = ({ entry: BoardEntry } | { page: BoardPage } | { parked: boolean; unread: BoardEntry[] }) & {
	note?: string;
};

export type BoardHandler = (member: MemberId, req: BoardRequest) => Promise<BoardReply> | BoardReply;

export interface SwarmFilesSource {
	board: LocalBoard;
	handle: BoardHandler;
	goal: string;
	/** The agents served: the run's members as they are now. */
	views(): MemberView[];
	/** A member's card, with its public key. */
	card(id: MemberId): AgentCard | undefined;
	/** Every author's public key, by id; the ndb lists those with no card (the monitor, the user, the system) by key alone. */
	keys?(): [string, string][];
	/** Answers for cs: the host's registry, one per line (registry.ts). */
	resolve?(query: string): string[];
}

/** A member's status: one ndb line. */
export function statusLine(v: MemberView): string {
	return `${[
		`agent=${v.id}`,
		`role=${v.role}`,
		`state=${v.state}`,
		`cursor=${v.readCursor}`,
		`wakes=${v.wakes}`,
		`errors=${v.toolErrors}`,
		`tokens=${v.contextTokens}`,
		`cost=${v.usage.costUsd.toFixed(4)}`,
		...(v.lastPost ? [`lastpost=${v.lastPost}`] : []),
		`activity="${ndbText(v.activity)}"`,
	].join(" ")}\n`;
}

const answer = (headers: [string, string][], note?: string) =>
	`${headers.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${note ?? ""}`;

const logLine = (e: BoardEntry) => `${[e.seq, e.from, e.kind, ...e.to].join(" ")}\n`;

/**
 * The tree, and end(): after it, the log ends and its waiting reads return end of file.
 */
export function swarmFiles(src: SwarmFilesSource): { attach(uname: string, aname: string): Node; end(): void } {
	const change = new Change();
	const eventLine = (e: BoardEntry) => {
		const ev = eventOf(e);
		return ev ? `${JSON.stringify(ev)}\n` : "";
	};
	let log = Buffer.from(src.board.entries.map(logLine).join(""));
	let events = Buffer.from(src.board.entries.map(eventLine).join(""));
	let ended = false;
	src.board.subscribe((e) => {
		log = Buffer.concat([log, Buffer.from(logLine(e))]);
		events = Buffer.concat([events, Buffer.from(eventLine(e))]);
		change.notify();
	});

	const post = askFile("/board/post", async (fid, request) => {
		const d = parseDraft(request);
		const draft: BoardDraft = { text: d.text, ...(d.to ? { to: d.to } : {}), ...(d.kind ? { kind: d.kind } : {}) };
		if (d.ref) draft.ref = d.ref;
		if (d.signed) draft.signed = d.signed;
		const reply = await src.handle(fid.uname, {
			op: "post",
			draft,
			...(d.tested ? { tested: d.tested } : {}),
			...(d.ran ? { ran: d.ran } : {}),
		});
		if (!("entry" in reply)) throw new Error("the board did not post");
		return answer([["Seq", String(reply.entry.seq)]], reply.note);
	});
	const postFile = (e: BoardEntry) =>
		textFile(`/board/${e.seq}`, () => entryText(e), { mtime: () => Math.floor(e.ts / 1000) });
	const logNode = logFile("/board/log", { bytes: () => log, change, ended: () => ended });
	const eventsNode = logFile("/board/events", { bytes: () => events, change, ended: () => ended });
	const board: Node = {
		...dir("/board", () => [logNode, eventsNode, post, ...src.board.entries.map(postFile)]),
		lookup(name) {
			if (name === "log") return logNode;
			if (name === "events") return eventsNode;
			if (name === "post") return post;
			const e = /^[1-9]\d*$/.test(name) ? src.board.entries.find((x) => x.seq === Number(name)) : undefined;
			return e && postFile(e);
		},
	};

	const agent = (v: MemberView): Node => {
		const id = v.id;
		const ctl = askFile(`/agents/${id}/ctl`, async (fid, request) => {
			if (fid.uname !== id) throw new Error(`permission denied: only @${id} uses its ctl`);
			const [cmd = "", ...rest] = request.trim().split(/\s+/);
			if (cmd === "read") {
				// read [after|- [limit]]: "-" reads from the member's own cursor.
				const [after, limit, ...extra] = rest;
				const int = (v: string) => /^\d+$/.test(v) && Number.isSafeInteger(Number(v));
				if (
					extra.length ||
					(after !== undefined && after !== "-" && !int(after)) ||
					(limit !== undefined && !int(limit))
				)
					throw new Error("usage: read [after|- [limit]]");
				const reply = await src.handle(id, {
					op: "read",
					...(after !== undefined && after !== "-" ? { since: Number(after) } : {}),
					...(limit !== undefined ? { limit: Number(limit) } : {}),
				});
				if (!("page" in reply)) throw new Error("the board did not read");
				const { page } = reply;
				return answer(
					[
						["Last", String(page.last)],
						["Posts", page.entries.map((e) => e.seq).join(" ")],
					],
					reply.note,
				);
			}
			if (cmd === "park") {
				const reason = request.trim().slice(4).trim();
				const reply = await src.handle(id, { op: "park", ...(reason ? { reason } : {}) });
				if (!("parked" in reply)) throw new Error("the board did not park");
				return answer(
					[
						["Parked", reply.parked ? "yes" : "no"],
						["Posts", reply.unread.map((e) => e.seq).join(" ")],
					],
					reply.note,
				);
			}
			throw new Error(`unknown request ${JSON.stringify(cmd)}: use read [after|- [limit]] or park [reason]`);
		});
		return dir(`/agents/${id}`, () => {
			const card = src.card(id);
			return [
				...(card ? [textFile(`/agents/${id}/card`, () => cardText(id, card))] : []),
				textFile(`/agents/${id}/status`, () => {
					const now = src.views().find((x) => x.id === id);
					return now ? statusLine(now) : "";
				}),
				ctl,
			];
		});
	};
	const agents = () => src.views().filter((v) => v.role !== "monitor");

	const root = dir("/", () => [
		textFile("/ndb", () =>
			formatNdb([
				...agents().flatMap((v) => {
					const card = src.card(v.id);
					return card ? parseNdb(cardText(v.id, card)) : [];
				}),
				// The authors with no card here (the monitor, the user, the system): their key alone.
				...(src.keys?.() ?? [])
					.filter(([id]) => !agents().some((v) => v.id === id && src.card(id)))
					.map(([id, pubkey]) => [
						[
							{ attr: "agent", val: id },
							{ attr: "pubkey", val: pubkey },
						],
					]),
			]),
		),
		...(src.resolve ? [askFile("/cs", (_fid, request) => `${src.resolve!(request).join("\n")}\n`)] : []),
		textFile("/goal", () => `${src.goal}\n`),
		board,
		dir("/agents", () => agents().map(agent)),
	]);

	return {
		attach(_uname, aname) {
			if (!aname) return root;
			const v = agents().find((x) => x.id === aname);
			if (!v) throw new Error(`no agent ${aname} in this swarm`);
			return agent(v);
		},
		end() {
			ended = true;
			change.notify();
		},
	};
}

/** The user's socket's name, in the folder of the run's socket. */
export const USER_SOCKET = "user";

/** The path of the user's socket for a run whose files are at `addr` (unix!<folder>/swarm), if it is a Unix socket. */
export function userSocketOf(addr: string): string | undefined {
	const m = /^unix!(.+)$/.exec(addr);
	return m ? join(dirname(m[1]!), USER_SOCKET) : undefined;
}

/** The public keys the run's ndb lists, by agent. */
export async function readKeys(c: Client): Promise<Map<string, string>> {
	const keys = new Map<string, string>();
	for (const e of parseNdb(await c.readText("ndb"))) {
		const pairs = e.flat();
		const agent = pairs.find((q) => q.attr === "agent")?.val;
		const pubkey = pairs.find((q) => q.attr === "pubkey")?.val;
		if (agent && pubkey) keys.set(agent, pubkey);
	}
	return keys;
}

/**
 * A draft signed as `signer` (identity.ts): the recipients it names by key, from `keyOf`, and the
 * post it refs by its event id, from board/<ref>. Its text is cleaned and trimmed first, since the
 * signature covers it as it is.
 */
export async function signDraft(
	c: Client,
	signer: Signer,
	d: Draft,
	keyOf: (id: string) => Promise<string | undefined>,
	now = Date.now(),
): Promise<Draft> {
	const text = cleanText(d.text).trim();
	if (!text) throw new Error("post_message needs some text");
	const to = d.to ?? [];
	const keys = new Map<string, string>();
	for (const id of new Set(to.map((t) => t.replace(/^@/, "")))) {
		const k = await keyOf(id);
		if (k) keys.set(id, k);
	}
	const refId = d.ref
		? await c.readText(`board/${d.ref}`).then(
				(t) => parseEntry(t).nostr?.id,
				() => undefined,
			)
		: undefined;
	const e = signer.sign(
		postTemplate(
			{ kind: d.kind ?? "message", text, to, ...(d.ref ? { ref: d.ref } : {}), created_at: Math.floor(now / 1000) },
			(id) => keys.get(id),
			() => refId,
		),
	);
	return { ...d, text, signed: { pubkey: e.pubkey, created_at: e.created_at, sig: e.sig } };
}

/** How a client authenticates to the run's files as `signer`: NIP-42's answer for the address it dials. */
export const authFor =
	(signer: Signer, dial: string) =>
	(said: string): string =>
		authAnswer(signer, dial, parseAuthMessage(said));

/**
 * A member's side of the board: the three requests its tools make, as file operations. It dials
 * on first use and again after the connection drops, authenticating once per connection, and signs
 * each post with the member's key.
 */
export class BoardFiles {
	private conn: Promise<Client> | undefined;
	private keys: Map<string, string> | undefined;

	constructor(
		private dial: string,
		readonly member: MemberId,
		private signer?: Signer,
	) {}

	private client(): Promise<Client> {
		if (!this.conn)
			this.conn = Client.dial(this.dial, {
				uname: this.member,
				...(this.signer ? { auth: authFor(this.signer, this.dial) } : {}),
			}).then(
				(c) => {
					c.onHangup(() => {
						this.conn = undefined;
					});
					return c;
				},
				(err) => {
					this.conn = undefined;
					throw err;
				},
			);
		return this.conn;
	}

	private async posts(c: Client, seqs: string | undefined): Promise<BoardEntry[]> {
		const out: BoardEntry[] = [];
		for (const s of (seqs ?? "").split(/\s+/).filter(Boolean)) out.push(parseEntry(await c.readText(`board/${s}`)));
		return out;
	}

	/** A teammate's public key, from the run's ndb (read again for one it has not seen). */
	private async keyOf(c: Client, id: string): Promise<string | undefined> {
		if (!this.keys?.has(id)) this.keys = await readKeys(c);
		return this.keys.get(id);
	}

	async post(draft: Draft): Promise<{ entry: BoardEntry; note?: string }> {
		const c = await this.client();
		const signed = this.signer ? await signDraft(c, this.signer, draft, (id) => this.keyOf(c, id)) : draft;
		const { headers, body } = splitMessage(await c.ask("board/post", draftText(signed)), ["seq"]);
		const [entry] = await this.posts(c, headers.get("seq"));
		if (!entry) throw new Error("the board did not say which post it made");
		return body ? { entry, note: body } : { entry };
	}

	async read(after?: number, limit?: number): Promise<{ page: BoardPage; note?: string }> {
		const c = await this.client();
		const req = [
			"read",
			...(after !== undefined || limit !== undefined ? [after ?? "-"] : []),
			...(limit !== undefined ? [limit] : []),
		].join(" ");
		const { headers, body } = splitMessage(await c.ask(`agents/${this.member}/ctl`, req), ["last", "posts"]);
		const page = { entries: await this.posts(c, headers.get("posts")), last: Number(headers.get("last") ?? 0) };
		return body ? { page, note: body } : { page };
	}

	async park(reason?: string): Promise<{ parked: boolean; unread: BoardEntry[]; note?: string }> {
		const c = await this.client();
		const req = reason ? `park ${reason}` : "park";
		const { headers, body } = splitMessage(await c.ask(`agents/${this.member}/ctl`, req), ["parked", "posts"]);
		const reply = { parked: headers.get("parked") === "yes", unread: await this.posts(c, headers.get("posts")) };
		return body ? { ...reply, note: body } : reply;
	}

	close(): void {
		void this.conn?.then((c) => c.close()).catch(() => {});
		this.conn = undefined;
	}
}
