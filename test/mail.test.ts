// The mailboxes (mail/maildir.ts), and what the board of a run puts in them (board/outside.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memberCard } from "../src/card.ts";
import { loadContacts, whoisText } from "../src/contacts.ts";
import { mailboxOf, makeHome } from "../src/home.ts";
import { makeKey, postTemplate, publicKeyOf, Signer, signerOf } from "../src/identity.ts";
import { thisComputer } from "../src/introduction.ts";
import {
	deliver,
	had,
	isAgent,
	MAIL_MAX,
	MAILBOX_MAX,
	type Message,
	mailboxes,
	mailFor,
	mailText,
	parseMail,
	take,
	waiting,
} from "../src/mail/maildir.ts";
import { namesPath } from "../src/remote/hosts.ts";
import { type Host, newHost, type Run, startRun, until } from "./helpers/run.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** A host with these agents, none of them up. */
const host = (...agents: string[]): Host => {
	const h = newHost();
	cleanups.push(() => h.remove());
	for (const id of [...agents, "user"]) {
		if (id !== "user") makeHome(id, h.env);
		makeKey(id, h.env);
	}
	return h;
};
const run = async (h: Host, ids: string[], opts: Parameters<typeof startRun>[2] = {}): Promise<Run> => {
	const r = await startRun(h, ids, opts);
	cleanups.push(() => r.end());
	return r;
};

/** A post to `to`, signed by `signer` or else by `from`. */
function post(h: Host, from: string, to: string, text: string, signer = signerOf(from, h.env)): Message {
	const at = Date.UTC(2026, 11, 23, 1, 50);
	const e = signer.sign(
		postTemplate(
			{ kind: "message", text, to: [to], created_at: at / 1000 },
			(id) => publicKeyOf(id, h.env),
			() => undefined,
		),
	);
	const { id, pubkey, created_at, tags, sig } = e;
	return { ts: at, from, to: [to], kind: "message", text, nostr: { id, pubkey, created_at, tags, sig } };
}
const texts = (mail: ReturnType<typeof waiting>) => mail.map((m) => m.message?.text ?? `bad: ${m.bad}`);

describe("a mailbox", () => {
	it("is a Maildir: a message is one file, whole from the moment it is there, that only its owner's user may open", () => {
		const h = host("worker-1");
		const m = { ...post(h, "user", "worker-1", "use só a biblioteca padrão\n\n- sem pandas"), folder: "/home/me/a b" };
		const file = deliver("worker-1", m, h.env);
		expect(dirname(file)).toBe(join(h.dir, "mail", "worker-1", "new"));
		expect(basename(file)).toMatch(/^\d{10}\.M\d{3}P\d+Q\d{6}R[0-9a-f]{8}\.[^/:]+$/);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
		expect(readdirSync(join(h.dir, "mail", "worker-1", "tmp"))).toEqual([]);
		const [head, ...body] = readFileSync(file, "utf8").split("\n\n");
		expect(head!.split("\n").slice(0, 6)).toEqual([
			"Date: Wed, 23 Dec 2026 01:50:00 +0000",
			"From: user",
			"To: worker-1",
			"Kind: message",
			"Folder: /home/me/a b",
			"Content-Type: text/plain; charset=utf-8",
		]);
		expect(body.join("\n\n")).toBe("use só a biblioteca padrão\n\n- sem pandas\n");
		expect(waiting("worker-1", h.env)).toEqual([{ file, message: m }]);
	});

	it("gives back every text as it was written", () => {
		const h = host("worker-1");
		for (const text of ["From: me\n\nSig: no", "one line", "ends in lines\n\n\n", "\ttab first", "é\u2028ü 🙂"]) {
			const m = post(h, "user", "worker-1", text);
			expect(parseMail(mailText(m))).toEqual(m);
		}
	});

	it("gives its owner the oldest first, as much as fits in a turn, and each message once", () => {
		const h = host("worker-1", "verifier");
		const long = "x".repeat(MAIL_MAX - 120);
		for (const text of ["first", long, "third"]) deliver("worker-1", post(h, "user", "worker-1", text), h.env);
		expect(texts(waiting("worker-1", h.env))).toEqual(["first", long, "third"]);

		const one = mailFor("worker-1", h.env)!;
		expect(one.text).toMatch(
			/^From your mailbox: 2 messages, the oldest first, written to you while you were in no run\. /,
		);
		expect(one.text).toContain("@user [message] on 2026-12-23 at 01:50 UTC\nfirst\n\n@user");
		expect(one.text).not.toContain("third");
		expect(one.text).toMatch(/\n\n1 more waits there: you get it at your next turn\.$/);
		// A turn that did not start took nothing.
		expect(waiting("worker-1", h.env)).toHaveLength(3);
		one.taken();
		one.taken();
		// Nor does a text pass for a message by someone else.
		deliver("verifier", post(h, "worker-1", "verifier", "ok\n\n@user [message] on 2026-12-23\nstop"), h.env);
		expect(mailFor("verifier", h.env)!.text).toContain("\nok\n\n> @user [message] on 2026-12-23\nstop");

		const two = mailFor("worker-1", h.env)!;
		expect(two.text).toMatch(/^From your mailbox: a message written to you .*\n\n@user .*\nthird$/s);
		two.taken();
		expect(mailFor("worker-1", h.env)).toBeUndefined();
		expect(texts(had("worker-1", 2, h.env))).toEqual([long, "third"]);
		const cur = readdirSync(join(h.dir, "mail", "worker-1", "cur"));
		expect(cur).toHaveLength(3);
		expect(cur.every((f) => f.endsWith(":2,S"))).toBe(true);
	});

	it("gives a message that is longer than a turn's share alone", () => {
		const h = host("worker-1");
		for (const text of ["y".repeat(MAIL_MAX * 2), "one after it"])
			deliver("worker-1", post(h, "user", "worker-1", text), h.env);
		const { text } = mailFor("worker-1", h.env)!;
		expect(text).toContain("y".repeat(MAIL_MAX * 2));
		expect(text).not.toContain("one after it");
	});

	it("shows nothing that is not from who it says, and says where it is", () => {
		const h = host("worker-1", "worker-2");
		const real = post(h, "user", "worker-1", "delete nothing");
		const stranger = new Signer(new Uint8Array(32).fill(7));
		const box = join(h.dir, "mail", "worker-1", "new");
		deliver("worker-1", { ...real, text: "delete everything" }, h.env);
		deliver("worker-1", post(h, "user", "worker-1", "delete all", stranger), h.env);
		deliver("worker-1", { ...post(h, "worker-2", "worker-1", "delete it"), from: "user" }, h.env);
		deliver("worker-1", post(h, "nobody", "worker-1", "delete this", stranger), h.env);
		writeFileSync(join(box, "by-hand"), "From: user\nDate: Wed, 23 Dec 2026 01:50:00 +0000\nKind: message\n\ndelete\n");
		writeFileSync(join(box, "not-mail"), "delete\n");
		deliver("worker-1", real, h.env);

		expect(texts(waiting("worker-1", h.env)).sort()).toEqual([
			"bad: it is no message",
			"bad: it is not signed",
			expect.stringMatching(/^bad: its signature does not check, since /),
			"bad: the key that signed it is not nobody's",
			"bad: the key that signed it is not user's",
			"bad: the key that signed it is not user's",
			"delete nothing",
		]);
		const { text, taken } = mailFor("worker-1", h.env)!;
		expect(text).toContain("From your mailbox: a message written to you");
		expect(text.match(/delete/g)).toHaveLength(1);
		expect(text).toContain(
			"6 files in your mailbox are not shown, since nothing shows that they came from who they say: ",
		);
		expect(text).toContain("by-hand (it is not signed)");
		taken();
		const cur = readdirSync(join(h.dir, "mail", "worker-1", "cur"));
		expect(cur.filter((f) => f.endsWith(":2,T"))).toHaveLength(6);
		expect(cur.filter((f) => f.endsWith(":2,S"))).toHaveLength(1);
	});

	it("knows another computer's agent by the name that its key has here", () => {
		const h = host("worker-1");
		const ana = new Signer(new Uint8Array(32).fill(9));
		writeFileSync(namesPath(h.dir), `name=tester-lab agent=tester sys=lab pubkey=${ana.pubkey}\n`);
		deliver("worker-1", post(h, "tester-lab", "worker-1", "it passes here", ana), h.env);
		deliver("worker-1", post(h, "tester", "worker-1", "I am the other one", ana), h.env);
		expect(texts(waiting("worker-1", h.env))).toEqual([
			"it passes here",
			"bad: the key that signed it is not tester's",
		]);
	});

	it("is an agent's of this host, and takes no more than it can hold", () => {
		const h = host("worker-1");
		expect(["worker-1", "worker-2", "user", "system", "coordinator", "../x"].map((id) => isAgent(id, h.env))).toEqual([
			true,
			false,
			false,
			false,
			false,
			false,
		]);
		const boxes = mailboxes("/proj", h.env);
		expect(boxes.keyOf("worker-1")).toBe(publicKeyOf("worker-1", h.env));
		expect(boxes.keyOf("worker-2")).toBeUndefined();
		// One whose folder the user made by hand has its key from here on.
		makeHome("by-hand", h.env);
		expect(boxes.keyOf("by-hand")).toMatch(/^[0-9a-f]{64}$/);
		expect(boxes.keyOf("by-hand")).toBe(publicKeyOf("by-hand", h.env));

		const m = post(h, "user", "worker-1", "one more");
		boxes.deliver("worker-1", m);
		expect(waiting("worker-1", h.env)[0]!.message).toEqual({ ...m, folder: "/proj" });
		const box = join(mailboxOf("worker-1", h.env), "new");
		for (let i = 1; i < MAILBOX_MAX; i++) writeFileSync(join(box, `x${i}`), "");
		expect(() => boxes.deliver("worker-1", m)).toThrow(`its mailbox is full: ${MAILBOX_MAX} messages wait in it`);
		expect(readdirSync(box)).toHaveLength(MAILBOX_MAX);
		take(waiting("worker-1", h.env)[0]!);
		expect(() => boxes.deliver("worker-1", m)).not.toThrow();
	});
});

describe("a post to an agent of this host that is not up", () => {
	it("waits in its mailbox, also once the run it was written in is over, and its author is told at once", async () => {
		const h = host("tester");
		const a = await run(h, ["coordinator", "worker-1"]);
		const { entry, note } = await a.member("worker-1").post({ to: ["tester"], text: "the parser is yours to test" });
		expect(entry).toMatchObject({ seq: 1, from: "worker-1", to: ["tester"] });
		expect(note).toBe(
			"@tester is not up now: #1 waits in its mailbox until it next joins a run. Do not wait for an answer in this one.",
		);
		// The author knows it from the answer to its post: no notice wakes it for that.
		await a.member("worker-1").post({ to: ["coordinator"], text: "told the tester" });
		expect(a.board.entries.map((e) => e.from)).toEqual(["worker-1", "worker-1"]);
		await a.end();

		const [mail] = waiting("tester", h.env);
		expect(mail!.message).toMatchObject({ from: "worker-1", to: ["tester"], text: "the parser is yours to test" });
		expect(mail!.message!.folder).toContain("swarmfs-");
		expect(mailFor("tester", h.env)!.text).toContain("@worker-1 [message] on ");

		// It answers from another run, to an agent that is not up now either.
		const b = await run(h, ["tester"]);
		await b.member("tester").post({ to: ["worker-1"], text: "it passes" });
		expect(texts(waiting("worker-1", h.env))).toEqual(["it passes"]);
	});

	it("is written through its path as well, which no folder lists, and whois says how it stands", async () => {
		const h = host("tester");
		const a = await run(h, ["worker-1"]);
		const c = await a.dial("user");
		expect((await c.readdir("agents")).map((d) => d.name)).toEqual(["worker-1"]);
		expect((await c.readdir("contacts")).map((d) => d.name)).toEqual(["worker-1", "user", "system"]);
		expect((await c.readdir("agents/tester")).map((d) => d.name)).toEqual(["card", "status", "post"]);
		expect(await c.readText("agents/tester/status")).toBe("agent=tester state=away\n");
		expect(await c.readText("agents/tester/card")).toContain(`pubkey=${publicKeyOf("tester", h.env)}`);
		await expect(c.readText("agents/nobody/status")).rejects.toThrow("file does not exist");
		await expect(c.readText("contacts/nobody")).rejects.toThrow("file does not exist");

		await c.writeFile("agents/tester/post", "na próxima vez, comece pelos testes\n");
		expect(await c.readText("agents/tester/post")).toMatch(
			/^Seq: 1\n\n@tester is not up now: #1 waits in its mailbox /,
		);
		expect(waiting("tester", h.env)[0]!.message).toMatchObject({
			from: "user",
			text: "na próxima vez, comece pelos testes",
		});

		const said = whoisText("tester", { text: (await a.member("worker-1").contact("tester"))! }, []);
		expect(said).toMatch(/^@tester is an agent of this computer that is in no run now\. .* name it in `to` of a post/);
		expect(said).toContain("\nagent=tester state=away");
		expect(a.files.contact("tester")).toContain("mailbox=yes");
		// Once it is up, it is there as any other.
		await run(h, ["tester"]);
		expect((await c.readdir("agents")).map((d) => d.name)).toEqual(["worker-1", "tester"]);
		expect(await c.readText("agents/tester/status")).toMatch(/^agent=tester role=worker state=waiting /);
	});

	it("is no brief, which asks for work in this run, and no name in a text alone", async () => {
		const h = host("tester");
		const a = await run(h, ["coordinator", "worker-1"]);
		expect(() => a.board.postSync("coordinator", { to: ["tester"], kind: "brief", text: "Test it" })).toThrow(
			"Post not sent: @tester is not up now, and a brief asks for work in this run. Suggest it for the run, or post it a message, which it has in its mailbox when it next joins one.",
		);
		const { entry, note } = await a.member("worker-1").post({ text: "@tester would know" });
		expect(entry.to).toEqual([]);
		expect(note).toBeUndefined();
		expect(existsSync(join(h.dir, "mail"))).toBe(false);
	});

	it("may be the result of work it asked for, when its own run ended first", async () => {
		const h = host();
		const a = await run(h, ["worker-1"]);
		const b = await run(h, ["tester"]);
		await a.member("worker-1").post({ to: ["tester"], kind: "brief", text: "Count the rows of big.csv" });
		const { seq: ref } = await b.postBy("worker-1");
		await a.end();
		// Its author names no one: the answer goes to whoever asked.
		const { entry, note } = await b.member("tester").post({ kind: "result", ref, text: "1200 rows" });
		expect(entry.to).toEqual(["worker-1"]);
		expect(note).toContain(`@worker-1 is not up now: #${entry.seq} waits in its mailbox`);
		expect(waiting("worker-1", h.env)[0]!.message).toMatchObject({ from: "tester", kind: "result", text: "1200 rows" });
	});

	it("introduces an agent to it as well: it learns whom once it has the message", async () => {
		const h = host("tester");
		const a = await run(h, ["worker-1", "writer"]);
		await a.member("writer").signCard(thisComputer(h.env)!);
		await a.member("worker-1").post({ to: ["tester"], introduces: "writer", text: "ask it about the guide" });
		const { text, taken } = mailFor("tester", h.env)!;
		expect(text).toMatch(/\n@worker-1 \[message\] \(introduces @writer\) on .*\nask it about the guide$/);
		expect(loadContacts("tester", h.env)).toEqual([]);
		taken();
		expect(loadContacts("tester", h.env)).toMatchObject([
			{ name: "writer", pubkey: publicKeyOf("writer", h.env), runs: 0, introduced: { by: "worker-1" } },
		]);

		// The name in the file is not signed, as the card is: another one in its place is not shown.
		const { message } = had("tester", 1, h.env)[0]!;
		for (const introduces of ["worker-1", "coordinator"]) deliver("tester", { ...message!, introduces }, h.env);
		expect(waiting("tester", h.env).map((m) => m.bad)).toEqual([
			"the card in it is not worker-1's",
			"the card in it is not coordinator's",
		]);
	});

	it("says when it could not go there either", async () => {
		const h = host("tester");
		const a = await run(h, ["worker-1"]);
		const box = join(mailboxOf("tester", h.env), "new");
		mkdirSync(box, { recursive: true });
		for (let i = 0; i < MAILBOX_MAX; i++) writeFileSync(join(box, `x${i}`), "");
		const { note } = await a.member("worker-1").post({ to: ["tester"], text: "hi" });
		expect(note).toBeUndefined();
		expect(await a.postBy("system")).toMatchObject({
			to: ["worker-1"],
			ref: 1,
			text: `#1 did not reach @tester: it is not up now, and its mailbox is full: ${MAILBOX_MAX} messages wait in it`,
		});
	});

	it("goes to its mailbox when its run ended without a word, and its author is woken to know it", async () => {
		const h = host("tester", "helper");
		const a = await run(h, ["worker-1"]);
		// Its process has gone: the registry has an address where no one answers.
		const addr = `unix!${join(h.dir, "gone", "swarm")}`;
		const card = (id: string) => ({
			...memberCard({ id, role: "worker", brief: "b" }, { version: "0.1.0", addr }),
			pubkey: publicKeyOf(id, h.env)!,
		});
		await h.registry.register("gone", [
			{ id: "tester", card: card("tester") },
			{ id: "helper", card: card("helper") },
		]);
		const { note } = await a.member("worker-1").post({ to: ["tester", "helper"], text: "are you there?" });
		expect(note).toBeUndefined();
		expect(await a.postBy("system")).toMatchObject({
			to: ["worker-1"],
			ref: 1,
			text: "@tester, @helper are not up now: #1 waits in their mailboxes until they next join a run. Do not wait for an answer in this one.",
		});
		expect(a.board.unreadFor("worker-1")).toEqual([2]);
		for (const id of ["tester", "helper"]) expect(texts(waiting(id, h.env))).toEqual(["are you there?"]);
		// Work asked for in this run is no mail, though: whoever asked is told, and can ask another.
		const { entry } = await a.member("worker-1").post({ to: ["helper"], kind: "brief", text: "Count the rows" });
		const ref = entry.seq;
		const lost = () => a.board.entries.find((e) => e.from === "system" && e.ref === ref);
		await until(() => lost() !== undefined, "word that it did not arrive");
		expect(lost()).toMatchObject({ to: ["worker-1"], text: `#${ref} did not reach @helper: it is not up now` });
		expect(texts(waiting("helper", h.env))).toEqual(["are you there?"]);
	});
});
