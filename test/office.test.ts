// The post office of a run's files (board/files.ts): new, draft/<n>/{text,send} and inbox, a Hoare
// monitor, and contacts/<name>. Each test serves a board over 9P and uses the files as any client.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type BoardHandler, swarmFiles } from "../src/board/files.ts";
import { LocalBoard } from "../src/board/store.ts";
import { memberCard } from "../src/card.ts";
import { Client } from "../src/ninep/client.ts";
import { NOFID, OREAD, OTRUNC, OWRITE } from "../src/ninep/fcall.ts";
import { NONE, Server } from "../src/ninep/server.ts";
import { Condition } from "../src/ninep/tree.ts";
import type { BoardRules } from "../src/policy.ts";
import type { MemberView } from "../src/types.ts";

const ROSTER = ["coordinator", "worker-1", "worker-2", "verifier"];
const KEYS: [string, string][] = [
	["worker-1", "11".repeat(32)],
	["user", "22".repeat(32)],
];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A board served as files, with a handler like the controller's: the board's rules, then the post. */
async function servedOffice(rules: BoardRules = { wake: ["mention"] }) {
	const board = new LocalBoard(mkdtempSync(join(tmpdir(), "swarm-office-")), ROSTER, Date.now, rules);
	const handle: BoardHandler = (member, req) => {
		if (member === NONE) throw new Error("permission denied: authenticate first");
		if (member !== "user" && !ROSTER.includes(member)) throw new Error(`@${member} is not a member of this swarm`);
		if (req.op !== "post") throw new Error("only posts here");
		board.checkRules(member, req.draft.text ?? "");
		const entry = board.postSync(member, req.draft);
		return req.tested ? { entry, note: `tested at ${req.tested}` } : { entry };
	};
	const views = ROSTER.map(
		(id): MemberView => ({
			id,
			role: id === "coordinator" ? "coordinator" : id === "verifier" ? "verifier" : "worker",
			state: "waiting",
			activity: "parked",
			workspace: { kind: "none" },
			brief: `brief of ${id}`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
			contextTokens: 0,
			readCursor: 0,
			wakes: 0,
			toolErrors: 0,
		}),
	);
	const dir = mkdtempSync(join(tmpdir(), "swarm-office-files-"));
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
		keys: () => KEYS,
	});
	const server = new Server({ owner: "swarm", attach: (u, a) => files.attach(u, a) });
	await server.announce(addr);
	const clients: Client[] = [];
	const dial = async (uname: string) => {
		const c = await Client.dial(addr, { uname });
		clients.push(c);
		return c;
	};
	const close = async () => {
		for (const c of clients) c.close();
		files.end();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	};
	return { board, files, dial, close };
}

/** Post `text` as the client's user through the post office; the answer its send gives. */
async function send(c: Client, text: string): Promise<string> {
	const n = (await c.readText("new")).trim();
	await c.writeFile(`draft/${n}/text`, text);
	return c.readText(`draft/${n}/send`);
}

describe("Condition (a Hoare monitor's condition)", () => {
	it("hands each signal's value to the first waiting read, in order, and none to a read that was flushed", async () => {
		const c = new Condition<number>();
		const flush = new AbortController();
		const got: string[] = [];
		const all = [
			c.wait(new AbortController().signal).then((v) => got.push(`first:${v}`)),
			c.wait(flush.signal).catch((err: Error) => got.push(`flushed:${err.message}`)),
			c.wait(new AbortController().signal).then((v) => got.push(`third:${v}`)),
		];
		expect(c.waiting).toBe(3);
		flush.abort();
		expect(c.waiting).toBe(2);
		expect(c.signal(1)).toBe(true);
		expect(c.signal(2)).toBe(true);
		expect(c.signal(3)).toBe(false);
		await Promise.all(all);
		expect(got).toEqual(["flushed:interrupted", "first:1", "third:2"]);
	});

	it("signalAll hands everyone the value, and a wait already flushed is refused at once", async () => {
		const c = new Condition<string | undefined>();
		const reads = [c.wait(new AbortController().signal), c.wait(new AbortController().signal)];
		c.signalAll(undefined);
		expect(await Promise.all(reads)).toEqual([undefined, undefined]);
		expect(c.waiting).toBe(0);
		const gone = new AbortController();
		gone.abort();
		await expect(c.wait(gone.signal)).rejects.toThrow("interrupted");
		expect(c.waiting).toBe(0);
	});
});

describe("post office", () => {
	it("posts a draft through new, draft/<n>/text and send, once", async () => {
		const { board, dial, close } = await servedOffice();
		try {
			const c = await dial("worker-1");
			expect((await c.readText("new")).trim()).toBe("1");
			expect((await c.readText("new")).trim()).toBe("2");
			const text = "To: verifier\nTested: abc123\n\nready at abc123\n";
			await c.writeFile("draft/2/text", text);
			expect(await c.readText("draft/2/text")).toBe(text);
			const said = await c.readText("draft/2/send");
			expect(said).toBe("Seq: 1\n\ntested at abc123");
			expect(board.entries).toMatchObject([{ seq: 1, from: "worker-1", to: ["verifier"], text: "ready at abc123" }]);
			// Reading send again gives the same answer; nothing is posted twice, and the posted text is kept.
			expect(await c.readText("draft/2/send")).toBe(said);
			expect(board.entries).toHaveLength(1);
			await expect(c.writeFile("draft/2/text", "again")).rejects.toThrow(/was posted/);
			// An empty draft is refused as text, and stays a draft.
			expect(await c.readText("draft/1/send")).toBe("Refused: post_message needs some text\n");
			expect((await c.readdir("draft")).map((d) => d.name)).toEqual(["1", "2"]);
		} finally {
			await close();
		}
	});

	it("keeps each draft to its author, and posting and an inbox to those who authenticated", async () => {
		const { dial, close } = await servedOffice();
		try {
			const w1 = await dial("worker-1");
			const w2 = await dial("worker-2");
			const n = (await w1.readText("new")).trim();
			await w1.writeFile(`draft/${n}/text`, "mine");
			expect((await w2.readdir("draft")).map((d) => d.name)).toEqual([]);
			await expect(w2.readText(`draft/${n}/text`)).rejects.toThrow();
			await expect(w2.readText(`draft/${n}/send`)).rejects.toThrow();
			const none = await dial(NONE);
			await expect(none.readText("new")).rejects.toThrow(/authenticate first/);
			await expect(none.readText("inbox")).rejects.toThrow(/authenticate first/);
			expect(await none.readText("goal")).toBe("Build a CSV parser\n");
		} finally {
			await close();
		}
	});

	it("says why the board refused a post, as the answer of send, and the draft can be fixed and sent", async () => {
		const { board, dial, close } = await servedOffice();
		try {
			const c = await dial("worker-1");
			const n = (await c.readText("new")).trim();
			await c.writeFile(`draft/${n}/text`, "To: ghost\n\nhello");
			expect(await c.readText(`draft/${n}/send`)).toMatch(/^Refused: .*ghost/);
			expect(board.entries).toHaveLength(0);
			await c.writeFile(`draft/${n}/text`, "To: worker-2\n\nhello");
			expect(await c.readText(`draft/${n}/send`)).toBe("Seq: 1\n\n");
			const outsider = await dial("mallory");
			expect(await send(outsider, "hi")).toMatch(/^Refused: @mallory is not a member/);
		} finally {
			await close();
		}
	});

	it("holds a send until its author's turn under minPostGapS, in the order the sends came, instead of refusing", async () => {
		const { board, dial, close } = await servedOffice({ wake: ["mention"], minPostGapS: 0.3 });
		try {
			const c = await dial("worker-1");
			expect(await send(c, "first")).toBe("Seq: 1\n\n");
			const t0 = Date.now();
			const drafts = [(await c.readText("new")).trim(), (await c.readText("new")).trim()];
			await c.writeFile(`draft/${drafts[0]}/text`, "second");
			await c.writeFile(`draft/${drafts[1]}/text`, "third");
			const second = c.readText(`draft/${drafts[0]}/send`);
			await sleep(50);
			const third = c.readText(`draft/${drafts[1]}/send`);
			expect(await second).toBe("Seq: 2\n\n");
			expect(await third).toBe("Seq: 3\n\n");
			expect(board.entries.map((e) => e.text)).toEqual(["first", "second", "third"]);
			const [a, b, d] = board.entries.map((e) => e.ts) as [number, number, number];
			expect(b - a).toBeGreaterThanOrEqual(290);
			expect(d - b).toBeGreaterThanOrEqual(290);
			expect(Date.now() - t0).toBeGreaterThanOrEqual(500);
			// Another author's turn is its own.
			const other = await dial("worker-2");
			const t1 = Date.now();
			expect(await send(other, "mine")).toBe("Seq: 4\n\n");
			expect(Date.now() - t1).toBeLessThan(250);
		} finally {
			await close();
		}
	});

	it("takes a flushed send out of the queue: the draft is not posted, and the next one keeps its turn", async () => {
		const { board, dial, close } = await servedOffice({ wake: ["mention"], minPostGapS: 0.3 });
		try {
			const c = await dial("worker-1");
			await send(c, "first");
			const [x, y] = [(await c.readText("new")).trim(), (await c.readText("new")).trim()];
			await c.writeFile(`draft/${x}/text`, "changed my mind");
			await c.writeFile(`draft/${y}/text`, "second");
			const flush = new AbortController();
			const dropped = c.readText(`draft/${x}/send`, flush.signal);
			await sleep(50);
			const kept = c.readText(`draft/${y}/send`);
			await sleep(20);
			flush.abort();
			await expect(dropped).rejects.toThrow("interrupted");
			expect(await kept).toBe("Seq: 2\n\n");
			expect(board.entries.map((e) => e.text)).toEqual(["first", "second"]);
			// The flushed draft is still a draft: it can be edited, and sent later in its turn.
			await c.writeFile(`draft/${x}/text`, "after all");
			expect(await c.readText(`draft/${x}/send`)).toBe("Seq: 3\n\n");
		} finally {
			await close();
		}
	});

	it("hands a post to the inbox read that waits for it, which is answered before the poster's send", async () => {
		const { dial, close } = await servedOffice();
		try {
			// One connection, attached twice: as worker-2, who waits on its inbox, and as worker-1, who
			// posts to it. The replies come back on the one connection in the order the server sent them.
			const c = await dial("worker-2");
			const w1 = c.fid();
			await c.rpc({ type: "Tattach", fid: w1, afid: NOFID, uname: "worker-1", aname: "" }, "Rattach");
			const openFrom = async (root: number, path: string, mode: number) => {
				const fid = c.fid();
				await c.rpc({ type: "Twalk", fid: root, newfid: fid, wname: path.split("/") }, "Rwalk");
				await c.open(fid, mode);
				return fid;
			};
			const fresh = await openFrom(w1, "new", OREAD);
			const n = Buffer.from(await c.read(fresh, 0))
				.toString()
				.trim();
			const text = await openFrom(w1, `draft/${n}/text`, OWRITE | OTRUNC);
			await c.write(text, 0, Buffer.from("To: worker-2\n\nyour turn"));
			const inbox = await c.walk("inbox");
			await c.open(inbox, OREAD);
			const order: string[] = [];
			const handed = c.read(inbox, 0).then((b) => {
				order.push("inbox");
				return Buffer.from(b).toString();
			});
			await sleep(50);
			const sendFid = await openFrom(w1, `draft/${n}/send`, OREAD);
			const sent = c.read(sendFid, 0).then((b) => {
				order.push("send");
				return Buffer.from(b).toString();
			});
			const [post, answer] = await Promise.all([handed, sent]);
			expect(order).toEqual(["inbox", "send"]);
			expect(answer).toBe("Seq: 1\n\n");
			expect(post).toMatch(/^Seq: 1\nDate: \S+\nFrom: worker-1\nTo: worker-2\nKind: message\n\nyour turn\n$/);
			// What the reader needs, and no signature: the board checked it before handing the post over.
			expect(post).not.toMatch(/^(Id|Pubkey|Sig|Tags|Created):/m);
		} finally {
			await close();
		}
	});

	it("gives each inbox read the next post for its reader, and end of file when the run ends", async () => {
		const { board, files, dial, close } = await servedOffice();
		try {
			board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "parse CSV" });
			board.postSync("worker-2", { text: "@verifier please look" });
			board.postSync("worker-1", { text: "@worker-2 done" });
			const user = await dial("user");
			const w1 = await dial("worker-1");
			const seqOf = (t: string) => Number(/^Seq: (\d+)$/m.exec(t)?.[1]);
			// The user oversees the run: its inbox gets every post but its own.
			expect(seqOf(await user.readText("inbox"))).toBe(1);
			expect(seqOf(await user.readText("inbox"))).toBe(2);
			expect(seqOf(await user.readText("inbox"))).toBe(3);
			// A member's gets the posts addressed to it, not its own.
			expect(seqOf(await w1.readText("inbox"))).toBe(1);
			const waiting = w1.readText("inbox");
			await sleep(30);
			board.postSync("verifier", { text: "@worker-2 thanks" });
			board.postSync("verifier", { text: "@worker-1 one more test" });
			expect(seqOf(await waiting)).toBe(5);
			const last = w1.readText("inbox");
			await sleep(30);
			files.end();
			expect(await last).toBe("");
		} finally {
			await close();
		}
	});

	it("says who each author is in contacts/<name>: its card or its key, and what it does", async () => {
		const { dial, close } = await servedOffice();
		try {
			const c = await dial(NONE);
			expect((await c.readdir("contacts")).map((d) => d.name)).toEqual([...ROSTER, "user"]);
			const worker = await c.readText("contacts/worker-1");
			expect(worker.split("\n")[0]).toBe("agent=worker-1 name=worker-1 version=0.1.0");
			expect(worker).toContain("agent=worker-1 role=worker state=waiting");
			const user = await c.readText("contacts/user");
			expect(user).toContain(`agent=user pubkey=${"22".repeat(32)}`);
			expect(user).toContain('description="The person who started this run');
			await expect(c.readText("contacts/ghost")).rejects.toThrow();
		} finally {
			await close();
		}
	});
});
