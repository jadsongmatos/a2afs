// An agent introduced to a run by one on another computer, when the user has not accepted the computer it
// is on (src/controller/introductions.ts). Three computers in one process: home, whose user is asked, lab,
// which home accepts, and far, which only lab does. test/introduce.test.ts has the introductions that ask
// nothing, and test/controller.test.ts one of these with real Pi.
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, connect as netConnect, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentsUp, handOver, letterText } from "../src/board/outside.ts";
import { cardText, memberCard } from "../src/card.ts";
import type { Acceptance, ComputerAsk } from "../src/controller/introductions.ts";
import { eventOf, makeKey, postTemplate, publicKeyOf, Signer, signerOf } from "../src/identity.ts";
import { type Computer, cardContent, signCard } from "../src/introduction.ts";
import { acceptHost, hostsPath, parseHosts, sysProblem } from "../src/remote/hosts.ts";
import { Remote } from "../src/remote/service.ts";
import { askComputer, computerChoices, computerText } from "../src/ui/introduce.ts";
import { newHost, type Run, startRun, until } from "./helpers/run.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** The waits of the connections, short. */
const FAST = { tickMs: 20, answerMs: 2000, againMs: 100, listMs: 10, quiet: 75, dialMs: 20, dialMostMs: 100 };

/** A computer: an agent folder, its user's key, the hosts file, and the connections that it says. */
function computer() {
	const h = newHost();
	cleanups.push(() => h.remove());
	const remote = new Remote({ env: h.env, times: FAST });
	cleanups.push(() => remote.stop());
	return {
		...h,
		key: makeKey("user", h.env),
		remote,
		hosts: hostsPath(h.dir),
		accept: (text: string) => writeFileSync(hostsPath(h.dir), text, { mode: 0o600 }),
		names: () => agentsUp(h.registry).map((a) => a.id),
		async run(ids: string[], opts: Parameters<typeof startRun>[2] = {}): Promise<Run> {
			const r = await startRun(h, ids, opts);
			cleanups.push(() => r.end());
			return r;
		},
	};
}

/** The user of a run: the questions they were asked, each to be answered when the test says so. */
function user() {
	const asked: { ask: ComputerAsk; signal: AbortSignal; say(a: Acceptance | undefined): void }[] = [];
	return {
		asked,
		ask: (ask: ComputerAsk, signal: AbortSignal) =>
			new Promise<Acceptance | undefined>((say) => {
				asked.push({ ask, signal, say });
				signal.addEventListener("abort", () => say(undefined), { once: true });
			}),
	};
}

/** An address that passes what it gets on to `dial`, and counts who connects. */
async function counted(dial: string): Promise<{ addr: string; count(): number }> {
	let count = 0;
	const socks = new Set<Socket>();
	const server = createServer((near) => {
		count++;
		const far = netConnect(Number(dial.split("!")[2]), "127.0.0.1");
		for (const [s, other] of [
			[near, far],
			[far, near],
		] as const) {
			socks.add(s);
			s.on("error", () => {});
			s.on("close", () => other.destroy());
			s.pipe(other);
		}
	});
	await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
	cleanups.push(() => {
		for (const s of socks) s.destroy();
		server.close();
	});
	return { addr: `tcp!127.0.0.1!${(server.address() as { port: number }).port}`, count: () => count };
}

const TEXT = "@worker-1, @mac knows macOS";

/**
 * home and lab, whose users accept each other, and far, which accepts both but is accepted by lab alone.
 * mac works on far, tester on lab, and worker-1 and worker-2 on home. mac's card names an address that
 * nobody but home could know, so whoever connects there has it from that card.
 */
async function three() {
	const [home, lab, far] = [computer(), computer(), computer()];
	home.accept(`listen=tcp!127.0.0.1!0\n\nsys=lab pubkey=${lab.key}\n\toffer=worker-1\n`);
	await home.remote.start();
	far.accept(
		`listen=tcp!127.0.0.1!0\n\nsys=lab pubkey=${lab.key}\n\toffer=mac\n\nsys=home pubkey=${home.key}\n\toffer=mac\n`,
	);
	await far.remote.start();
	lab.accept(
		`sys=home pubkey=${home.key} addr=${home.remote.listening}\n\toffer=tester\n\nsys=far pubkey=${far.key} addr=${far.remote.listening}\n`,
	);
	await lab.remote.start();
	const u = user();
	const [here, there, beyond] = [
		await home.run(["worker-1", "worker-2"], { ask: u.ask }),
		await lab.run(["tester"]),
		await far.run(["mac"]),
	];
	const door = await counted(far.remote.listening!);
	await beyond.member("mac").signCard({ pubkey: far.key, addr: door.addr });
	await until(() => lab.names().includes("mac") && lab.names().includes("worker-1") && home.names().includes("tester"));
	const tester = there.member("tester");
	/** tester introduces mac to worker-1, and the user is asked. */
	const introduce = async () => {
		await tester.post({ to: ["worker-1"], text: TEXT, introduces: "mac" });
		return until(() => u.asked.at(-1), "the question");
	};
	return { home, lab, far, u, here, there, beyond, door, tester, introduce };
}

describe("an agent on a computer that the user has not accepted", () => {
	it("is one question, also when the post that introduces it comes again, for someone else", async () => {
		const { home, u, here, there, introduce } = await three();
		await introduce();
		const again = { event: eventOf(there.board.entries[0]!)!, to: [publicKeyOf("worker-2", home.env)!] };
		await handOver(here.addr, again, signerOf("user", home.env));
		const from = here.board.entries.filter((e) => e.from === "tester");
		expect(from.map((e) => e.to)).toEqual([["worker-1"], ["worker-2"]]);
		expect(u.asked).toHaveLength(1);
	});

	it("is a question to the user, who sees whose computer it is; until they answer, nothing is opened or written", async () => {
		const { home, far, here, door, introduce } = await three();
		const before = { hosts: readFileSync(home.hosts, "utf8"), up: home.names().sort() };
		const { ask } = await introduce();
		expect(ask).toMatchObject({ by: "tester", on: "lab", agent: "mac", pubkey: far.key, addr: door.addr });
		expect(ask).toMatchObject({ sys: `pc-${far.key.slice(0, 6)}`, text: TEXT, file: home.hosts, listens: true });
		// The post is there, for those it was for, and the board says that the user decides.
		const [post, note] = here.board.entries;
		expect(post).toMatchObject({ from: "tester", to: ["worker-1"], text: TEXT });
		expect(post).not.toHaveProperty("introduces");
		expect(note).toMatchObject({ from: "system", to: [], ref: 1 });
		expect(note!.text).toBe(
			"tester introduces mac, whom the user has not accepted here. The user decides, and until then no one here can write to mac.",
		);
		expect(here.board.unreadFor("worker-1")).toEqual([1]);
		// Nobody has it in their contacts, and nobody can write to it.
		const me = here.member("worker-1");
		expect(await me.introduced((await me.read(0)).page.entries)).toEqual([]);
		await expect(me.post({ to: ["mac"], text: "hello" })).rejects.toThrow("Unknown member @mac");
		// Several looks at the hosts file later, home has dialed nothing.
		await new Promise((r) => setTimeout(r, 300));
		expect(door.count()).toBe(0);
		expect({ hosts: readFileSync(home.hosts, "utf8"), up: home.names().sort() }).toEqual(before);
		expect(existsSync(join(home.dir, "ndb", "names"))).toBe(true);
		expect(readFileSync(join(home.dir, "ndb", "names"), "utf8")).not.toContain("mac");
	});

	it("can be written to like one of this computer's own after a yes, and its computer can use nothing here", async () => {
		const { home, far, here, beyond, door, introduce } = await three();
		const before = readFileSync(home.hosts, "utf8");
		const { ask, say } = await introduce();
		say({ accept: true, sys: "far" });
		const met = await until(() => here.board.entries.find((e) => e.introduces), "the introduction");
		// The user's file has the entry, after what was in it, and offers that computer nothing.
		const day = new Date(met.ts).toISOString().slice(0, 10);
		expect(readFileSync(home.hosts, "utf8")).toBe(
			`${before}\n# tester introduced mac, an agent on it, on ${day}\nsys=far pubkey=${far.key} addr=${ask.addr}\n`,
		);
		expect(here.notices.at(-1)).toMatch(/^far is in your hosts file now, .* Its user has to accept this one too/);
		// worker-1 has the introduction from the run, by the one who made it.
		expect(met).toMatchObject({ from: "system", to: ["worker-1"], wake: [], ref: 1, introduces: "mac" });
		const me = here.member("worker-1");
		const [mac, by] = [publicKeyOf("mac", far.env)!, here.outside.guests.get("tester")];
		const known = await me.introduced((await me.read(0)).page.entries);
		expect(known[0]).toEqual({ name: "mac", pubkey: mac, by: "tester", bykey: by, at: here.board.entries[0]!.ts });
		expect(await here.member("worker-2").introduced(here.board.entries)).toEqual([]);
		// Once it is up, worker-1 is woken.
		const up = await until(() => here.board.entries.find((e) => /^mac is up: write to it/.test(e.text)), "mac is up");
		expect(up).toMatchObject({ from: "system", to: ["worker-1"], ref: 1, introduces: "mac" });
		expect(here.board.unreadFor("worker-1")).toContain(up.seq);
		expect(door.count()).toBeGreaterThan(0);

		const { entry } = await me.post({ to: ["mac"], text: "which macOS is it?" });
		const got = await beyond.postBy("worker-1");
		expect(got).toMatchObject({ to: ["mac"], text: "which macOS is it?" });
		await beyond.member("mac").post({ ref: got.seq, text: "macOS 27" });
		expect(await here.postBy("mac")).toMatchObject({ to: ["worker-1"], ref: entry.seq, text: "macOS 27" });
		// far has worker-1's name, so as to answer it. It is offered no one: worker-2 is not there.
		expect(far.names().sort()).toEqual(["mac", "worker-1"]);
		await expect(beyond.member("mac").post({ to: ["worker-2"], text: "hi" })).rejects.toThrow("Unknown member");
	});

	it("stays as it was after a no, which reaches the one that introduced it", async () => {
		const { home, lab, here, there, door, tester, introduce } = await three();
		const files = () => [readFileSync(home.hosts, "utf8"), readFileSync(join(home.dir, "ndb", "names"), "utf8")];
		const before = { files: files(), up: home.names().sort() };
		const { say } = await introduce();
		say({ accept: false, reason: "ask @worker-2 which Mac it is." });
		const no = await until(() => there.board.entries.find((e) => e.from === "user-home"), "the user's no");
		expect(no).toMatchObject({ to: ["tester"], ref: 1, kind: "message" });
		expect(no.text).toBe(
			"No: mac is not accepted here, so no one in this run can write to it: ask worker-2 which Mac it is.",
		);
		expect(there.board.unreadFor("tester")).toEqual([no.seq]);
		// At home it is on the board as a post to tester alone, and wakes no one.
		expect(here.board.entries.at(-1)).toMatchObject({ from: "user", to: ["tester"] });
		expect(here.board.entries.at(-1)!.nostr!.tags).toContainEqual(["p", publicKeyOf("tester", lab.env)]);
		expect(here.board.unreadFor("worker-2")).toEqual([]);
		expect(here.board.entries.filter((e) => e.introduces)).toEqual([]);
		// The same computer is not asked about again: the post does not arrive, and its author hears why.
		await tester.post({ to: ["worker-1"], text: "@mac is good at it", introduces: "mac" });
		const lost = await until(() => there.board.entries.find((e) => e.from === "system"), "the refusal");
		expect(lost.text).toBe(
			"#3 did not reach @worker-1: the user there has not accepted mac, and they have said no already",
		);
		await new Promise((r) => setTimeout(r, 300));
		expect(door.count()).toBe(0);
		expect({ files: files(), up: home.names().sort() }).toEqual(before);
	});
});

describe("an agent that the user does not offer to a computer", () => {
	it("is not introduced to that computer's agents either, whoever knows both", async () => {
		const { home, here, there } = await three();
		const me = here.member("worker-1");
		await me.post({ to: ["tester"], text: "@worker-2 wrote it", introduces: "worker-2" });
		const lost = await until(() => here.board.entries.find((e) => e.from === "system"), "the refusal");
		expect(lost.text).toBe("#1 did not reach @tester: it introduces worker-2, whom the user does not offer to lab");
		expect(lost.to).toEqual(["worker-1"]);
		expect(there.board.entries).toEqual([]);
		// It can write there itself, to be answered. That computer has its name then, and still not its card.
		await here.member("worker-2").post({ to: ["tester"], text: "hello" });
		await there.postBy("worker-2");
		const c = await there.dial();
		expect(await c.readText("contacts/worker-2")).toContain("pubkey=");
		for (const [file, what] of [
			["signed", "signed card"],
			["status", "status"],
		])
			await expect(c.readText(`agents/worker-2/${file}`)).rejects.toThrow(`its ${what} is not offered`);
		// Once the user offers it, it is.
		home.accept(`${readFileSync(home.hosts, "utf8").replace("offer=worker-1", "offer=worker-1 offer=worker-2")}`);
		await until(() => c.readText("agents/worker-2/signed").catch(() => ""), "its card on lab");
		await me.post({ to: ["tester"], text: "@worker-2 wrote that", introduces: "worker-2" });
		expect(await there.postBy("worker-1")).toMatchObject({ introduces: "worker-2", text: "@worker-2 wrote that" });
	});
});

/** A run whose user is asked, and `tester`, of another run there, who introduces agents of computers that nobody here knows. */
async function asked(opts: Parameters<typeof startRun>[2] = {}) {
	const home = computer();
	const u = user();
	const here = await home.run(["worker-1", "worker-2"], { ask: u.ask, ...opts });
	const there = await home.run(["tester"]);
	const signer = signerOf("tester", home.env);
	/** An agent called `id` on the computer `at`, with the card that it signed. */
	const agent = (id: string, at: Computer = { pubkey: Signer.generate().pubkey, addr: "tcp!192.0.2.7!5640" }) => {
		const own = Signer.generate();
		const card = {
			...memberCard({ id, role: "worker", brief: "" }, { version: "1", addr: "unix!/x" }),
			pubkey: own.pubkey,
		};
		return { key: own.pubkey, at, card: signCard(own, cardContent(cardText(id, card), at)) };
	};
	let n = 0;
	/** tester's post to worker-1 (or `to`), with this card in it, handed to the run as any letter is. */
	const introduce = (card: string, to = "worker-1") => {
		const t = postTemplate(
			{ kind: "message", text: `someone new, ${++n}`, to: [], card, created_at: Math.floor(Date.now() / 1000) },
			() => undefined,
			() => undefined,
		);
		const event = signer.sign(t);
		return here.outside.take(letterText({ event, to: [publicKeyOf(to, home.env)!], replyTo: there.addr }));
	};
	const settled = () => new Promise((r) => setTimeout(r, 0));
	return { home, u, here, there, agent, introduce, settled };
}

describe("the questions about them", () => {
	it("come one at a time, with the suggestions of new agents, and so many in a run", async () => {
		const { u, here, agent, introduce, settled } = await asked({ most: 2 });
		const s = here.suggestions;
		const DOCS = { id: "docs", role: "worker" as const, why: "no README", brief: "Write it" };
		introduce(agent("mac").card);
		expect(s.question).toBe("accept the computer of mac?");
		const first = "has not accepted win, and they have another question to decide first: try again later";
		expect(() => introduce(agent("win").card)).toThrow(first);
		expect(() => s.suggest("worker-1", DOCS)).toThrow("the user has another question to decide first");
		// Put off, it waits, and /swarm suggestions shows it again.
		u.asked[0]!.say(undefined);
		await settled();
		expect(s.question).toBe("accept the computer of mac?");
		const shown = s.review();
		expect(u.asked[1]!.ask).toMatchObject({ agent: "mac" });
		u.asked[1]!.say({ accept: false });
		expect(await shown).toBe(true);
		expect(s.question).toBeUndefined();
		expect(await s.review()).toBe(false);
		// A suggestion counts with them, and one that waits holds the others.
		s.suggest("worker-1", DOCS);
		expect(() => introduce(agent("win").card)).toThrow(first);
		s.set(true);
		await s.end("done with it");
		expect(() => introduce(agent("win").card)).toThrow("done with it");
		expect(u.asked).toHaveLength(2);
	});

	it("are over when the run has asked its share, when the user takes no more, and without a screen", async () => {
		const { u, here, agent, introduce, settled } = await asked({ most: 1 });
		introduce(agent("mac").card);
		u.asked[0]!.say({ accept: false, noMore: true });
		await settled();
		expect(here.suggestions.on).toBe(false);
		expect(here.board.entries.at(-1)!.text).toMatch(/^No: mac is not accepted here, .*: they take no more suggestions/);
		expect(() => introduce(agent("win").card)).toThrow("they take no suggestions");
		here.suggestions.set(true);
		introduce(agent("win").card);
		// Off, while the question is on the screen, answers it no and takes it away.
		here.suggestions.set(false);
		expect(u.asked[1]!.signal.aborted).toBe(true);
		expect(here.board.entries.at(-1)!.text).toMatch(/^No: win is not accepted here/);
		here.suggestions.set(true);
		introduce(agent("bsd").card);
		u.asked[2]!.say({ accept: false });
		await settled();
		expect(() => introduce(agent("sun").card)).toThrow("they were asked as often as this run may ask them");

		const none = await asked({ ask: undefined });
		expect(() => none.introduce(none.agent("mac").card)).toThrow(
			"there is no screen to ask them on, so the answer is no",
		);
		expect(none.here.board.entries).toEqual([]);
	});

	it("are not about a card that does not check, nor about one that names this computer falsely", async () => {
		const { home, u, here, agent, introduce } = await asked();
		const mac = agent("mac");
		expect(() => introduce(mac.card.replace("192.0.2.7", "192.0.2.8"))).toThrow("the signed card does not check");
		const self = { pubkey: home.key };
		expect(() => introduce(agent("ghost", self).card)).toThrow("ghost is no agent of that computer");
		expect(() => introduce(agent("worker-2", self).card)).toThrow("worker-2 is no agent of that computer");
		expect(here.board.entries).toEqual([]);
		expect(u.asked).toEqual([]);
		expect([...here.outside.guests]).toEqual([]);
	});

	it("are not asked about a computer that the user accepts: the agent has the name it will have here", async () => {
		const { home, u, here, agent, introduce } = await asked();
		const lab = Signer.generate().pubkey;
		home.accept(`sys=lab pubkey=${lab}\n`);
		introduce(agent("mac", { pubkey: lab }).card);
		introduce(agent("worker-1", { pubkey: lab }).card, "worker-2");
		expect(here.board.entries).toMatchObject([
			{ introduces: "mac", to: ["worker-1"] },
			{ introduces: "worker-1-lab", to: ["worker-2"] },
		]);
		expect(u.asked).toEqual([]);
		// The names of other computers' agents are written only by the session that has the connections.
		expect(existsSync(join(home.dir, "ndb", "names"))).toBe(false);
	});

	it("end with the run: the question is taken away, and nothing is written", async () => {
		const { home, u, here, agent, introduce } = await asked();
		introduce(agent("mac").card);
		// Even with a yes that comes as the run ends: no one is left to write to mac.
		u.asked[0]!.say({ accept: true, sys: "far" });
		await here.suggestions.end("the run is over");
		expect(u.asked[0]!.signal.aborted).toBe(true);
		expect(here.board.entries.at(-1)).toMatchObject({
			from: "system",
			text: "mac is not accepted here: the run is over.",
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(existsSync(home.hosts)).toBe(false);
	});

	it("wait when a yes cannot be written, and need no answer once the user has written the entry", async () => {
		const { home, u, here, agent, introduce, settled } = await asked();
		const mac = agent("mac");
		home.accept("sys=lab pubkey=");
		introduce(mac.card);
		u.asked[0]!.say({ accept: true, sys: "far" });
		await settled();
		expect(readFileSync(home.hosts, "utf8")).toBe("sys=lab pubkey=");
		expect(here.notices.at(-1)).toMatch(/^mac's computer is not accepted yet: the last line of .* has no line break/);
		expect(here.suggestions.question).toBe("accept the computer of mac?");
		const own = `sys=mine pubkey=${mac.at.pubkey}\n`;
		home.accept(own);
		await here.suggestions.review();
		expect(u.asked).toHaveLength(1);
		expect(readFileSync(home.hosts, "utf8")).toBe(own);
		expect(here.board.entries.at(-1)).toMatchObject({ from: "system", introduces: "mac", to: ["worker-1"] });
	});

	it("are to the user, when the post is, and make no one else know the agent", async () => {
		const { u, here, agent, introduce, settled } = await asked();
		introduce(agent("mac").card, "user");
		u.asked[0]!.say({ accept: true, sys: "far" });
		await settled();
		expect(here.board.entries.at(-1)).toMatchObject({ from: "system", to: ["user"], introduces: "mac" });
		expect(await here.member("worker-1").introduced(here.board.entries)).toEqual([]);
	});
});

describe("a computer that the user accepts on the screen", () => {
	const [A, B, SELF] = ["a", "b", "c"].map((c) => c.repeat(64)) as [string, string, string];
	const file = () => {
		const h = newHost();
		cleanups.push(() => h.remove());
		return hostsPath(h.dir);
	};

	it("is added to the hosts file as the user would write it, and offers it nothing", () => {
		const path = file();
		expect(acceptHost(path, { sys: "far", pubkey: A, addr: "tcp!192.0.2.7!5640" }, "tester introduced mac", SELF)).toBe(
			"far",
		);
		const first = `# tester introduced mac\nsys=far pubkey=${A} addr=tcp!192.0.2.7!5640\n`;
		expect(readFileSync(path, "utf8")).toBe(first);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(acceptHost(path, { sys: "lab", pubkey: B }, "tester introduced\n sys=x pubkey=y", SELF)).toBe("lab");
		expect(readFileSync(path, "utf8")).toBe(`${first}\n# tester introduced sys=x pubkey=y\nsys=lab pubkey=${B}\n`);
		expect(parseHosts(readFileSync(path, "utf8"), SELF)).toMatchObject({
			hosts: [
				{ sys: "far", pubkey: A, addrs: ["tcp!192.0.2.7!5640"], offer: [] },
				{ sys: "lab", pubkey: B, addrs: [], offer: [] },
			],
			problems: [],
		});
	});

	it("keeps an entry of its own, and is not written when that would not count", () => {
		const path = file();
		const own = `sys=lab pubkey=${A}\n\toffer=*\n`;
		writeFileSync(path, own, { mode: 0o600 });
		expect(acceptHost(path, { sys: "far", pubkey: A }, "x", SELF)).toBe("lab");
		const no = (h: { sys: string; pubkey: string; addr?: string }, why: string) =>
			expect(() => acceptHost(path, h, "x", SELF), why).toThrow(why);
		no({ sys: "lab", pubkey: B }, "there is a computer called lab already");
		no({ sys: "My Mac", pubkey: B }, "a computer's name has lowercase letters");
		no({ sys: "far", pubkey: SELF }, "sys=far has this computer's own key");
		chmodSync(path, 0o666);
		no({ sys: "far", pubkey: B }, "another user could write it");
		expect(readFileSync(path, "utf8")).toBe(own);
		expect(sysProblem("far", parseHosts(own).hosts)).toBeUndefined();
		mkdirSync(`${path}.d`);
		expect(() => acceptHost(`${path}.d`, { sys: "far", pubkey: B }, "x", SELF)).toThrow("cannot read it");
	});
});

describe("the question", () => {
	const ask: ComputerAsk = {
		by: "tester",
		on: "lab",
		agent: "mac",
		pubkey: "a".repeat(64),
		addr: "tcp!192.0.2.7!5640",
		listens: true,
		sys: "pc-aaaaaa",
		wrong: (sys) => (sys === "lab" ? "there is a computer called lab already" : undefined),
		file: "/home/me/.pi/agent/ndb/hosts",
		text: "@worker-1, @mac knows macOS",
	};
	/** The user picks these, in turn, and types `typed`. */
	const answers = async (
		picks: string[],
		typed: (string | undefined)[] = [],
		signal = new AbortController().signal,
	) => {
		const seen: { titles: string[]; labels: string[][]; notes: string[] } = { titles: [], labels: [], notes: [] };
		const ui = {
			select: async (title: string, labels: string[]) => {
				seen.titles.push(title);
				seen.labels.push(labels);
				const pick = picks.shift();
				return pick === undefined ? undefined : labels.find((l) => l.startsWith(pick));
			},
			input: async () => typed.shift(),
			notify: (text: string) => void seen.notes.push(text),
		};
		return { said: await askComputer(ui, ask, signal), ...seen };
	};

	it("shows the computer's key and address, what a yes means, and the agent's words last", () => {
		const text = computerText(ask);
		expect(text.split("\n")[0]).toBe(
			"@tester, on lab, introduces mac, an agent on a computer that you have not accepted. Accept that computer?",
		);
		expect(text).toContain(`\nIts key: ${ask.pubkey}\nIts address: ${ask.addr}\n`);
		expect(text).toContain("it is added to /home/me/.pi/agent/ndb/hosts as pc-aaaaaa");
		expect(text).toContain("it can use nothing of yours");
		expect(text.endsWith(`\nWhat @tester wrote:\n${ask.text}`)).toBe(true);
		// The words cannot move the cursor, nor fill the screen.
		const loud = computerText({ ...ask, text: `\u001b[2J\u202e${"x".repeat(5000)}` });
		for (const c of ["\u001b", "\u202e"]) expect(loud).not.toContain(c);
		expect(loud.length).toBeLessThan(2000);
		const { addr: _, ...hidden } = ask;
		expect(computerText(hidden)).toContain("\nIts address: it gives none\n");
		expect(computerText(hidden)).toContain("\n- that computer connects to this one, since it gives no address");
		expect(computerText({ ...hidden, listens: false })).toContain("one of the two has to listen first");
	});

	it("is put off by Enter and by Escape, and accepts only what was picked", async () => {
		expect(computerChoices(ask)[0]![1]).toMatch(/^Decide later/);
		expect((await answers(["Decide later"])).said).toBeUndefined();
		expect((await answers([])).said).toBeUndefined();
		// What is picked as the run ends does not count.
		expect((await answers(["Accept it"], [], AbortSignal.abort())).said).toBeUndefined();
		expect((await answers(["Accept it"])).said).toEqual({ accept: true, sys: "pc-aaaaaa" });
		expect((await answers(["No  ·"])).said).toEqual({ accept: false });
		expect((await answers(["No, and take no more"])).said).toEqual({ accept: false, noMore: true });
		const why = await answers(["No, and tell @tester why", "No, and tell @tester why"], [undefined, " not now "]);
		expect(why.said).toEqual({ accept: false, reason: "not now" });
		expect(why.titles).toHaveLength(2);
	});

	it("takes the name that the user has for that computer", async () => {
		const { said, titles, labels, notes } = await answers(
			["Call it", "Call it", "Call it", "Accept it"],
			["lab", " attic ", undefined],
		);
		expect(said).toEqual({ accept: true, sys: "attic" });
		expect(notes).toEqual(['Not "lab": there is a computer called lab already.']);
		expect(titles[2]).toContain("as attic, and:");
		expect(labels[2]![2]).toBe("Accept it, as attic  · adds it to /home/me/.pi/agent/ndb/hosts");
	});
});
