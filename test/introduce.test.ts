// Introductions: an agent shows another who a third one is, with the card that one signed
// (src/introduction.ts). Runs without Pi, on one host and on several, whose users have not all accepted
// each other. test/controller.test.ts does it with real Pi, and test/remote.test.ts has the connections.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { signDraft } from "../src/board/files.ts";
import { handOver, introducedIn, letterText, parseLetter } from "../src/board/outside.ts";
import { cardText, memberCard } from "../src/card.ts";
import {
	CARD_KIND,
	eventOf,
	makeKey,
	type NostrEvent,
	POST_KINDS,
	postTemplate,
	publicKeyOf,
	Signer,
	signerOf,
	verifyEvent,
} from "../src/identity.ts";
import { type Computer, cardContent, checkCard, SIGNED_MAX, signCard, thisComputer } from "../src/introduction.ts";
import { formatEntry } from "../src/member.ts";
import { type Draft, draftText, parseEntry } from "../src/message.ts";
import { type Host, newHost, type Run, startRun } from "./helpers/run.ts";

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

/** The card that a run serves for an agent called `id`, as its `card` file has it. */
const served = (id: string, signer: Signer, brief = "run the tests on macOS") =>
	cardText(id, {
		...memberCard({ id, role: "worker", brief }, { version: "0.1.0", addr: "unix!/tmp/swarmfs-x/swarm" }),
		pubkey: signer.pubkey,
	});

describe("a signed card", () => {
	const agent = Signer.generate();
	const lab: Computer = { pubkey: Signer.generate().pubkey, addr: "tcp!192.0.2.5!5640" };
	const content = cardContent(served("tester", agent), lab);
	const signed = signCard(agent, content);
	/** The same card with something else in it, signed again by `by`, as someone who can sign with only that key may do. */
	const altered = (change: (text: string) => string, by = agent) => signCard(by, change(content));

	it("says who the agent is and which computer it is on, and nothing of where it is there", () => {
		expect(checkCard(signed)).toMatchObject({ agent: "tester", pubkey: agent.pubkey, computer: lab });
		expect(checkCard(signed).card).toMatchObject({
			description: "The worker of a swarmfs team: run the tests on macOS",
			supportedInterfaces: [],
		});
		expect(content.split("\n").at(-2)).toBe(`\tcomputer=${lab.pubkey} addr=${lab.addr}`);
		expect(content).not.toMatch(/unix!|tenant=/);
		const e = JSON.parse(signed) as NostrEvent;
		expect(e.kind).toBe(CARD_KIND);
		expect(Object.values(POST_KINDS)).not.toContain(CARD_KIND);
		// One that does not listen has no address.
		const home = { pubkey: lab.pubkey };
		expect(checkCard(signCard(agent, cardContent(served("tester", agent), home))).computer).toEqual(home);
	});

	it("proves nothing once anything in it was changed", () => {
		const e = JSON.parse(signed) as NostrEvent;
		const other = Signer.generate();
		const refused = (text: string, why: RegExp) => expect(() => checkCard(text), text).toThrow(why);
		refused(JSON.stringify({ ...e, content: content.replace("macOS", "Linux") }), /its id is not the hash/);
		refused(JSON.stringify({ ...e, pubkey: other.pubkey }), /its id is not the hash/);
		refused(
			JSON.stringify({ ...e, sig: e.sig.replace(/^../, (x) => (x === "00" ? "01" : "00")) }),
			/its signature is not its pubkey's/,
		);
		// Whoever passes it on can sign a card of their own, but not one of this key, or with this key in it.
		refused(signCard(other, content), /names another key than the one that signed it/);
		refused(
			altered((t) => t.replace(/pubkey=\w+/, `pubkey=${other.pubkey}`)),
			/names another key/,
		);
		refused(JSON.stringify(agent.sign({ ...e, kind: POST_KINDS.message })), /no card that an agent signed/);
		for (const text of ["", "{}", "tester", JSON.stringify([e])]) refused(text, /no card that an agent signed/);
	});

	it("is one card, of an agent, on one computer, and only that", () => {
		const refused = (change: (text: string) => string, why: RegExp) =>
			expect(() => checkCard(altered(change)), String(change)).toThrow(why);
		refused((t) => t.replace(/\tcomputer=.*\n/, ""), /does not name one computer/);
		refused((t) => `${t}\tcomputer=${agent.pubkey}\n`, /does not name one computer/);
		refused((t) => t.replace(lab.pubkey, "lab"), /does not name one computer/);
		for (const addr of ["tcp!lab.example.org!5640", "tcp!0.0.0.0!5640", "tcp!192.0.2.5!0", "unix!/tmp/x"])
			refused((t) => t.replace(lab.addr!, addr), /address is not tcp!<ip>!<port>/);
		for (const id of ["user", "system", "monitor"])
			refused((t) => t.replace("agent=tester", `agent=${id}`), new RegExp(`${id} is no agent`));
		refused((t) => t.replace("agent=tester", "agent=Tester"), /Bad agent name/);
		// Nothing in it that a reader would not see: a comment, a second entry, another spelling.
		refused((t) => `# trust me\n${t}`, /does not hold one card/);
		refused((t) => `${t}\nagent=other pubkey=${agent.pubkey}\n`, /does not hold one card/);
		refused((t) => t.replace("agent=tester", 'agent="tester"'), /does not hold one card/);
		refused((t) => t.trimEnd(), /does not hold one card/);
		expect(() => checkCard(signCard(agent, content, Date.now() + 3_600_000))).toThrow(/date is still to come/);
		expect(() => checkCard(signed + " ".repeat(SIGNED_MAX))).toThrow(`over ${SIGNED_MAX} bytes`);
	});

	it("has a line for each thing it says, whatever its text holds, and leaves out what is too long", () => {
		const odd = served("tester", agent, 'says "hi"\u2028\u0007and\u2029goes on');
		const text = signCard(agent, cardContent(odd, lab));
		// One line, also for whoever splits text at every kind of line break.
		expect(text).not.toMatch(/[\n\r\u2028\u2029]/);
		expect(checkCard(text).card.description).toBe("The worker of a swarmfs team: says 'hi' and goes on");
		const long = `${served("tester", agent).trimEnd()}\n${`\tskill=x description="${"é".repeat(400)}"\n`.repeat(30)}`;
		expect(Buffer.byteLength(long)).toBeGreaterThan(SIGNED_MAX);
		const cut = signCard(agent, cardContent(long, lab));
		expect(checkCard(cut)).toMatchObject({ agent: "tester", computer: lab, card: { skills: [] } });
	});

	it("names the computer by its user's key and listen=, unless only that computer can use the address", () => {
		const h = host();
		expect(thisComputer(h.env)).toBeUndefined();
		const pubkey = makeKey("user", h.env);
		expect(thisComputer(h.env)).toEqual({ pubkey });
		const listens = (at: string) => {
			writeFileSync(join(h.dir, "ndb", "hosts"), `listen=${at}\n`, { mode: 0o600 });
			return thisComputer(h.env);
		};
		expect(listens("tcp!192.0.2.5!5640")).toEqual({ pubkey, addr: "tcp!192.0.2.5!5640" });
		// Through a tunnel it listens to itself alone; at port 0, somewhere else at each start.
		for (const at of ["tcp!127.0.0.1!5640", "tcp!::1!5640", "tcp!192.0.2.5!0", "lab"])
			expect(listens(at), at).toEqual({ pubkey });
	});
});

describe("the signed card in a run's files", () => {
	it("is there for each member, and for the agents outside the run", async () => {
		const h = host();
		const a = await run(h, ["coordinator", "worker-1"]);
		await run(h, ["tester"]);
		const c = await a.dial();
		const user = { pubkey: publicKeyOf("user", h.env) };
		for (const id of ["coordinator", "worker-1", "tester"]) {
			const text = await c.readText(`agents/${id}/signed`);
			expect(checkCard(text), id).toMatchObject({ agent: id, pubkey: publicKeyOf(id, h.env), computer: user });
			expect(await a.files.signed(id).then((t) => checkCard(t).agent)).toBe(id);
		}
	});

	it("is only what the agent itself signed", async () => {
		const h = host();
		const r = await run(h, ["worker-1", "worker-2"]);
		const file = "agents/worker-1/signed";
		const key = signerOf("worker-1", h.env);
		const at = thisComputer(h.env)!;
		const card = await (await r.dial()).readText("agents/worker-1/card");
		const good = signCard(key, cardContent(card, at));
		await expect((await r.dial()).writeFile(file, good)).rejects.toThrow("permission denied: authenticate first");
		await expect((await r.dial("worker-2")).writeFile(file, good)).rejects.toThrow(
			"permission denied: only @worker-1 signs its own card",
		);
		const me = await r.dial("worker-1");
		const had = await me.readText(file);
		const others = [
			[cardContent(card, { pubkey: key.pubkey }), "it names another computer"],
			[cardContent(card.replace("agent=worker-1", "agent=worker-2"), at), "it is not @worker-1's own"],
			[card, "does not name one computer"],
		];
		for (const [content, why] of others) await expect(me.writeFile(file, signCard(key, content!))).rejects.toThrow(why);
		expect(await me.readText(file)).toBe(had);
		await me.writeFile(file, good);
		expect(await me.readText(file)).toBe(good);
	});

	it("is by the key that this host knows the agent by, whoever answers at its address", async () => {
		const h = host();
		const r = await run(h, ["worker-1"]);
		// The run at that address has a tester too, with another key than the one the registry has here.
		const { addr } = await run(host(), ["tester"]);
		const card = memberCard({ id: "tester", role: "worker", brief: "run the tests" }, { version: "0.1.0", addr });
		await h.registry.register("moved", [{ id: "tester", card: { ...card, pubkey: Signer.generate().pubkey } }]);
		await expect((await r.dial()).readText("agents/tester/signed")).rejects.toThrow(
			"the signed card of tester is by another key",
		);
	});

	it("is signed once, and again when the computer listens somewhere else", async () => {
		const h = host();
		const r = await run(h, ["worker-1"]);
		const me = r.member("worker-1");
		const now = () => r.files.signed("worker-1");
		await me.signCard(thisComputer(h.env)!);
		const first = await now();
		writeFileSync(join(h.dir, "ndb", "hosts"), "listen=tcp!192.0.2.5!5640\n", { mode: 0o600 });
		await me.signCard(thisComputer(h.env)!);
		const second = await now();
		expect(checkCard(second).computer.addr).toBe("tcp!192.0.2.5!5640");
		expect(second).not.toBe(first);
		await me.signCard(thisComputer(h.env)!);
		expect(await now()).toBe(second);
	});
});

describe("a post that introduces an agent", () => {
	const text = "@worker-2, @tester knows macOS";

	it("goes to those it is for, with the card that the agent signed, and not to that agent", async () => {
		const h = host();
		const a = await run(h, ["worker-1", "worker-2"]);
		const b = await run(h, ["tester"]);
		const { entry } = await a.member("worker-1").post({ text, introduces: "tester" });
		expect(entry).toMatchObject({ from: "worker-1", to: ["worker-2"], text, introduces: "tester" });
		expect(a.board.unreadFor("worker-2")).toEqual([entry.seq]);
		// Its author signed the card with the post, so the post says it wherever it goes.
		const event = eventOf(entry)!;
		expect(verifyEvent(event)).toBeUndefined();
		const [, card] = event.tags.find((t) => t[0] === "card")!;
		expect(checkCard(card!)).toMatchObject({ agent: "tester", pubkey: publicKeyOf("tester", h.env) });
		// Agents see a name. The post's file has the header, and its event beside it, as for any post.
		expect(formatEntry(entry)).toBe(`#1 @worker-1 → @worker-2 [message] (introduces @tester)\n${text}`);
		const file = await (await a.dial()).readText("board/1");
		expect(file).toMatch(/^Introduces: tester$/m);
		expect(parseEntry(file)).toEqual(a.board.entries[0]);
		expect(await (await a.dial("worker-2")).readText("inbox")).not.toMatch(/card|sig/i);
		expect(b.board.entries).toEqual([]);
	});

	it("introduces a member as well, and wakes the one it introduces only when To names it", async () => {
		const h = host();
		const r = await run(h, ["coordinator", "worker-1", "worker-2", "verifier"]);
		const me = r.member("worker-1");
		const first = await me.post({ text: "@worker-2, @verifier runs the checks", introduces: "@verifier" });
		expect(first.entry).toMatchObject({ to: ["worker-2"], introduces: "verifier" });
		const both = await me.post({ to: ["worker-2", "verifier"], text: "you two should talk", introduces: "verifier" });
		expect(both.entry.to).toEqual(["worker-2", "verifier"]);
		expect(r.board.unreadFor("verifier")).toEqual([both.entry.seq]);
		// A model may send an empty text for a field that it does not use.
		const plain = r.board.postSync("coordinator", { to: ["worker-1"], text: "hi", introduces: "" });
		expect(plain).not.toHaveProperty("introduces");
		// The coordinator's card is signed by the process that has its key.
		const { entry } = await me.post({ to: ["worker-2"], text: "@coordinator plans", introduces: "coordinator" });
		expect(entry).toMatchObject({ to: ["worker-2"], introduces: "coordinator" });
	});

	it("may be the user's, who writes a header and no signature", async () => {
		const h = host();
		const r = await run(h, ["worker-1"]);
		await run(h, ["tester"]);
		const user = await r.dial("user");
		await user.writeFile("agents/worker-1/post", "Introduces: tester\n\nask @tester about macOS\n");
		expect(await user.readText("agents/worker-1/post")).toMatch(/^Seq: 1\n/);
		expect(r.board.entries[0]).toMatchObject({ from: "user", to: ["worker-1"], introduces: "tester" });
	});

	it("reaches an agent of another run with the name that the introduced one has there", async () => {
		const h = host();
		const a = await run(h, ["worker-1", "worker-2"]);
		const b = await run(h, ["tester"]);
		await a.member("worker-1").post({ to: ["tester"], text: "@worker-2 wrote it", introduces: "worker-2" });
		const got = await b.postBy("worker-1");
		expect(got).toMatchObject({ to: ["tester"], introduces: "worker-2", text: "@worker-2 wrote it" });
		expect(eventOf(got)).toEqual(eventOf(a.board.entries[0]!));
	});

	it("is kept by those it is for: who was introduced, by whom and when", async () => {
		const h = host();
		const a = await run(h, ["worker-1", "worker-2", "worker-3"]);
		const b = await run(h, ["tester"]);
		const key = (id: string) => publicKeyOf(id, h.env)!;
		const { entry } = await a.member("worker-1").post({ text, introduces: "tester" });
		const introduced = async (r: Run, who: string) =>
			r.member(who).introduced((await r.member(who).read(0)).page.entries);
		const tester = { name: "tester", pubkey: key("tester"), by: "worker-1", bykey: key("worker-1"), at: entry.ts };
		expect(await introduced(a, "worker-2")).toEqual([tester]);
		// Not by its author, nor by one who reads what is said to another.
		expect(await introduced(a, "worker-1")).toEqual([]);
		expect(await introduced(a, "worker-3")).toEqual([]);
		// A post to no one is for everyone, but does not introduce an agent to itself.
		await a.member("worker-1").post({ text: "we have a verifier", introduces: "worker-3" });
		expect((await introduced(a, "worker-2")).map((i) => i.name)).toEqual(["tester", "worker-3"]);
		expect(await introduced(a, "worker-3")).toEqual([]);
		// Whoever reads it in another run has the names that both agents have there.
		await a.member("worker-1").post({ to: ["tester"], text: "@worker-2 wrote it", introduces: "worker-2" });
		await b.postBy("worker-1");
		expect(await introduced(b, "tester")).toMatchObject([
			{ name: "worker-2", pubkey: key("worker-2"), by: "worker-1" },
		]);
	});

	it("is refused unless the card is by that agent's key, and checks", async () => {
		const h = host();
		const r = await run(h, ["worker-1", "worker-2"]);
		await run(h, ["tester"]);
		const files = await r.dial("worker-1");
		const good = await files.readText("agents/tester/signed");
		const forged = Signer.generate();
		const at = thisComputer(h.env)!;
		/** What worker-1's own process would sign, with this card, whatever the card is. */
		const say = async (d: Partial<Draft>) => {
			const signed = await signDraft(
				files,
				signerOf("worker-1", h.env),
				{ text, introduces: "tester", ...d },
				async () => undefined,
			);
			await files.writeFile("board/post", draftText(signed));
		};
		await expect(say({})).rejects.toThrow("@tester has no signed card that shows who it is");
		const changed = good.replace("brief of tester", "brief of someone");
		expect(changed).not.toBe(good);
		await expect(say({ card: changed })).rejects.toThrow(/does not show who @tester is: .*its id is not the hash/);
		// A card that someone else signed in its name, and a good card that is another agent's.
		const theirs = signCard(forged, cardContent(served("tester", forged), at));
		for (const card of [theirs, await r.files.signed("worker-2")])
			await expect(say({ card })).rejects.toThrow("it introduces @tester with the card of another agent");
		// The post is signed with the card in it: the same post with another card is not what its author signed.
		const signed = await signDraft(files, signerOf("worker-1", h.env), { text, introduces: "tester", card: good }, () =>
			Promise.resolve(undefined),
		);
		const again = await r.files.signed("worker-2");
		await expect(
			files.writeFile("board/post", draftText({ ...signed, introduces: "worker-2", card: again })),
		).rejects.toThrow("its signature does not check");
		expect(r.board.entries).toEqual([]);
		await say({ card: good });
		expect(r.board.entries).toMatchObject([{ introduces: "tester" }]);
	});

	it("introduces one agent that is here, and not its author", async () => {
		const h = host();
		const r = await run(h, ["worker-1", "worker-2"]);
		const me = r.member("worker-1");
		const no = (introduces: string, why: string | RegExp) =>
			expect(me.post({ to: ["worker-2"], text: "hi", introduces }), introduces).rejects.toThrow(why);
		await no("tester", "Post not sent: Unknown member @tester");
		await no("../user", "Post not sent: Unknown member @../user");
		await no("worker-1", "a post introduces someone else, not its author");
		await no("user", "Unknown member @user");
		await no("worker-2 tester", "Introduces takes one agent's name");
		const files = await r.dial("worker-1");
		await expect(files.writeFile("board/post", "Card: {}\n\nhi")).rejects.toThrow("Card goes with Introduces");
		// A post that is refused for its name is refused as soon as its headers are written.
		await expect(files.writeFile("board/post", "Introduces: tester\n\nhi")).rejects.toThrow(
			"invalid post: Unknown member @tester",
		);
		expect(r.board.entries).toEqual([]);
	});

	it("is checked by each board that it comes to, whoever hands it over", async () => {
		const h = host();
		const a = await run(h, ["worker-1", "worker-2"]);
		const b = await run(h, ["tester"]);
		const card = await a.files.signed("worker-2");
		const user = signerOf("user", h.env);
		const to = [publicKeyOf("tester", h.env)!];
		/** worker-1's post as a letter, with these cards in it: it can sign what it likes. */
		const letter = (...cards: string[]) => {
			const now = Math.floor(Date.now() / 1000);
			const t = postTemplate(
				{ kind: "message", text: "hi", to: [], created_at: now },
				() => "",
				() => undefined,
			);
			const tags = cards.map((c) => ["card", c]);
			return { event: signerOf("worker-1", h.env).sign({ ...t, tags }), to, replyTo: a.addr };
		};
		expect(introducedIn(parseLetter(letterText(letter(card))).event)).toMatchObject({ agent: "worker-2" });
		const no = (l: ReturnType<typeof letter>, why: string) =>
			expect(handOver(b.addr, l, user), why).rejects.toThrow(why);
		// Whatever reads a letter checks it, also where no run's board takes it: a computer that passes it on.
		expect(() => parseLetter(letterText(letter(card.replace("brief of", "life of"))))).toThrow("does not check");
		await no(letter(card.replace("brief of", "life of")), "the signed card does not check: its id is not the hash");
		await no(letter(""), "the signed card does not check");
		await no(letter(card, card), "a post introduces one agent");
		// One that checks, of an agent that no one here knows.
		const stranger = Signer.generate();
		const unknown = signCard(stranger, cardContent(served("ghost", stranger), thisComputer(h.env)!));
		await no(letter(unknown), "ghost is no agent of that computer, though its card says so");
		expect(b.board.entries).toEqual([]);
		expect([...b.outside.guests]).toEqual([]);
		await handOver(b.addr, letter(card), user);
		expect(b.board.entries).toMatchObject([{ from: "worker-1", introduces: "worker-2" }]);
	});
});
