// The agents outside a run (board/outside.ts): two runs on one host, whose members write to each other
// as they write to their own. test/remote.test.ts does the same with two computers.
import { afterEach, describe, expect, it } from "vitest";
import { isAgentId } from "../src/a2a.ts";
import { handOver, letterText, parseLetter, twinName } from "../src/board/outside.ts";
import { OUTSIDE_MAX } from "../src/board/store.ts";
import { withTask } from "../src/board/work.ts";
import { memberCard } from "../src/card.ts";
import { loadContacts, meetTeam, whoisText } from "../src/contacts.ts";
import { makeHome } from "../src/home.ts";
import { eventOf, makeKey, postTemplate, publicKeyOf, Signer, signerOf } from "../src/identity.ts";
import { waiting } from "../src/mail/maildir.ts";
import { parseEntry } from "../src/message.ts";
import { attrValue, parseNdb } from "../src/ndb.ts";
import { type Host, newHost, type Run, startRun, until } from "./helpers/run.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

const host = (): Host => {
	const h = newHost();
	cleanups.push(() => h.remove());
	return h;
};
const run = async (h: Host, ids: string[], opts: Parameters<typeof startRun>[2] = {}): Promise<Run> => {
	const r = await startRun(h, ids, opts);
	cleanups.push(() => r.end());
	return r;
};
const nextTurns = () => new Promise((r) => setTimeout(r, 50));

describe("a post to an agent of another run", () => {
	it("reaches it from the author's own board, signed by its author, and its answer comes back", async () => {
		const h = host();
		const a = await run(h, ["coordinator", "worker-1"]);
		const b = await run(h, ["tester", "helper"]);
		const { entry } = await a
			.member("worker-1")
			.post({ to: ["tester"], text: "please test the parser", kind: "result" });
		expect(entry).toMatchObject({ seq: 1, from: "worker-1", to: ["tester"] });
		const got = await b.postBy("worker-1");
		expect(got).toMatchObject({ seq: 1, to: ["tester"], kind: "result", text: "please test the parser" });
		// The same signed event on both boards: whoever reads either can check it.
		expect(eventOf(got)).toEqual(eventOf(a.board.entries[0]!));
		expect(got.nostr?.pubkey).toBe(publicKeyOf("worker-1", h.env));
		// It is unread for the agent it is for, and for no one else there.
		expect(b.board.unreadFor("tester")).toEqual([1]);
		expect(b.board.unreadFor("helper")).toEqual([]);

		await b.member("tester").post({ to: ["worker-1"], ref: got.seq, text: "it passes" });
		const back = await a.postBy("tester");
		expect(back).toMatchObject({ to: ["worker-1"], ref: entry.seq, text: "it passes" });
		expect(a.board.unreadFor("worker-1")).toEqual([back.seq]);
	});

	it("asks for work as a brief does, and what answers it goes to who asked, named or not", async () => {
		const h = host();
		const a = await run(h, ["coordinator", "worker-1"]);
		const b = await run(h, ["tester", "helper"], { rules: { wake: ["mention"], maxPosts: 2 } });
		const brief = (text: string) => a.board.postSync("coordinator", { to: ["tester"], kind: "brief", text });
		const asked = brief("Test the parser, as @helper would");
		const got = await b.postBy("coordinator");
		expect(got).toMatchObject({ kind: "brief", to: ["tester"] });
		expect(got).not.toHaveProperty("told");
		expect(b.board.unreadFor("helper")).toEqual([]);

		// Its author cannot read this board, so what answers the brief is sent to them.
		const { entry } = await b.member("tester").post({ kind: "result", ref: got.seq, text: "it passes" });
		expect(entry.to).toEqual(["coordinator"]);
		const back = await a.postBy("tester");
		expect(back).toMatchObject({ kind: "result", to: ["coordinator"], ref: asked.seq });
		// A notice about a post from outside is the run's own.
		expect(a.board.postSync("system", { kind: "system", ref: back.seq, text: "noted" }).to).toEqual([]);

		// The rules of the board there count a brief from outside, and not its own coordinator's.
		brief("And its speed");
		const third = brief("And its size");
		const why = await until(() => a.outside.missedBy(third.seq, "tester"));
		expect(why).toContain("you have used all 2 of your posts in this run");
		const said = `#${third.seq} did not reach @tester: ${why}`;
		expect(await a.postBy("system", said)).toMatchObject({ to: ["coordinator"], ref: third.seq });
		expect(b.board.entries.filter((e) => e.from === "coordinator")).toHaveLength(2);
	});

	it("hands a task on to one of another run, whose result does it and reaches who asked first", async () => {
		const h = host();
		const a = await run(h, ["coordinator", "worker-1"]);
		const b = await run(h, ["coordinator", "tester"]);
		const task = a.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Test the parser" });
		const on = await a.member("worker-1").post({ to: ["tester"], kind: "brief", whole: true, text: "You know tests" });
		expect(on.entry).toMatchObject({ ref: task.seq, whole: true, to: ["tester", "coordinator"], wake: [] });
		expect(on.entry.told).toEqual(["coordinator"]);
		const got = await b.postBy("worker-1");
		expect(got).toMatchObject({ whole: true, to: ["tester"], text: withTask("You know tests", "Test the parser") });
		expect(await b.status(got.seq)).toMatchObject({ agent: "tester", from: "worker-1", whole: "yes" });

		// It names no one. Its own run's coordinator did not ask for it, for all that it has the same name.
		const { entry } = await b.member("tester").post({ kind: "result", text: "It passes" });
		expect(entry.to).toEqual(["worker-1"]);
		const back = await a.postBy("tester");
		expect(back).toMatchObject({ to: ["worker-1", "coordinator"], wake: ["coordinator"] });
		expect(await a.status(task.seq)).toMatchObject({ state: "completed", post: String(back.seq) });
		expect(await a.status(on.entry.seq)).toMatchObject({ state: "completed", parent: String(task.seq) });
	});

	it("tells who asked for a task that one of another run hands it on there, and brings the result", async () => {
		const h = host();
		const a = await run(h, ["coordinator", "worker-1"]);
		const b = await run(h, ["tester", "helper"]);
		const task = a.board.postSync("coordinator", { to: ["tester"], kind: "brief", text: "Test the parser" });
		const there = await b.postBy("coordinator");
		await b.member("tester").post({ to: ["helper"], kind: "brief", whole: true, ref: there.seq, text: "You do it" });
		const on = await a.postBy("tester");
		expect(on).toMatchObject({ to: ["coordinator"], told: ["coordinator"], wake: [], ref: task.seq, whole: true });
		expect(await a.status(task.seq)).toMatchObject({
			state: "working",
			why: `@tester handed it on to @helper (task ${on.seq})`,
		});
		await b.member("helper").post({ kind: "result", text: "It passes" });
		const back = await a.postBy("helper");
		expect(back.to).toEqual(["coordinator", "tester"]);
		expect(a.board.unreadFor("coordinator")).toEqual([back.seq]);
		expect(await a.status(task.seq)).toMatchObject({ state: "completed", handed: String(on.seq) });
	});

	it("passes a result on to a third run, which asked for the work first", async () => {
		const h = host();
		const a = await run(h, ["lead"]);
		const b = await run(h, ["worker-5"]);
		// It cannot name lead, since it has a member of its own by that name.
		const c = await run(h, ["tester", "lead"]);
		// Nor does it take the one that wrote to it from yet another run for the lead that asked.
		const d = await run(h, ["lead"], { project: "/home/ana/docs" });
		await d.member("lead").post({ to: ["tester"], text: "hi" });
		await c.postBy("lead-in-docs");
		await a.member("lead").post({ to: ["worker-5"], kind: "brief", text: "Test the parser" });
		const got = await b.postBy("lead");
		await b.member("worker-5").post({ to: ["tester"], kind: "brief", whole: true, ref: got.seq, text: "You do it" });
		await c.postBy("worker-5");
		const { entry } = await c.member("tester").post({ kind: "result", text: "It passes" });
		expect(entry.to).toEqual(["worker-5"]);
		const back = await a.postBy("tester");
		expect(back).toMatchObject({ to: ["lead", "worker-5"], kind: "result" });
		expect(await a.status(1)).toMatchObject({ state: "completed", post: String(back.seq) });
		// Each board has it once.
		await nextTurns();
		for (const r of [a, b, c]) expect(r.board.entries.filter((e) => e.text === "It passes")).toHaveLength(1);
	});

	it("asks who handed work on to bring its result, when that does not reach who asked first", async () => {
		const h = host();
		const a = await run(h, ["lead"], { rules: { wake: ["mention"], maxPosts: 2 } });
		const b = await run(h, ["tester", "helper"]);
		await a.member("lead").post({ to: ["tester"], kind: "brief", text: "Test the parser" });
		await b.postBy("lead");
		await b.member("tester").post({ to: ["helper"], kind: "brief", whole: true, text: "You do it" });
		await a.postBy("tester");
		// The rules of lead's board are for helper too, which has no more posts there.
		const helper = b.member("helper");
		for (const text of ["I have it", "It is long"]) await helper.post({ to: ["lead"], text });
		const done = await helper.post({ kind: "result", text: "It passes" });
		const said = await b.postBy("system");
		expect(said.to).toEqual(["helper", "tester"]);
		expect(said.text).toBe(
			`#${done.entry.seq} did not reach @lead: Post not sent: you have used all 2 of your posts in this run. Keep working without posting. @tester had that work first: post its result to @lead`,
		);
		await b.member("tester").post({ to: ["lead"], kind: "result", ref: 1, text: "helper says it passes" });
		await a.postBy("tester", "helper says it passes");
		expect(await a.status(1)).toMatchObject({ state: "completed" });
	});

	it("has the result of one that is a member there too, in the run where the work went on to it", async () => {
		const h = host();
		const a = await run(h, ["lead", "helper"]);
		const b = await run(h, ["tester", "helper"], { project: "/home/ana/docs" });
		// It has written here from one more run, which has nothing to do with the work.
		const c = await run(h, ["helper"], { project: "/home/ana/blog" });
		await c.member("helper").post({ to: ["lead"], text: "hi" });
		await a.postBy("helper-in-blog");
		const { entry: task } = await a.member("lead").post({ to: ["tester"], kind: "brief", text: "Test the parser" });
		await b.postBy("lead");
		await b.member("tester").post({ to: ["helper"], kind: "brief", whole: true, text: "You do it" });
		const on = await a.postBy("tester");
		// It is not lead's helper that has the work, though they have one key.
		expect(await a.status(on.seq)).toMatchObject({ state: "submitted", whole: "yes" });
		expect(await a.status(on.seq)).not.toHaveProperty("agent");
		expect(a.board.unreadFor("helper")).toEqual([]);
		await b.member("helper").post({ kind: "result", text: "It passes" });
		const back = await a.postBy("helper-in-docs");
		expect(back).toMatchObject({ to: ["lead", "tester"], kind: "result" });
		expect(await a.status(task.seq)).toMatchObject({ state: "completed", handed: String(on.seq) });
		expect(await a.status(on.seq)).toMatchObject({ agent: "helper-in-docs", state: "completed" });
		expect([a, b].flatMap((r) => r.board.entries.filter((e) => e.from === "system"))).toEqual([]);
	});

	it("does not take work back to one who had it, whichever run the brief comes from", async () => {
		const h = host();
		const a = await run(h, ["coordinator", "worker-1"]);
		const b = await run(h, ["tester"]);
		a.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Write the parser" });
		await a.member("worker-1").post({ to: ["tester"], kind: "brief", ref: 1, text: "Test my part" });
		const got = await b.postBy("worker-1");
		for (const who of ["worker-1", "coordinator"])
			await expect(
				b.member("tester").post({ to: [who], kind: "brief", whole: true, ref: got.seq, text: "You do it" }),
			).rejects.toThrow(`Post not sent: @${who} had this work before you, and nobody gets the same work twice`);

		// A board that does not check it does not get past the one it writes to.
		const tester = signerOf("tester", h.env);
		const brief = (tags: string[][]) => {
			const to = publicKeyOf("worker-1", h.env)!;
			const post = { kind: "brief" as const, text: "You do it", to: ["worker-1"], created_at: Date.now() / 1000 };
			const t = postTemplate(
				{ ...post, created_at: Math.floor(post.created_at) },
				() => to,
				() => undefined,
			);
			return letterText({ event: tester.sign({ ...t, tags: [...t.tags, ...tags] }), to: [to] });
		};
		const user = await a.dial("user");
		const hand = (tags: string[][]) => user.ask("board/events", brief(tags));
		await expect(hand([["had", publicKeyOf("worker-1", h.env)!]])).rejects.toThrow("had this work before");
		const past = Math.floor(Date.now() / 1000) - 5;
		await expect(hand([["expiration", String(past)]])).rejects.toThrow(/asks for work by .*, and that time is over/);
		expect(await hand([["expiration", String(past + 65)]])).toMatch(/^Seq: 3\n/);
		expect(a.board.entries.at(-1)).toMatchObject({ from: "tester", due: (past + 65) * 1000 });
	});

	it("is sent by its @name at the start of the text and by the agent's post file, as to a member", async () => {
		const h = host();
		const a = await run(h, ["worker-1", "worker-2"]);
		const b = await run(h, ["tester"]);
		const { entry } = await a.member("worker-1").post({ text: "@worker-2 @tester: look at `@decorator` please" });
		expect(entry.to).toEqual(["worker-2", "tester"]);
		// Only the member is woken here: the other board wakes the other agent.
		expect(entry.wake).toBeUndefined();
		expect(a.board.unreadFor("worker-2")).toEqual([entry.seq]);
		expect((await b.postBy("worker-1")).to).toEqual(["tester"]);

		const user = await a.dial("user");
		await user.writeFile("agents/tester/post", "use only the standard library\n");
		expect(await user.readText("agents/tester/post")).toMatch(/^Seq: 2\n/);
		expect(await b.postBy("user")).toMatchObject({ to: ["tester"], text: "use only the standard library" });
	});

	it("goes to no one that its text only speaks of, and its author is told", async () => {
		const h = host();
		const a = await run(h, ["coordinator", "worker-1", "worker-2"]);
		const b = await run(h, ["tester", "helper"]);
		const worker = a.member("worker-1");
		const first = await worker.post({ text: "The prices are as @tester writes them" });
		expect(first.entry.to).toEqual([]);
		expect(first.note).toBe(
			"@tester is not in this run, and `to` does not name it, so #1 did not go to it. If it is for @tester, post it with that name in `to`.",
		);
		// An agent of the run is asked by a name anywhere, and one outside only by one at the start.
		const both = await worker.post({ text: "@worker-2 — as @tester and @helper said, @coordinator has to ask" });
		expect(both.entry.to).toEqual(["worker-2", "coordinator"]);
		expect(both.note).toMatch(
			/^@tester, @helper are not in this run, and `to` does not name them, so #2 .* one of them, post/,
		);
		// Nor is one that it begins with, when it says itself for whom it is: a coordinator hands on an answer so.
		const told = await worker.post({ to: ["worker-2"], text: "@tester answered: with two decimals. Write them so" });
		expect(told.entry.to).toEqual(["worker-2"]);
		expect(told.note).toMatch(/^@tester is not in this run, and `to` does not name it, so #3 did not go to it\./);
		// A brief is for those that it names in To, and says so itself.
		const brief = a.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Write as @tester does" });
		expect(a.outside.note(brief.seq)).toBeUndefined();
		for (const post of [
			{ to: ["tester"], text: "how would @tester write it?" },
			{ to: ["worker-2"], introduces: "tester", text: "ask @tester how it writes them" },
		])
			expect((await worker.post(post)).note).toBeUndefined();
		const asked = await b.postBy("worker-1");
		await b.member("tester").post({ ref: asked.seq, text: "with two decimals" });
		const answer = await a.postBy("tester");
		const thanks = await worker.post({ ref: answer.seq, text: "thanks, @tester" });
		expect(thanks.entry.to).toEqual(["tester"]);
		expect(thanks.note).toBeUndefined();
		await b.postBy("worker-1", "thanks, @tester");
		expect(b.board.entries.filter((e) => e.from === "worker-1")).toHaveLength(2);
	});

	it("has the agent in the run's files, with the files a member has", async () => {
		const h = host();
		const a = await run(h, ["worker-1"]);
		await run(h, ["tester"], { status: () => "running the tests" });
		const c = await a.dial();
		expect((await c.readdir("agents")).map((d) => d.name)).toEqual(["worker-1", "tester"]);
		expect((await c.readdir("agents/tester")).map((d) => d.name)).toEqual(["card", "signed", "status", "post", "ctl"]);
		expect(await c.readText("agents/tester/card")).toContain(`pubkey=${publicKeyOf("tester", h.env)}`);
		expect(await c.readText("agents/tester/status")).toMatch(/^agent=tester .*activity="running the tests"\n$/);
		await expect(c.ask("agents/tester/ctl", "read")).rejects.toThrow("permission denied: only @tester uses its ctl");
		// The attach name finds it too, as for a member.
		expect((await c.readdir("contacts")).map((d) => d.name)).toEqual(["worker-1", "user", "system", "tester"]);
		// The run's own database lists its members: an agent outside is in the host's registry.
		expect(await c.readText("ndb")).not.toContain("tester");
	});

	it("is known to whois before and after it has posted, and when it has gone", async () => {
		const h = host();
		const a = await run(h, ["worker-1"]);
		const b = await run(h, ["tester"]);
		const me = a.member("worker-1");
		const whois = async () => whoisText("tester", { text: (await me.contact("tester")) ?? "" }, []);
		const key = publicKeyOf("tester", h.env)!;
		expect(await whois()).toMatch(/^@tester is not in this run, but you can write to it as you write to a member/);
		expect(await whois()).toContain(`signed with its key ${key.slice(0, 8)}…`);
		expect(await whois()).toContain("@tester is new to you");
		expect(await whois()).toMatch(/\nagent=tester role=worker state=waiting/);
		expect(a.files.contact("tester")).toContain("outside=yes");

		await b.member("tester").post({ to: ["worker-1"], text: "hello" });
		await a.postBy("tester");
		expect(await (await a.dial()).readText("ndb")).toContain(`agent=tester pubkey=${key}`);
		await b.end();
		expect(await whois()).toMatch(
			/^@tester is an agent of this computer that is in no run now. You can write to it all the same/,
		);
		expect(await whois()).toContain(`signed with its key ${key.slice(0, 8)}…`);
	});

	it("takes no post once its run is ending: it goes to the agent's mailbox, and the author hears it", async () => {
		const h = host();
		const a = await run(h, ["worker-1"]);
		const b = await run(h, ["tester"]);
		b.outside.closing();
		const { entry } = await a.member("worker-1").post({ to: ["tester"], text: "are you there?" });
		expect(await a.postBy("system")).toMatchObject({
			to: ["worker-1"],
			ref: entry.seq,
			text: `@tester is not up now: #${entry.seq} waits in its mailbox until it next joins a run. Do not wait for an answer in this one.`,
		});
		expect(waiting("tester", h.env).map((m) => m.message?.text)).toEqual(["are you there?"]);
		expect(b.board.entries).toEqual([]);
		// What its own agents write in that time still goes out.
		await b.member("tester").post({ to: ["worker-1"], text: "my last words" });
		expect((await a.postBy("tester")).text).toBe("my last words");
	});

	it("takes a post for one that has posted here and gone, and knows no one that never was", async () => {
		const h = host();
		const a = await run(h, ["worker-1", "worker-2"]);
		const b = await run(h, ["tester"]);
		await b.member("tester").post({ to: ["worker-1"], text: "hello" });
		await a.postBy("tester");
		await b.end();
		// Its name alone is enough, as it was while it was up.
		const { entry, note } = await a.member("worker-1").post({ text: "@tester, are you there?" });
		expect(entry.to).toEqual(["tester"]);
		expect(note).toMatch(/^@tester is not up now: #2 waits in its mailbox /);
		expect(waiting("tester", h.env).map((m) => m.message?.text)).toEqual(["@tester, are you there?"]);
		await expect(a.member("worker-1").post({ to: ["helper"], text: "hi" })).rejects.toThrow("Unknown member @helper");
	});

	it("tells the author what the other board refused, and wakes no one with the reason", async () => {
		const h = host();
		const a = await run(h, ["worker-1", "worker-2"]);
		await run(h, ["tester"], { rules: { wake: ["mention"], maxLen: 10 } });
		await a.member("worker-1").post({ to: ["tester"], text: "this is longer than that board allows" });
		const notice = await a.postBy("system");
		expect(notice.text).toMatch(/^#1 did not reach @tester: .* it is 37 characters and the board allows 10/);
		expect(notice.to).toEqual(["worker-1"]);
		// The agent is up: what its board refuses does not go around the board.
		expect(waiting("tester", h.env)).toEqual([]);
	});

	it("carries a refusal to whoever asked, and refuses a post that is too long before it is made", async () => {
		const h = host();
		const a = await run(h, ["worker-1"]);
		const b = await run(h, ["tester"]);
		const asked = await a.member("worker-1").post({ to: ["tester"], text: "test it" });
		const there = await b.postBy("worker-1");
		// The refusal names no one: it goes to the author of what it refuses, here on another board.
		const no = await b.member("tester").post({ kind: "reject", ref: there.seq, text: "test what?" });
		expect(no.entry.to).toEqual(["worker-1"]);
		expect(await a.postBy("tester")).toMatchObject({ kind: "reject", ref: asked.entry.seq, to: ["worker-1"] });

		const long = "x".repeat(OUTSIDE_MAX + 1);
		await expect(a.member("worker-1").post({ to: ["tester"], text: long })).rejects.toThrow(/has at most 32768/);
		await expect(a.member("worker-1").post({ text: `@tester ${long}` })).rejects.toThrow(/has at most 32768/);
		expect((await a.member("worker-1").post({ text: long })).entry.to).toEqual([]);
	});

	it("keeps a brief and the system's notices in the run, whoever their text names", async () => {
		const h = host();
		const a = await run(h, ["coordinator", "worker-1"]);
		const b = await run(h, ["tester"]);
		a.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "when it works, ask @tester to look" });
		a.board.postSync("system", { kind: "system", text: "@worker-1 and @tester are slow" });
		await nextTurns();
		expect(a.board.entries.map((e) => e.to)).toEqual([["worker-1"], ["worker-1"]]);
		expect(b.board.entries).toEqual([]);
	});

	it("goes on the user's word only where the run takes the user's own posts", async () => {
		const h = host();
		const a = await run(h, ["worker-1"]);
		await run(h, ["tester"], { userPosts: false });
		await (await a.dial("user")).writeFile("agents/tester/post", "hi");
		expect((await a.postBy("system")).text).toBe(
			"#1 did not reach @tester: permission denied: through the coordinator",
		);
	});
});

describe("a letter handed to a board", () => {
	/** A post signed by `signer`, as a letter for the tester of `b`. */
	const letter = (h: Host, signer: Signer, text = "hi", over: { kind?: "message" | "alert"; at?: number } = {}) => ({
		event: signer.sign(
			postTemplate(
				{ kind: over.kind ?? "message", text, to: [], created_at: over.at ?? Math.floor(Date.now() / 1000) },
				() => undefined,
				() => undefined,
			),
		),
		to: [publicKeyOf("tester", h.env)!],
	});

	it("is taken once, from a known agent alone, and only through the user's own key", async () => {
		const h = host();
		const a = await run(h, ["worker-1"]);
		const b = await run(h, ["tester"]);
		const user = signerOf("user", h.env);
		const mine = letter(h, signerOf("worker-1", h.env));
		// A connection that proved nothing reads the board's events, and hands over nothing.
		await expect((await b.dial()).ask("board/events", letterText(mine))).rejects.toThrow(/permission denied/);
		await expect((await b.dial("tester")).ask("board/events", letterText(mine))).rejects.toThrow(/permission denied/);
		expect(await handOver(b.addr, mine, user)).toBe("Seq: 1\n");
		expect(await handOver(b.addr, mine, user)).toBe("Seq: 1\n");
		expect(b.board.entries).toHaveLength(1);
		// So is a post of that run's own that comes back to it, whoever it comes for.
		const { entry: own } = await b.member("tester").post({ text: "done" });
		expect(await handOver(b.addr, { event: eventOf(own)!, to: [user.pubkey] }, user)).toBe("Seq: 2\n");
		expect(b.board.entries).toHaveLength(2);

		await expect(handOver(b.addr, letter(h, Signer.generate()), user)).rejects.toThrow(
			"knows no agent with the post's key",
		);
		const forged = letter(h, Signer.generate());
		forged.event.pubkey = publicKeyOf("worker-1", h.env)!;
		await expect(handOver(b.addr, forged, user)).rejects.toThrow(/signature does not check/);
		const changed = letter(h, signerOf("worker-1", h.env), "one");
		changed.event.content = "two";
		await expect(handOver(b.addr, changed, user)).rejects.toThrow(/signature does not check/);
		// Nor can another process make a member of that run say something there, unless it is in the run it says too.
		for (const replyTo of [undefined, a.addr, b.addr, "unix!/nowhere/swarm"])
			await expect(
				handOver(b.addr, { ...letter(h, signerOf("tester", h.env)), ...(replyTo ? { replyTo } : {}) }, user),
			).rejects.toThrow("tester is a member of that run: it posts there itself");
		const lost = {
			...mine,
			to: [publicKeyOf("worker-1", h.env)!],
			event: letter(h, signerOf("worker-1", h.env), "x").event,
		};
		await expect(handOver(b.addr, lost, user)).rejects.toThrow("the post is for no one in that run");
		expect(b.board.entries).toHaveLength(2);
		await a.end();
	});

	it("is refused when its post is not one that goes from board to board", () => {
		const h = host();
		const s = Signer.generate();
		const to = [s.pubkey];
		const bad = (l: ReturnType<typeof letter>) => () => parseLetter(letterText({ ...l, to }));
		expect(parseLetter(letterText({ ...letter(h, s), to, replyTo: "unix!/tmp/x", from: "worker-1" }))).toMatchObject({
			to,
			replyTo: "unix!/tmp/x",
			from: "worker-1",
		});
		expect(bad(letter(h, s, "x", { kind: "alert" }))).toThrow("a post of kind alert stays on its own board");
		expect(bad(letter(h, s, "x", { at: Math.floor(Date.now() / 1000) - 700 }))).toThrow(/more than 10 minutes/);
		expect(bad(letter(h, s, "\u001b[2J"))).toThrow(/control characters/);
		expect(bad(letter(h, s, "x".repeat(OUTSIDE_MAX + 1)))).toThrow(/over 32768 characters/);
		expect(bad(letter(h, s, " \n"))).toThrow("the post has no text");
		expect(() => parseLetter("To: abc\n\n{}")).toThrow(/a letter is/);
		expect(() => parseLetter(letterText({ ...letter(h, s), to: ["abc"] }))).toThrow(/public keys/);
		expect(() => parseLetter(letterText({ ...letter(h, s), to: [] }))).toThrow(/public keys/);
	});

	it("leaves the board's events readable while it takes letters", async () => {
		const h = host();
		const a = await run(h, ["worker-1"]);
		const b = await run(h, ["tester"]);
		const c = await b.dial();
		const read = c.walk("board/events").then(async (fid) => {
			await c.open(fid, 0);
			return Buffer.from(await c.read(fid, 0)).toString();
		});
		await a.member("worker-1").post({ to: ["tester"], text: "one" });
		expect(JSON.parse(await read)).toMatchObject({ content: "one", pubkey: publicKeyOf("worker-1", h.env) });
		const post = parseEntry(await c.readText("board/1"));
		expect([post.from, post.to, post.nostr?.pubkey]).toEqual(["worker-1", ["tester"], publicKeyOf("worker-1", h.env)]);
		expect(attrValue(parseNdb(await c.readText("contacts/worker-1"))[0]!, "outside")).toBe("yes");
	});
});

describe("two runs with an agent of one name", () => {
	it("each keep it as their own member", async () => {
		const h = host();
		const a = await run(h, ["worker-1", "worker-2"]);
		const b = await run(h, ["worker-1", "tester"]);
		await a.member("worker-2").post({ to: ["worker-1"], text: "for the one here" });
		await nextTurns();
		expect(b.board.entries).toEqual([]);
		expect(a.outside.names()).toEqual(["tester"]);
		// The same agent, in both runs at once: its post from the other run is not made here in its name.
		await a.member("worker-1").post({ to: ["tester"], text: "hi" });
		await until(() => b.board.entries.length);
		expect(b.board.entries[0]!.from).toMatch(/^worker-1-in-swarmfs-/);
		expect(b.board.roster).toEqual(["worker-1", "tester"]);
	});
});

describe("the name of what a member writes from another of its runs", () => {
	it("has that run's project in it, and is an agent's name", () => {
		const name = (id: string, folder?: string, n?: number) =>
			twinName({ id, run: "fix-the-build-20270101", ...(folder ? { folder } : {}) }, n);
		expect(name("coordinator", "/home/ana/shop")).toBe("coordinator-in-shop");
		expect(name("ana", "/home/ana/Preços & Ofertas/")).toBe("ana-in-precos-ofertas");
		expect(name("ana", "/home/ana/shop", 2)).toBe("ana-in-shop-2");
		// Without a folder, the run's.
		expect(name("ana")).toBe("ana-in-fix-the-build-20");
		expect(name("ana", "/")).toBe("ana-in-fix-the-build-20");
		const long = `a${"b".repeat(31)}`;
		expect(name(long, "/srv/a-project-with-a-long-name")).toBe(`a${"b".repeat(11)}-in-a-project-with-a`);
		expect(name(long, "/srv/a-project-with-a-long-name", 12)).toBe(`a${"b".repeat(11)}-in-a-project-wit-12`);
		for (const id of ["a", "ab-cd", long])
			for (const folder of [
				"/",
				"/srv/x",
				"/srv/--",
				"/srv/日本",
				"/srv/an-old-project-20",
				"/srv/a b c d e f g h i j k",
			])
				for (const n of [1, 2, 99]) {
					const got = name(id, folder, n);
					expect([got, isAgentId(got), got.length <= 32]).toEqual([got, true, true]);
				}
	});
});

describe("a member that writes from one of its runs to another", () => {
	/** The coordinator in the runs of two projects, each with an agent of its own. */
	const two = async () => {
		const h = host();
		const site = await run(h, ["coordinator", "ana"], { project: "/home/bia/site" });
		const shop = await run(h, ["coordinator", "leo"], { project: "/home/bia/shop" });
		const notices = () => [site, shop].flatMap((r) => r.board.entries.filter((e) => e.from === "system"));
		return { h, site, shop, notices };
	};
	const as = (r: Run, draft: Parameters<Run["board"]["postSync"]>[1]) => r.board.postSync("coordinator", draft);

	it("has a second name there, and the answers to that name come back to it", async () => {
		const { h, site, shop, notices } = await two();
		const asked = as(shop, { to: ["ana"], text: "What does a kilo cost?" });
		const got = await site.postBy("coordinator-in-shop");
		expect(got).toMatchObject({ to: ["ana"], text: "What does a kilo cost?" });
		expect(got.nostr?.pubkey).toBe(publicKeyOf("coordinator", h.env));
		// It is for ana. The coordinator there neither wrote it nor has it.
		expect([site.board.unreadFor("ana"), site.board.unreadFor("coordinator")]).toEqual([[got.seq], []]);
		// By the name alone, or by the post that it answers.
		await site.member("ana").post({ text: "@coordinator-in-shop R$ 4.50" });
		const back = await shop.postBy("ana");
		expect(back).toMatchObject({ to: ["coordinator"], text: "@coordinator-in-shop R$ 4.50" });
		expect(shop.board.unreadFor("coordinator")).toEqual([back.seq]);
		await site.member("ana").post({ ref: got.seq, text: "since today" });
		expect(await shop.postBy("ana", "since today")).toMatchObject({ to: ["coordinator"], ref: asked.seq });
		// The name here is still that of the one here.
		const { entry } = await site.member("ana").post({ to: ["coordinator"], text: "I told the shop" });
		expect([entry.to, site.board.unreadFor("coordinator")]).toEqual([["coordinator"], [entry.seq]]);
		await nextTurns();
		expect(shop.board.entries.map((e) => e.from)).toEqual(["coordinator", "ana", "ana"]);
		expect(notices()).toEqual([]);
	});

	it("writes to itself so, and gives work there and gets it", async () => {
		const { site, shop, notices } = await two();
		as(shop, { to: ["ana"], kind: "brief", text: "List the prices" });
		const task = await site.postBy("coordinator-in-shop");
		expect(await site.status(task.seq)).toMatchObject({ agent: "ana", from: "coordinator-in-shop" });
		await site.member("ana").post({ kind: "result", ref: task.seq, text: "Here they are" });
		await shop.postBy("ana");
		expect(await shop.status(1)).toMatchObject({ agent: "ana", state: "completed" });
		// From then on, the two processes of the one agent know a name for each other.
		as(site, { to: ["coordinator-in-shop"], text: "Ana has the prices" });
		expect(await shop.postBy("coordinator-in-site")).toMatchObject({ to: ["coordinator"] });
		as(shop, { text: "@coordinator-in-site thanks" });
		expect(await site.postBy("coordinator-in-shop", "@coordinator-in-site thanks")).toMatchObject({
			to: ["coordinator"],
		});
		// A brief to the one there asks nothing of the one here, for all that its text names it.
		const text = "Check them. @coordinator has the old ones";
		const { entry } = await site.member("ana").post({ to: ["coordinator-in-shop"], kind: "brief", text });
		expect(entry).toMatchObject({ to: ["coordinator-in-shop", "coordinator"], told: ["coordinator"] });
		expect(site.files.unfinished().map((t) => [t.n, t.id])).toEqual([[entry.seq, "coordinator-in-shop"]]);
		expect(notices()).toEqual([]);
	});

	it("is the same agent to those who look its name up, and to itself", async () => {
		const { h, site, shop } = await two();
		// The name is for one of its runs, whatever others it is in.
		await run(h, ["coordinator"], { project: "/home/bia/docs" });
		as(shop, { to: ["ana"], text: "hi" });
		await site.postBy("coordinator-in-shop");
		const contact = () => site.files.contact("coordinator-in-shop") ?? "";
		expect(contact()).toContain("outside=yes same=coordinator folder=/home/bia/shop\n");
		expect(attrValue(parseNdb(contact())[0]!, "pubkey")).toBe(publicKeyOf("coordinator", h.env));
		const whois = (self?: string) => whoisText("coordinator-in-shop", { text: contact() }, [], [], [], self);
		const same = (who: string, is: string, its: string) =>
			`@coordinator-in-shop is ${who}, in another run that ${is} in at the same time, in the project /home/bia/shop. That is the name here for what comes from there. A process of ${its} does the work there, and does not see this board. To write to it, name it in \`to\` of a post: it is woken there to read it, and its answer comes to this board.`;
		expect(whois("ana").split("\n\n")[0]).toBe(same("@coordinator itself", "it is", "its own"));
		expect(whois("coordinator").split("\n\n")[0]).toBe(same("you", "you are", "yours"));
		expect(whois("coordinator")).not.toMatch(/contacts/);
		expect(await site.outside.status("coordinator-in-shop")).toMatch(/^agent=coordinator-in-shop role=coordinator /);
		// It is one contact, by the name that it has wherever it is.
		const c = await site.dial("ana");
		const keys = parseNdb(await c.readText("ndb")).map((e) => [attrValue(e, "agent")!, attrValue(e, "pubkey")!]);
		expect(keys.map(([name]) => name)).toContain("coordinator-in-shop");
		meetTeam("ana", "one", keys as [string, string][], h.env);
		meetTeam("coordinator", "one", keys as [string, string][], h.env);
		expect(loadContacts("ana", h.env).map((x) => x.name)).toEqual(["coordinator", "user", "system"]);
		expect(loadContacts("coordinator", h.env).map((x) => x.name)).toEqual(["ana", "user", "system"]);
	});

	it("has the name for the next run in that project too, and no one else's", async () => {
		const { h, site, shop } = await two();
		makeHome("coordinator-in-docs", h.env);
		makeKey("coordinator-in-docs", h.env);
		const says = async (r: Run, text: string) => {
			as(r, { to: ["ana"], text });
			return (await until(() => site.board.entries.find((e) => e.text === text))).from;
		};
		expect(await says(shop, "one")).toBe("coordinator-in-shop");
		const beside = await run(h, ["coordinator"], { project: "/srv/shop" });
		expect(await says(beside, "two")).toBe("coordinator-in-shop-2");
		// An agent of this computer has that name.
		const docs = await run(h, ["coordinator"], { project: "/home/bia/docs" });
		expect(await says(docs, "three")).toBe("coordinator-in-docs-2");
		// So has one of another computer.
		const card = memberCard({ id: "x", role: "worker", brief: "" }, { version: "0.1.0", addr: site.addr });
		await h.registry.publish("lab", [{ id: "coordinator-in-blog", card: { ...card, pubkey: "b".repeat(64) } }]);
		const blog = await run(h, ["coordinator"], { project: "/home/bia/blog" });
		expect(await says(blog, "a word")).toBe("coordinator-in-blog-2");
		// Two runs at once in one project are two, and a name is not given to another while its run is up.
		const again = await run(h, ["coordinator"], { project: "/home/bia/shop" });
		expect(await says(again, "four")).toBe("coordinator-in-shop-3");
		await shop.end();
		const next = await run(h, ["coordinator"], { project: "/home/bia/shop" });
		expect(await says(next, "five")).toBe("coordinator-in-shop");
		await site.member("ana").post({ text: "@coordinator-in-shop welcome back" });
		expect(await next.postBy("ana")).toMatchObject({ to: ["coordinator"] });
	});

	it("has what is posted to that name in its mailbox once its run is over, if it has one", async () => {
		const h = host();
		const blog = await run(h, ["coordinator", "ana", "vera"], { project: "/home/bia/blog" });
		const docs = await run(h, ["coordinator", "ana"], { project: "/home/bia/docs" });
		await docs.member("ana").post({ to: ["vera"], text: "may I use your photo?" });
		expect((await blog.postBy("ana-in-docs")).to).toEqual(["vera"]);
		as(docs, { to: ["vera"], text: "hi" });
		await blog.postBy("coordinator-in-docs");
		const names = () => [...blog.outside.secondNames()];
		expect(names()).toEqual([
			["ana-in-docs", true],
			["coordinator-in-docs", true],
		]);
		await docs.end();
		expect(names()).toEqual([["ana-in-docs", false]]);
		const whois = (name: string) => whoisText(name, { text: blog.files.contact(name) ?? "" }, []).split("\n\n")[0];
		const over = (member: string, then: string) =>
			`@${member}-in-docs is @${member} itself, as it wrote here from another run that it was in. That run is over. ${then}`;
		const contact = blog.files.contact("ana-in-docs")!;
		expect(contact).toContain("outside=yes same=ana mailbox=yes\n");
		expect(attrValue(parseNdb(contact)[0]!, "pubkey")).toBe(publicKeyOf("ana", h.env));
		expect(whois("ana-in-docs")).toBe(
			over(
				"ana",
				"What you post to it waits in its mailbox until it next joins a run, and no answer comes before that.",
			),
		);
		// A coordinator is its run's, and has no mailbox.
		expect(whois("coordinator-in-docs")).toBe(over("coordinator", "A post does not reach it any more."));
		const vera = blog.member("vera");
		const { note } = await vera.post({ text: "@ana-in-docs you may" });
		expect(note).toMatch(/^@ana-in-docs is not up now: #3 waits in its mailbox/);
		expect(waiting("ana", h.env)).toHaveLength(1);
		await vera.post({ text: "@coordinator-in-docs hi" });
		expect((await blog.postBy("system")).text).toBe("#4 did not reach @coordinator-in-docs: it is not up now");
	});
});

describe("an agent in the runs of several projects", () => {
	/** worker-1 in two runs, each of a project, and a third run that it is not in. */
	const three = async (project?: string) => {
		const h = host();
		const site = await run(h, ["worker-1", "helper"], { project: "/home/ana/site" });
		const docs = await run(h, ["worker-1", "friend"], { project: "/home/ana/docs" });
		const c = await run(h, ["tester", "other"], project ? { project } : {});
		/** Which of the two has what, by the texts on their boards that came from the third. */
		const have = () =>
			[site, docs].map((r) =>
				r.board.entries.filter((e) => e.nostr && [...c.board.roster, "user"].includes(e.from)).map((e) => e.text),
			);
		const both = async (n: number) => {
			await until(() => have().flat().length >= n, `${n} posts on the two boards`);
			return have();
		};
		return { h, site, docs, c, both };
	};

	it("has the answer to what it asked on the board that it asked from", async () => {
		const { site, docs, c, both } = await three();
		for (const [r, text] of [
			[docs, "does the parser pass?"],
			[site, "is the page up?"],
		] as const)
			await r.member("worker-1").post({ to: ["tester"], text });
		const asked = [await c.postBy("worker-1", "does the parser pass?"), await c.postBy("worker-1", "is the page up?")];
		const tester = c.member("tester");
		const { entry: passes } = await tester.post({ to: ["worker-1"], ref: asked[0]!.seq, text: "it passes" });
		await tester.post({ to: ["worker-1"], ref: asked[1]!.seq, text: "it is up" });
		// So has what goes on with it under a post that stayed on this board.
		const { entry: aside } = await c
			.member("other")
			.post({ to: ["tester"], ref: passes.seq, text: "on both machines?" });
		await tester.post({ to: ["worker-1"], ref: aside.seq, text: "on both" });
		// And what goes on with what another agent of one of its runs wrote, wherever this one was last written to.
		await tester.post({ to: ["worker-1"], ref: asked[1]!.seq, text: "still up" });
		await docs.member("friend").post({ to: ["tester"], text: "who mends the parser?" });
		const who = await c.postBy("friend");
		await tester.post({ to: ["worker-1"], ref: who.seq, text: "please mend it" });
		expect(await both(5)).toEqual([
			["it is up", "still up"],
			["it passes", "on both", "please mend it"],
		]);
		// Nobody is told which run it was: the thread says so.
		expect(c.board.entries.filter((e) => e.from === "system")).toEqual([]);
	});

	it("has a post that answers none where it and the author last wrote, or else anyone there", async () => {
		const { site, docs, c, both } = await three();
		await docs.member("worker-1").post({ to: ["tester"], text: "hello from docs" });
		await c.postBy("worker-1", "hello from docs");
		await site.member("worker-1").post({ to: ["other"], text: "hello from site" });
		await c.postBy("worker-1", "hello from site");
		const [tester, other] = [c.member("tester"), c.member("other")];
		await tester.post({ to: ["worker-1"], text: "to docs" });
		await other.post({ to: ["worker-1"], text: "to site" });
		await tester.post({ to: ["worker-1"], text: "to docs again" });
		expect(await both(3)).toEqual([["to site"], ["to docs", "to docs again"]]);
		// The user has not written to it: theirs goes where anyone here last did.
		c.board.postSync("user", { to: ["worker-1"], text: "from the user" });
		expect(await both(4)).toEqual([["to site"], ["to docs", "to docs again", "from the user"]]);
	});

	it("has a first post in its run of the author's project, or in the first that is up, and the author is told which", async () => {
		const here = await three("/home/ana/docs");
		const { note } = await here.c.member("tester").post({ to: ["worker-1"], text: "hi" });
		expect(note).toBe("@worker-1 is in 2 runs now: #1 is for the one in /home/ana/docs.");
		expect(await here.both(1)).toEqual([[], ["hi"]]);
		// It is said once.
		expect((await here.c.member("tester").post({ to: ["worker-1"], text: "hi again" })).note).toBeUndefined();
		expect(await here.both(2)).toEqual([[], ["hi", "hi again"]]);

		const elsewhere = await three("/home/ana/other");
		const first = await elsewhere.c.member("tester").post({ to: ["worker-1", "friend"], text: "hi" });
		expect(first.note).toBe("@worker-1 is in 2 runs now: #1 is for the one in /home/ana/site.");
		await until(() => elsewhere.docs.board.entries.length);
		// Each board has it once, for its own.
		expect([elsewhere.site, elsewhere.docs].map((r) => r.board.entries.map((e) => e.to))).toEqual([
			[["worker-1"]],
			[["friend"]],
		]);
	});

	it("has a post in another run once the one that it is for has ended", async () => {
		const { docs, c, both } = await three();
		await docs.member("worker-1").post({ to: ["tester"], text: "does the parser pass?" });
		const asked = await c.postBy("worker-1");
		await docs.end();
		await c.member("tester").post({ to: ["worker-1"], ref: asked.seq, text: "it passes" });
		expect(await both(1)).toEqual([["it passes"], []]);
	});

	it("has a post in another run when the one that it is for is over before it comes, or else in its mailbox", async () => {
		const { h, site, docs, c, both } = await three();
		const tester = c.member("tester");
		const said = () => c.board.entries.filter((e) => e.from === "system");
		// The registry still has that run, which takes no more posts.
		site.outside.closing();
		const { entry, note } = await tester.post({ to: ["worker-1", "helper"], text: "hi" });
		expect(note).toBe("@worker-1 is in 2 runs now: #1 is for the one in /home/ana/site.");
		expect(await both(1)).toEqual([[], ["hi"]]);
		expect(docs.board.entries[0]!.to).toEqual(["worker-1"]);
		const [moved, left] = await until(() => (said().length > 1 ? said() : undefined));
		expect(moved).toMatchObject({
			to: ["tester"],
			wake: [],
			text: `The run that #${entry.seq} was for has ended. @worker-1 has it in the one in /home/ana/docs.`,
		});
		expect(c.board.unreadFor("tester")).toEqual([left!.seq]);
		expect(left!.text).toMatch(/^@helper is not up now: #1 waits in its mailbox/);
		expect([waiting("worker-1", h.env).length, waiting("helper", h.env).length]).toEqual([0, 1]);
		// What goes on with it goes there at once, and its author is told of nothing that it was not told of before.
		await docs.member("worker-1").post({ ref: 1, text: "hello" });
		const back = await c.postBy("worker-1");
		await tester.post({ ref: back.seq, text: "good" });
		await tester.post({ to: ["worker-1"], text: "and you?" });
		expect(await both(3)).toEqual([[], ["hi", "good", "and you?"]]);
		expect(said()).toHaveLength(2);
		// Neither of its runs takes it.
		docs.outside.closing();
		await tester.post({ to: ["worker-1"], text: "bye" });
		await until(() => waiting("worker-1", h.env).length);
		await until(() => said().length > 2);
		expect(said()[2]!.text).toMatch(/^@worker-1 is not up now: #\d+ waits in its mailbox/);
		// A brief is no letter: it is for now.
		const brief = await tester.post({ to: ["worker-1"], kind: "brief", text: "Do it" });
		await until(() => said().length > 3);
		expect(said()[3]!.text).toBe(`#${brief.entry.seq} did not reach @worker-1: its run is ending`);
		expect(waiting("worker-1", h.env)).toHaveLength(1);
	});

	it.each(["tester", "user"])(
		"has a post of %s's in another run that had it already, for someone else",
		async (author) => {
			const h = host();
			const site = await run(h, ["ana"], { project: "/home/bia/site" });
			const rules = { wake: ["mention" as const], minPostGapS: 60 };
			const shop = await run(h, ["ana", "leo"], { project: "/home/bia/shop", rules });
			const c = await run(h, ["tester", "vera"]);
			site.outside.closing();
			const draft = { to: ["leo", "ana"], text: "who can?" };
			const entry =
				author === "user"
					? c.board.postSync(author, draft)
					: (await c.member(author).post({ ...draft, introduces: "vera" })).entry;
			await until(() => shop.board.entries.length > 1);
			const introduced = author === "user" ? undefined : "vera";
			expect(shop.board.entries.map((e) => [e.from, e.to, e.introduces])).toEqual([
				[author, ["leo"], introduced],
				[author, ["ana"], introduced],
			]);
			expect([shop.board.unreadFor("leo"), shop.board.unreadFor("ana")]).toEqual([[1], [2]]);
			expect(c.outside.mayAnswer(entry.seq)).toEqual(["leo", "ana"]);
			if (author === "user") return;
			await shop.member("ana").post({ ref: 2, text: "I can" });
			expect((await c.postBy("ana")).ref).toBe(entry.seq);
		},
	);

	it("may still answer a post while the run that has it is up", async () => {
		const { site, docs, c, both } = await three();
		const tester = c.member("tester");
		const { entry } = await tester.post({ to: ["worker-1", "friend", "other"], text: "who can?" });
		await both(1);
		await until(() => docs.board.entries.length);
		expect(c.outside.mayAnswer(entry.seq)).toEqual(["worker-1", "friend"]);
		expect(c.outside.mayAnswer(99)).toEqual([]);
		const over = () => ["worker-1", "friend", "other"].filter((id) => c.outside.isOver(entry.seq, id));
		c.outside.look();
		expect(over()).toEqual([]);
		const told = (text: string) =>
			until(() => c.board.entries.some((e) => e.from === "system" && e.text.includes(text)), text);
		// A run takes the next post once it has said that it has the one before.
		await tester.post({ to: ["friend"], text: "can you?" });
		await both(3);
		await docs.end();
		expect(c.outside.mayAnswer(entry.seq)).toEqual(["worker-1"]);
		expect(over()).toEqual([]);
		c.outside.look();
		expect(over()).toEqual(["friend"]);
		site.outside.closing();
		const late = await tester.post({ to: ["worker-1"], text: "and now?" });
		await told(`#${late.entry.seq} waits in its mailbox`);
		expect(c.outside.mayAnswer(late.entry.seq)).toEqual([]);
		c.outside.look();
		expect(c.outside.isOver(late.entry.seq, "worker-1")).toBe(false);
		const brief = await tester.post({ to: ["worker-1"], kind: "brief", text: "Do it" });
		await told(`#${brief.entry.seq} did not reach`);
		expect(c.outside.mayAnswer(brief.entry.seq)).toEqual([]);
		// What it had before that run took no more may still have its answer.
		expect(c.outside.mayAnswer(entry.seq)).toEqual(["worker-1"]);
		await site.end();
		expect(c.outside.mayAnswer(entry.seq)).toEqual([]);
		c.outside.look();
		expect([over(), c.outside.isOver(late.entry.seq, "worker-1")]).toEqual([["worker-1", "friend"], false]);
	});

	it("has the user's posts where the user said, except an answer", async () => {
		const { site, docs, c, both } = await three("/home/ana/site");
		c.outside.choose("worker-1", docs.addr);
		const user = (draft: { text: string; ref?: number }) => c.board.postSync("user", { to: ["worker-1"], ...draft });
		user({ text: "one" });
		await site.member("worker-1").post({ to: ["tester"], text: "a question" });
		const asked = await c.postBy("worker-1");
		user({ text: "two" });
		user({ text: "an answer", ref: asked.seq });
		// What the user said is for theirs alone.
		await c.member("tester").post({ to: ["worker-1"], text: "three" });
		expect(await both(4)).toEqual([
			["an answer", "three"],
			["one", "two"],
		]);
		await docs.end();
		user({ text: "four" });
		expect((await both(5))[0]).toEqual(["an answer", "three", "four"]);
	});

	it("is one agent to those who ask about it, who are told its projects", async () => {
		const { h, docs, c } = await three("/home/ana/docs");
		expect(c.outside.list().map((a) => [a.id, a.folder])).toEqual([
			["worker-1", "/home/ana/docs"],
			["helper", "/home/ana/site"],
			["friend", "/home/ana/docs"],
		]);
		expect(c.outside.names()).toEqual(["worker-1", "helper", "friend"]);
		expect(c.outside.folders("worker-1")).toEqual(["/home/ana/docs", "/home/ana/site"]);
		const whois = async (id: string) =>
			whoisText(id, { text: (await c.member("tester").contact(id)) ?? "" }, []).split("\n\n")[0];
		expect(await whois("worker-1")).toMatch(
			/Its answer comes to this board\. It is in 2 projects now: \/home\/ana\/docs, \/home\/ana\/site\. What you answer with `ref` goes to the run that wrote it\. Anything else goes to the run you last wrote to, or else to the one in \/home\/ana\/docs\.$/,
		);
		expect(await whois("helper")).toMatch(/ It is in the project \/home\/ana\/site now\.$/);
		expect(c.files.contact("worker-1")).toContain("outside=yes folder=/home/ana/docs folder=/home/ana/site\n");
		expect(c.outside.nameOf(publicKeyOf("worker-1", h.env)!)).toBe("worker-1");
		await docs.end();
		expect(c.outside.folders("worker-1")).toEqual(["/home/ana/site"]);
		expect(c.outside.folders("nobody")).toEqual([]);
	});
});

describe("the wait for a post from outside", () => {
	it("is answered by the letter itself, as by a post made there", async () => {
		const h = host();
		const a = await run(h, ["worker-1"]);
		const b = await run(h, ["tester"]);
		const inbox = (await b.dial("tester")).readText("inbox");
		await nextTurns();
		await a.member("worker-1").post({ to: ["tester"], text: "wake up" });
		expect(await inbox).toMatch(/From: worker-1\nTo: tester\nKind: message\n\nwake up\n$/);
		await until(() => b.board.entries.length === 1);
	});
});
