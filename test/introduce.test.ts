// Introductions: an agent shows another who a third one is, with the card that one signed
// (src/introduction.ts). Runs without Pi, on one host and on several, whose users have not all accepted
// each other. test/controller.test.ts does it with real Pi, and test/remote.test.ts has the connections.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cardText, memberCard } from "../src/card.ts";
import { CARD_KIND, makeKey, type NostrEvent, POST_KINDS, publicKeyOf, Signer, signerOf } from "../src/identity.ts";
import { type Computer, cardContent, checkCard, SIGNED_MAX, signCard, thisComputer } from "../src/introduction.ts";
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
		refused(JSON.stringify({ ...e, sig: e.sig.replace(/^../, "00") }), /its signature is not its pubkey's/);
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
