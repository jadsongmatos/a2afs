import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BoardFiles, type BoardHandler, swarmFiles } from "../src/board/files.ts";
import { parseMentions } from "../src/board/mentions.ts";
import { type BoardDraft, LocalBoard } from "../src/board/store.ts";
import { type Work, withTask } from "../src/board/work.ts";
import { memberCard } from "../src/card.ts";
import { eventOf, POST_KINDS, postTemplate, Signer, verifyEvent } from "../src/identity.ts";
import { draftText, entryText, parseDraft, parseEntry } from "../src/message.ts";
import { Client } from "../src/ninep/client.ts";
import { Server } from "../src/ninep/server.ts";
import type { BoardEntry, MemberView } from "../src/types.ts";

const ROSTER = ["coordinator", "worker-1", "worker-2", "verifier"];
const tmp = () => mkdtempSync(join(tmpdir(), "swarm-board-"));

describe("parseMentions", () => {
	it("finds roster members once each, in order", () => {
		expect(parseMentions("@worker-2 please, then @verifier. cc @worker-2", ROSTER)).toEqual(["worker-2", "verifier"]);
	});

	it("ignores unknown names, emails, code spans and fenced code", () => {
		const text = [
			"Hi @nobody, mail me at a@worker-1.dev",
			"Use `@worker-1` as an example",
			"```py",
			"@verifier.fixture",
			"```",
		].join("\n");
		expect(parseMentions(text, ROSTER)).toEqual([]);
	});

	it("is case-insensitive and returns the roster spelling", () => {
		expect(parseMentions("@Verifier ready", ROSTER)).toEqual(["verifier"]);
	});
});

describe("LocalBoard", () => {
	it("holds an author to its number of posts, without the briefs made in the coordinator's name", async () => {
		let now = 0;
		const board = new LocalBoard(tmp(), ROSTER, () => now, { wake: ["mention"], maxPosts: 1, minPostGapS: 5 });
		for (const id of ["worker-1", "worker-2"])
			board.postSync("coordinator", { to: [id], kind: "brief", text: "Build it" });
		expect([board.postsLeft("coordinator"), board.gapLeft("coordinator")]).toEqual([1, 0]);
		await board.post("coordinator", { text: "Both have work" });
		expect(board.postsLeft("coordinator")).toBe(0);
		expect(() => board.checkLimits("coordinator", "More")).toThrow("you have used all 1 of your posts");
		// The work that a member asks for is a post of its own.
		board.postSync("worker-1", { to: ["worker-2"], kind: "brief", text: "Take the docs" });
		now = 1000;
		expect([board.postsLeft("worker-1"), board.gapLeft("worker-1")]).toEqual([0, 4000]);
	});

	it("appends numbered posts to board.jsonl and reloads them", () => {
		const dir = tmp();
		const board = new LocalBoard(dir, ROSTER, () => 1000);
		const a = board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "You own reader.py" });
		const b = board.postSync("worker-1", { text: "Done, @verifier please check", ref: 1 });
		expect([a.seq, b.seq]).toEqual([1, 2]);
		expect(b.to).toEqual(["verifier"]);
		expect(b.ref).toBe(1);
		expect(readFileSync(join(dir, "board.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
		expect(new LocalBoard(dir, ROSTER).last).toBe(2);
	});

	it("rejects unknown recipients and empty posts", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		expect(() => board.postSync("worker-1", { to: ["@ghost"], text: "hi" })).toThrow(/Unknown member @ghost/);
		expect(() => board.postSync("worker-1", { text: "  " })).toThrow(/needs some text/);
	});

	it("does not address authors to themselves", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		expect(board.postSync("worker-1", { text: "note to self @worker-1" }).to).toEqual([]);
	});

	it("wakes only those a mentionsOnly post is for, even when every post wakes everyone", () => {
		const board = new LocalBoard(tmp(), ROSTER, Date.now, { wake: ["channel"] });
		expect(board.postSync("system", { text: "worker-1's turn failed" }).wake).toEqual(ROSTER);
		const quiet = board.postSync("system", { text: "worker-1's turn failed", mentionsOnly: true });
		const told = board.postSync("system", { to: ["coordinator"], text: "worker-1 is stopped", mentionsOnly: true });
		expect([quiet.wake, quiet.to]).toEqual([undefined, []]);
		expect([told.wake, told.to]).toEqual([undefined, ["coordinator"]]);
		expect(board.unreadFor("worker-2")).toEqual([1]);
		expect(board.unreadFor("coordinator")).toEqual([1, 3]);
	});

	it("sends a toOnly post to those in `to` alone: an @name in its text is only a name", () => {
		const board = new LocalBoard(tmp(), ROSTER, Date.now, { wake: ["channel"] });
		const text = "@worker-1 ask @verifier, or @worker-2";
		const typed = board.postSync("user", { to: ["worker-1"], text, toOnly: true });
		expect([typed.to, typed.wake]).toEqual([["worker-1"], undefined]);
		expect(["worker-1", "verifier", "worker-2"].map((id) => board.unreadFor(id))).toEqual([[1], [], []]);
	});

	it("says whom a brief asks, and whom it only tells of the work", () => {
		const board = new LocalBoard(tmp(), ROSTER, () => 1000);
		const brief = (to: string[], text: string) => board.postSync("coordinator", { to, kind: "brief", text });
		// A verifier took the briefs of the workers, which end with whom to hand the work to, for its own.
		const one = brief(["worker-1"], "Write it, then @mention @verifier. @user waits for it.");
		expect(one).toMatchObject({ to: ["worker-1", "verifier", "user"], told: ["verifier", "user"] });
		expect(entryText(one)).toContain("\nTold: verifier user\n");
		expect(parseEntry(entryText(one))).toEqual(one);
		// When it is to no agent, it asks the first one in its text.
		expect(brief([], "@user wants docs: @worker-2 writes them, for @verifier").told).toEqual(["user", "verifier"]);
		expect(brief(["user"], "@worker-2 writes them, for @verifier").told).toEqual(["verifier"]);
		expect(brief(["worker-1", "worker-2"], "Both of you")).not.toHaveProperty("told");
		expect(board.postSync("worker-1", { to: ["worker-2"], text: "Ask @verifier" })).not.toHaveProperty("told");
	});

	it("takes the user's @all, in To or in the text, for everyone but the monitor, and nobody else's", () => {
		const board = new LocalBoard(tmp(), [...ROSTER, "monitor"]);
		const to = (draft: BoardDraft) => board.postSync("user", board.withAll(draft)).to;
		expect(to({ text: "@all use tabs" })).toEqual(ROSTER);
		expect(to({ text: "use tabs, @All, please" })).toEqual(ROSTER);
		expect(to({ to: ["@all"], text: "use tabs", toOnly: true })).toEqual(ROSTER);
		expect(ROSTER.map((id) => board.unreadFor(id))).toEqual(ROSTER.map(() => [1, 2, 3]));
		// Whoever is named besides is written to once.
		expect(to({ to: ["verifier", "all"], text: "and @worker-1" })).toEqual([
			"verifier",
			"coordinator",
			"worker-1",
			"worker-2",
		]);
		// It is a word in code, and in a text that is only for those in To.
		expect(to({ text: "the route `@all` takes every method" })).toEqual([]);
		expect(to({ to: ["worker-1"], text: "tell @all of them", toOnly: true })).toEqual(["worker-1"]);
		// An agent's @all wakes nobody. In its To, where it would count on it, it is told.
		const agent = { to: ["all"], text: "use tabs" };
		expect(board.postSync("worker-1", { text: "@all use tabs" }).to).toEqual([]);
		expect(() => board.postSync("worker-1", agent)).toThrow("only the user writes to @all. Name the agents you need");
		// What the user signed says itself whom it is to.
		const signed = { ...agent, signed: { pubkey: "", created_at: 0, sig: "" } };
		expect(board.withAll(signed)).toBe(signed);
		expect(() => board.postSync("user", signed)).toThrow("In one that you sign yourself, name each agent.");
	});

	it("wakes exactly those a post of the run's own says, whoever its text mentions", () => {
		const board = new LocalBoard(tmp(), [...ROSTER], () => 0, { wake: ["channel"] });
		const brief = board.postSync("coordinator", {
			to: ["worker-1"],
			wake: ["worker-1"],
			text: "then @verifier checks",
		});
		expect([brief.to, brief.wake]).toEqual([["worker-1", "verifier"], ["worker-1"]]);
		expect([board.unreadFor("worker-1"), board.unreadFor("verifier"), board.unreadFor("worker-2")]).toEqual([
			[1],
			[],
			[],
		]);
		const notice = board.postSync("system", { wake: [], text: "for @worker-2's next read" });
		expect(board.unreadFor("worker-2")).toEqual([]);
		expect(parseEntry(entryText(notice))).toMatchObject({ to: ["worker-2"], wake: [] });
	});

	it("takes a member that joins later, from the next post on", () => {
		const board = new LocalBoard(tmp(), [...ROSTER, "monitor"]);
		board.postSync("worker-1", { text: "ask @docs about it" });
		expect(() => board.postSync("worker-1", { to: ["docs"], text: "hello" })).toThrow("Unknown member @docs");
		board.join("docs", board.last);
		expect(board.roster).toEqual([...ROSTER, "docs", "monitor"]);
		// What was said before it joined is no mention of it.
		expect(board.unreadFor("docs")).toEqual([]);
		expect(board.postSync("worker-1", { text: "@docs, please write it down" }).to).toEqual(["docs"]);
		expect(board.unreadFor("docs")).toEqual([2]);
		// Joining twice changes nothing.
		board.join("docs");
		expect([board.roster.length, board.cursors.get("docs")]).toEqual([6, 1]);
	});

	it("tracks read cursors and unread mentions", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		board.postSync("coordinator", { to: ["worker-1"], text: "one" });
		board.postSync("coordinator", { to: ["worker-2"], text: "two" });
		board.postSync("verifier", { text: "@worker-1 three" });
		expect(board.unreadFor("worker-1")).toEqual([1, 3]);
		expect(board.readSync(0, "worker-1", 2).last).toBe(2);
		expect(board.unreadFor("worker-1")).toEqual([3]);
		board.readSync(2, "worker-1");
		expect(board.unreadFor("worker-1")).toEqual([]);
	});

	it("keeps a mention unread when the member posts without reading it", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		board.postSync("coordinator", { to: ["worker-1"], text: "brief" });
		board.readSync(0, "worker-1");
		// A new mention lands while worker-1 works; worker-1 then posts its result without reading.
		const late = board.postSync("verifier", { text: "@worker-1 also handle u64" });
		board.postSync("worker-1", { text: "Done, @verifier please check" });
		expect(board.unreadFor("worker-1")).toEqual([late.seq]);
	});

	it("names to a poster the posts for it that it has not read", () => {
		const board = new LocalBoard(tmp(), ROSTER, () => 1000);
		board.postSync("worker-1", { to: ["verifier"], text: "Here is my copy" });
		board.postSync("worker-2", { to: ["worker-1"], text: "Not for the verifier" });
		board.postSync("verifier", { to: ["worker-1"], text: "Where is your copy?" });
		expect(board.unreadText("verifier")).toBe(
			"For you, and not read yet: #1 from @worker-1. Call read_board now: they may answer or change what you just posted.",
		);
		for (let i = 0; i < 6; i++) board.postSync("coordinator", { to: ["verifier"], text: `Note ${i}` });
		expect(board.unreadText("verifier")).toMatch(
			/^For you, and not read yet: #1 .*, #4 .*, #7 from @coordinator and 2 more\. /,
		);
		// To name them is not to hand them over: it still gets them when it goes to wait.
		expect(board.unreadFor("verifier")).toHaveLength(7);
		board.readSync(0, "verifier");
		expect(board.unreadText("verifier")).toBeUndefined();
	});

	it("sends a refusal to whoever made the request it refuses, whatever their role", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		const brief = board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Do the thing" });
		const no = board.postSync("worker-1", { kind: "reject", ref: brief.seq, text: "Which thing? Name the file." });
		expect(no).toMatchObject({ kind: "reject", ref: 1, to: ["coordinator"] });
		// A teammate's request is refused the same way, and an explicit recipient is kept.
		const ask = board.postSync("worker-2", { text: "@verifier check it" });
		expect(
			board.postSync("verifier", { kind: "reject", ref: ask.seq, to: ["coordinator"], text: "Check what?" }).to,
		).toEqual(["coordinator", "worker-2"]);
		// The coordinator may refuse a member's request too: no one outranks anyone on what the work needs.
		expect(board.postSync("coordinator", { kind: "reject", ref: ask.seq, text: "Say which file" }).to).toEqual([
			"worker-2",
		]);
		// The user's request is refused to the user, and wakes no one.
		const user = board.postSync("user", { text: "make it better" });
		const how = board.postSync("worker-1", { kind: "reject", ref: user.seq, text: "Better how?" });
		expect([how.to, how.wake]).toEqual([["user"], []]);
	});

	it("takes the user as a recipient, named in To or in the text, whom no post wakes", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		expect(board.postSync("worker-1", { to: ["user"], text: "Which Python?" })).toMatchObject({
			to: ["user"],
			wake: [],
		});
		const both = board.postSync("coordinator", { text: "@User it is done; @verifier signed off" });
		expect([both.to, both.wake]).toEqual([["user", "verifier"], ["verifier"]]);
		expect(board.postSync("system", { text: "@user: the run ends", mentionsOnly: true })).toMatchObject({
			to: ["user"],
			wake: [],
		});
		expect(board.postSync("user", { text: "@user is me, @worker-1" }).to).toEqual(["worker-1"]);
		expect(board.unreadFor("verifier")).toEqual([both.seq]);
		const loud = new LocalBoard(tmp(), ROSTER, Date.now, { wake: ["channel"] });
		expect(loud.postSync("worker-1", { text: "@user hello" }).wake).toEqual(["coordinator", "worker-2", "verifier"]);
		// As many woken as named, and not the same ones: the post says whom it wakes.
		const thread = new LocalBoard(tmp(), ROSTER, Date.now, { wake: ["thread"] });
		const asked = thread.postSync("verifier", { text: "Which Python?" });
		const passed = thread.postSync("worker-1", { text: "@user which Python?", ref: asked.seq });
		expect(passed).toMatchObject({ to: ["user"], wake: ["verifier"] });
		expect(thread.unreadFor("verifier")).toEqual([passed.seq]);
	});

	it("refuses a refusal of nothing, of your own post, or of the system's", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		const own = board.postSync("worker-1", { text: "I take parse.py" });
		const system = board.postSync("system", { kind: "system", text: "@worker-1 started" });
		expect(() => board.postSync("worker-1", { kind: "reject", text: "no" })).toThrow(/Set ref to the number/);
		expect(() => board.postSync("worker-1", { kind: "reject", ref: 99, text: "no" })).toThrow(/Set ref to the number/);
		expect(() => board.postSync("worker-1", { kind: "reject", ref: own.seq, text: "no" })).toThrow(/your own post/);
		expect(() => board.postSync("worker-2", { kind: "reject", ref: system.seq, text: "no" })).toThrow(
			/is a system post, not a request/,
		);
		expect(board.last).toBe(2);
	});

	it("notifies subscribers of each post", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		const seen: BoardEntry[] = [];
		const off = board.subscribe((e) => seen.push(e));
		board.postSync("coordinator", { text: "a" });
		off();
		board.postSync("coordinator", { text: "b" });
		expect(seen.map((e) => e.text)).toEqual(["a"]);
	});
});

/** A board served as files, with a handler like the controller's for post, read and park. */
async function servedBoard() {
	const board = new LocalBoard(tmp(), ROSTER);
	const handle: BoardHandler = (member, req) => {
		if (!ROSTER.includes(member)) throw new Error(`@${member} is not a member of this swarm`);
		if (req.op === "post") {
			const entry = board.postSync(member, req.draft);
			return req.tested ? { entry, note: `tested at ${req.tested}` } : { entry };
		}
		if (req.op === "read")
			return { page: board.readSync(req.since ?? board.cursors.get(member) ?? 0, member, req.limit) };
		const unread = board.unreadFor(member);
		if (unread.length) {
			board.markRead(member, unread.at(-1)!);
			return { parked: false, unread: board.entries.filter((e) => unread.includes(e.seq)) };
		}
		return { parked: true, unread: [], ...(req.reason ? { note: `waiting: ${req.reason}` } : {}) };
	};
	const views = ROSTER.map(
		(id): MemberView => ({
			id,
			role: id === "coordinator" ? "coordinator" : id === "verifier" ? "verifier" : "worker",
			state: "waiting",
			activity: 'parked "until" an @mention',
			workspace: { kind: "none" },
			brief: `brief of ${id}`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 },
			contextTokens: 10,
			readCursor: board.cursors.get(id) ?? 0,
			wakes: 1,
			toolErrors: 0,
		}),
	);
	const dir = mkdtempSync(join(tmpdir(), "swarm-files-"));
	const addr = `unix!${join(dir, "swarm")}`;
	const files = swarmFiles({
		board,
		handle,
		goal: "Build a CSV parser",
		views: () => views,
		card: (id) => {
			const v = views.find((x) => x.id === id);
			return v && memberCard({ id, role: v.role, brief: v.brief }, { version: "0.1.0", addr });
		},
	});
	const server = new Server({ owner: "swarm", attach: (u, a) => files.attach(u, a) });
	await server.announce(addr);
	const close = async () => {
		files.end();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	};
	return { board, files, addr, close };
}

describe("signed posts", () => {
	/** A board where the coordinator's key is the board's to sign with, and each member signs its own. */
	function signedBoard() {
		const signers = new Map(ROSTER.map((id) => [id, Signer.generate()]));
		const board = new LocalBoard(tmp(), ROSTER);
		board.keys = {
			pubkeyOf: (id) => signers.get(id)?.pubkey,
			signer: (id) => (id === "coordinator" ? signers.get(id) : undefined),
		};
		/** What a member's process sends: the draft, signed with its key. */
		const signed = (
			id: string,
			d: { text: string; to?: string[]; ref?: number; kind?: "brief" } & Work,
			at = Math.floor(Date.now() / 1000),
		) => {
			const t = postTemplate(
				{ kind: "message", to: [], ...d, created_at: at },
				(x) => signers.get(x)?.pubkey,
				(seq) => board.readSync(seq - 1, undefined, 1).entries[0]?.nostr?.id,
			);
			const e = signers.get(id)!.sign(t);
			return { ...d, signed: { pubkey: e.pubkey, created_at: e.created_at, sig: e.sig } };
		};
		return { board, signers, signed };
	}

	it("takes a brief about a task only with all that its signature has to say of the work", () => {
		const { board, signers, signed } = signedBoard();
		const had = [signers.get("coordinator")!.pubkey];
		const due = (Math.floor(Date.now() / 1000) + 60) * 1000;
		const task = "Write the parser, and ask @verifier to test it";
		board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: task, due });
		board.work = {
			held: (id, ref) => (id === "worker-1" && ref === 1 ? { n: 1, text: task, had, asker: had[0]!, due } : undefined),
			concerns: () => ({ waiting: [], told: [] }),
		};
		const part = { kind: "brief" as const, to: ["worker-2"], ref: 1 };
		const post = (d: Parameters<typeof signed>[1]) => () => board.postSync("worker-1", signed("worker-1", d));
		// Who had it, or the time that is left, is not left out.
		expect(post({ ...part, text: "The docs", due })).toThrow("its signature does not check");
		expect(post({ ...part, text: "The docs", had })).toThrow("its signature does not check");
		expect(post({ ...part, text: "The docs", had, due })()).toMatchObject({ due, to: ["worker-2"] });
		expect(post({ ...part, to: ["coordinator"], text: "The docs", had, due })).toThrow("@coordinator had this work");

		// One that hands it on has the task's text too, which is not its author's: neither the length nor
		// the names in it are.
		const whole = { ...part, whole: true, had, asker: had[0]!, due };
		const text = withTask("You do it", task);
		expect(board.wordsOf("worker-1", { ...whole, text })).toBe("You do it");
		expect(board.wordsOf("worker-1", { ...part, text })).toBe(text);
		expect(post({ ...whole, text })()).toMatchObject({ whole: true, text, to: ["worker-2"] });
	});

	it("takes what a post opens of its author's work as its author signed it", () => {
		const { board, signed } = signedBoard();
		const [mine, other] = ["a", "b"].map((x) => `commit ${x.repeat(40)}`);
		const draft = signed("worker-1", { text: "Here", to: ["worker-2"], copy: mine, share: "parser" });
		for (const changed of [{ copy: other }, { copy: undefined }, { share: "docs" }, { share: undefined }])
			expect(() => board.postSync("worker-1", { ...draft, ...changed }), JSON.stringify(changed)).toThrow(
				"its signature does not check",
			);
		const plain = signed("worker-1", { text: "Here", to: ["worker-2"] });
		expect(() => board.postSync("worker-1", { ...plain, copy: mine })).toThrow("its signature does not check");
		const e = board.postSync("worker-1", draft);
		expect(e).toMatchObject({ copy: mine, share: "parser", to: ["worker-2"] });
		expect(new LocalBoard(board.dir, ROSTER).readSync(0).entries).toEqual([e]);
	});

	it("signs a post with its author's key when the board holds it, and checks a member's own signature", () => {
		const { board, signers, signed } = signedBoard();
		const brief = board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Parse CSV" });
		const e = eventOf(brief)!;
		expect(e).toMatchObject({
			pubkey: signers.get("coordinator")!.pubkey,
			kind: POST_KINDS.brief,
			content: "Parse CSV",
		});
		expect(e.tags).toEqual([["p", signers.get("worker-1")!.pubkey]]);
		expect(verifyEvent(e)).toBeUndefined();
		const reply = board.postSync(
			"worker-1",
			signed("worker-1", { text: "Which delimiter?", to: ["coordinator"], ref: 1 }),
		);
		const r = eventOf(reply)!;
		expect(verifyEvent(r)).toBeUndefined();
		expect(r.tags).toEqual([
			["p", signers.get("coordinator")!.pubkey],
			["e", e.id, "", "reply"],
		]);
		// The user has a key like the others: a post to them is tagged with it.
		signers.set("user", Signer.generate());
		const told = eventOf(board.postSync("worker-1", signed("worker-1", { text: "Done", to: ["user"] })))!;
		expect(told.tags).toEqual([["p", signers.get("user")!.pubkey]]);
		// The headers carry the event, and the board's file keeps it.
		expect(parseEntry(entryText(reply))).toEqual(reply);
		expect(new LocalBoard(board.dir, ROSTER).readSync(0).entries[1]).toEqual(reply);
	});

	it("refuses a member's post with no signature, another's key, other text or an old date", () => {
		const { board, signers, signed } = signedBoard();
		expect(() => board.postSync("worker-1", { text: "hi" })).toThrow(
			"Post not sent: @worker-1 signs its own posts, and this one has no signature.",
		);
		expect(() => board.postSync("worker-2", signed("worker-1", { text: "hi" }))).toThrow(
			"Post not sent: it is signed with a key that is not @worker-2's.",
		);
		expect(() => board.postSync("worker-1", { ...signed("worker-1", { text: "hi" }), text: "bye" })).toThrow(
			/^Post not sent: its signature does not check/,
		);
		expect(() =>
			board.postSync("worker-1", { ...signed("worker-1", { text: "hi", to: ["verifier"] }), to: [] }),
		).toThrow(/^Post not sent: its signature does not check/);
		const old = Math.floor(Date.now() / 1000) - 3600;
		expect(() => board.postSync("worker-1", signed("worker-1", { text: "hi" }, old))).toThrow(/more than 10 minutes/);
		expect(board.last).toBe(0);
		expect(signers.size).toBe(ROSTER.length);
	});

	it("sends a draft's signature in its headers", () => {
		const { signed } = signedBoard();
		const d = signed("worker-1", { text: "Ready at abc123", to: ["verifier"] });
		expect(parseDraft(draftText(d))).toMatchObject(d);
		expect(() => parseDraft("Pubkey: abc\n\nhi\n")).toThrow();
	});
});

describe("board files", () => {
	it("serves post, read and park to a member, and reports handler errors", async () => {
		const { addr, close } = await servedBoard();
		const worker = new BoardFiles(addr, "worker-1");
		const verifier = new BoardFiles(addr, "verifier");
		try {
			const { entry, note } = await worker.post({ text: "@verifier ready", tested: "abc123" });
			expect(entry).toMatchObject({ seq: 1, from: "worker-1", to: ["verifier"], text: "@verifier ready" });
			expect(note).toBe("tested at abc123");
			const { page } = await worker.read();
			expect(page.last).toBe(1);
			expect(page.entries.map((e) => e.text)).toEqual(["@verifier ready"]);
			expect((await worker.read(0, 1)).page.entries).toHaveLength(1);
			expect((await worker.read(undefined, 5)).page.entries).toEqual([]);
			await expect(worker.post({ to: ["ghost"], text: "x" })).rejects.toThrow(/ghost/);
			expect(await worker.park("review")).toEqual({ parked: true, unread: [], note: "waiting: review" });
			const handed = await verifier.park();
			expect(handed.parked).toBe(false);
			expect(handed.unread.map((e) => e.seq)).toEqual([1]);
			const outsider = new BoardFiles(addr, "mallory");
			await expect(outsider.post({ text: "hi" })).rejects.toThrow(/not a member/);
			outsider.close();
			// A refusal goes through the files like any post, to whoever asked.
			const refused = await verifier.post({ kind: "reject", ref: 1, text: "Ready how? Name the commit." });
			expect(refused.entry).toMatchObject({ kind: "reject", ref: 1, to: ["worker-1"] });
			await expect(verifier.post({ kind: "reject", text: "no" })).rejects.toThrow(/Set ref/);
		} finally {
			worker.close();
			verifier.close();
			await close();
		}
	});

	it("is a tree of text files any 9P client can read", async () => {
		const { board, addr, close } = await servedBoard();
		const c = await Client.dial(addr, { uname: "jadson" });
		try {
			board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Parse CSV" });
			expect((await c.readdir("/")).map((d) => d.name)).toEqual([
				"ndb",
				"goal",
				"board",
				"agents",
				"new",
				"draft",
				"inbox",
				"contacts",
			]);
			expect(await c.readText("goal")).toBe("Build a CSV parser\n");
			expect((await c.readdir("agents")).map((d) => d.name)).toEqual(ROSTER);
			expect((await c.readdir("board")).map((d) => d.name)).toEqual(["log", "events", "post", "1"]);
			expect(parseEntry(await c.readText("board/1"))).toMatchObject({ from: "coordinator", to: ["worker-1"] });
			const card = await c.readText("agents/worker-1/card");
			expect(card.split("\n")[0]).toBe("agent=worker-1 name=worker-1 version=0.1.0");
			expect(card).toContain(`addr=${addr} tenant=worker-1 binding=9P2000 protocol=1.0`);
			expect(await c.readText("agents/worker-1/status")).toBe(
				"agent=worker-1 role=worker state=waiting cursor=0 wakes=1 errors=0 tokens=10 cost=0.5000 activity=\"parked 'until' an @mention\"\n",
			);
			expect((await c.readText("ndb")).match(/^agent=/gm)).toHaveLength(ROSTER.length);
			await expect(c.ask("agents/worker-1/ctl", "read")).rejects.toThrow(/only @worker-1/);
			expect(await c.ask("board/post", "hello")).toBe("Refused: @jadson is not a member of this swarm\n");
			expect(await c.ask("agents/worker-1/post", "hello")).toBe("Refused: @jadson is not a member of this swarm\n");
			const own = await Client.dial(addr, { uname: "worker-1", aname: "worker-1" });
			try {
				expect((await own.readdir("/")).map((d) => d.name)).toEqual(["card", "signed", "status", "post", "ctl"]);
				expect(await own.ask("ctl", "read - 10")).toBe("Last: 1\nPosts: 1\n\n");
				await expect(own.ask("ctl", "read x")).rejects.toThrow(/usage/);
				await expect(own.ask("ctl", "jump")).rejects.toThrow(/unknown request/);
			} finally {
				own.close();
			}
			await expect(Client.dial(addr, { uname: "x", aname: "ghost" })).rejects.toThrow(/no agent ghost/);
		} finally {
			c.close();
			await close();
		}
	});

	it("follows the board in its log, which ends with the run", async () => {
		const { board, files, addr, close } = await servedBoard();
		const c = await Client.dial(addr, { uname: "jadson" });
		try {
			board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "go" });
			const fid = await c.walk("board/log");
			await c.open(fid, 0);
			expect(Buffer.from(await c.read(fid, 0)).toString()).toBe("1 coordinator brief worker-1\n");
			const next = c.read(fid, 29);
			board.postSync("worker-1", { text: "@verifier done", kind: "result" });
			expect(Buffer.from(await next).toString()).toBe("2 worker-1 result verifier\n");
			const last = c.read(fid, 56);
			files.end();
			expect((await last).length).toBe(0);
		} finally {
			c.close();
			await close();
		}
	});
});
