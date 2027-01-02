// The agents of another computer (src/remote), used as this host's own: two hosts in one process, each
// with an agent folder of its own, connected through 127.0.0.1. test/remote-link.test.ts has the
// connection itself, and test/remote-names.test.ts the hosts file and the names.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authFor } from "../src/board/files.ts";
import { agentsUp, letterText } from "../src/board/outside.ts";
import { whoisText } from "../src/contacts.ts";
import { eventOf, makeKey, postTemplate, publicKeyOf, Signer, signerOf, verifyEvent } from "../src/identity.ts";
import { cardContent, signCard } from "../src/introduction.ts";
import { changeText, giveKey, signChange } from "../src/keys/changes.ts";
import { changesPath } from "../src/keys/revoked.ts";
import { attrValue, attrValues, Ndb } from "../src/ndb.ts";
import { Client } from "../src/ninep/client.ts";
import { OREAD, OWRITE } from "../src/ninep/fcall.ts";
import { NONE, Server } from "../src/ninep/server.ts";
import { dir, type Node, textFile } from "../src/ninep/tree.ts";
import { loadPolicy } from "../src/policy.ts";
import { dialTls, listenTls } from "../src/remote/channel.ts";
import { AGENTS_MAX, LIST_MAX } from "../src/remote/offer.ts";
import { cardFrom, LETTERS_A_MINUTE, LINKS_MAX } from "../src/remote/peer.ts";
import type { Lookup } from "../src/remote/resolve.ts";
import { Remote } from "../src/remote/service.ts";
import type { BoardEntry } from "../src/types.ts";
import { newHost, type Run, startRun, until } from "./helpers/run.ts";

const K = (c: string) => c.repeat(64);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** The waits of the connections, short. */
const FAST = { tickMs: 20, answerMs: 2000, againMs: 100, listMs: 10, quiet: 75, dialMs: 20, dialMostMs: 100 };

type Computer = ReturnType<typeof computer>;

/** A computer: an agent folder, its user's key, and the connections its hosts file says. */
function computer(times: Partial<typeof FAST> = {}) {
	const h = newHost();
	cleanups.push(() => h.remove());
	const notices: string[] = [];
	const told: BoardEntry[] = [];
	const session = (
		lookup: Lookup = async (name) => {
			throw new Error(`no test asks the DNS, such as for ${name}`);
		},
	) => {
		const r = new Remote({
			env: h.env,
			notify: (text) => notices.push(text),
			userPost: (e) => told.push(e),
			lookup,
			times: { ...FAST, ...times },
		});
		cleanups.push(() => r.stop());
		return r;
	};
	const at = (id: string) => agentsUp(h.registry).find((x) => x.id === id)!.addr;
	return {
		...h,
		at,
		/** The files at the address where the registry says that `id` answers. */
		async dialAt(id: string, who = NONE): Promise<Client> {
			const addr = at(id);
			const auth = who === NONE ? {} : { auth: authFor(signerOf(who, h.env), addr) };
			const c = await Client.dial(addr, { uname: who, ...auth });
			cleanups.push(() => c.close());
			return c;
		},
		notices,
		told,
		key: makeKey("user", h.env),
		remote: session(),
		/** Another Pi session of the same user. */
		session,
		accept: (text: string) => writeFileSync(join(h.dir, "ndb", "hosts"), text, { mode: 0o600 }),
		/** The names of the agents that are up, as /swarm agents lists them. */
		names: () => h.registry.entries().map((e) => attrValue(e, "agent")),
		async run(ids: string[], opts: Parameters<typeof startRun>[2] = {}): Promise<Run> {
			const r = await startRun(h, ids, opts);
			cleanups.push(() => r.end());
			return r;
		},
	};
}

/**
 * Two computers whose users accept each other. `b` listens, and offers its agents unless `offer` says
 * otherwise; `a`, which has no address and offers nothing, dials it. They call each other lab and home.
 */
async function connected(a: Computer, b: Computer, offer = "\toffer=*\n"): Promise<void> {
	b.accept(`listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n${offer}`);
	await b.remote.start();
	a.accept(`sys=lab pubkey=${b.key} addr=${b.remote.listening}\n`);
	await a.remote.start();
	await until(() => a.notices.some((n) => n.startsWith("lab is connected")));
}

const nextTurns = () => new Promise((r) => setTimeout(r, 60));

/** A connection of `a` with `b` of the test's own, on which it asks as the other computer's program does. */
async function wire(a: Computer, b: Computer): Promise<Client> {
	const signal = AbortSignal.timeout(3000);
	const signer = signerOf("user", a.env);
	const c = await Client.over(await dialTls(b.remote.listening!, { signer, pubkey: b.key, way: "ask", signal }), {
		uname: "user",
	});
	cleanups.push(() => c.close());
	return c;
}

/** The first list of agents that `c` gives. */
async function readList(c: Client): Promise<string> {
	const fid = await c.walk("ndb");
	await c.open(fid, OREAD);
	for (let text = ""; ; ) {
		text += Buffer.from(await c.read(fid, 0)).toString("utf8");
		if (/(^|\n)end=\d+\n\n$/.test(text)) return text;
	}
}

/** A post signed by `signer`, as a letter carries it. */
const post = (signer: Signer, text: string) =>
	signer.sign(
		postTemplate(
			{ kind: "message", text, to: [], created_at: Math.floor(Date.now() / 1000) },
			() => undefined,
			() => undefined,
		),
	);

/** A wire to `dial` through a port of its own, which can hold what is sent without closing anything. */
async function relay(dial: string): Promise<{ dial: string; hold(on: boolean): void }> {
	const port = Number(dial.split("!")[2]);
	const socks = new Set<Socket>();
	let held = false;
	const server = createServer((near) => {
		const far = netConnect(port, "127.0.0.1");
		for (const s of [near, far]) {
			socks.add(s);
			s.on("error", () => {});
			s.on("close", () => {
				socks.delete(s);
				// While it is held, neither end hears that the other closed.
				if (!held) (s === near ? far : near).destroy();
			});
			s.on("data", (d) => {
				if (!held) (s === near ? far : near).write(d);
			});
		}
	});
	await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
	cleanups.push(() => {
		for (const s of socks) s.destroy();
		server.close();
	});
	return {
		dial: `tcp!127.0.0.1!${(server.address() as { port: number }).port}`,
		hold(on) {
			held = on;
		},
	};
}

describe("the agents of an accepted computer", () => {
	it("are found as this host's own are, at an address of this host", async () => {
		const [a, b] = [computer(), computer()];
		await b.run(["coordinator", "tester"]);
		await connected(a, b);
		const here = await a.run(["worker-1"]);
		// In the registry, which /swarm agents and any ndbquery read. The coordinator is not offered.
		expect(a.names().sort()).toEqual(["tester", "worker-1"]);
		const [found] = new Ndb(a.registry.root).search("agent", "tester");
		const addr = attrValue(found!.entry, "addr")!;
		expect(addr).toMatch(/^unix!.*\/swarmfs-\w+\/swarm$/);
		expect(existsSync(addr.slice("unix!".length))).toBe(true);
		expect(agentsUp(b.registry).map((x) => x.addr)).not.toContain(addr);
		expect(attrValue(found!.entry, "pubkey")).toBe(publicKeyOf("tester", b.env));
		// cs, in the run's files, and by what an agent can do.
		const c = await here.dial();
		expect(await c.ask("cs", "a2a!tester")).toBe(`${addr} tester\n`);
		expect((await c.ask("cs", "!skill=worker")).split("\n").sort()).toContain(
			`agent=tester addr=${addr} tenant=tester`,
		);
		// whois, before it has posted here.
		const known = whoisText("tester", { text: (await here.member("worker-1").contact("tester")) ?? "" }, []);
		expect(known).toMatch(/^@tester is not in this run, but you can write to it as you write to a member/);
		expect(known).toContain(publicKeyOf("tester", b.env)!.slice(0, 8));
		// Nothing an agent sees of it has the other computer's address or name.
		for (const text of [known, await c.readText("agents/tester/card")]) expect(text).not.toMatch(/lab|tcp!|sys=/);
	});

	it("have the files of a local agent, at their address and in every run", async () => {
		const [a, b] = [computer(), computer()];
		let doing = "running the tests";
		const there = await b.run(["tester"], { status: () => doing });
		await connected(a, b);
		const here = await a.run(["worker-1"]);
		const [run, own] = [await here.dial(), await a.dialAt("tester")];
		const theirs = await there.dial();
		const files = ["card", "signed", "status", "post", "ctl"];
		expect((await run.readdir("agents/tester")).map((d) => d.name)).toEqual(files);
		expect((await own.readdir("agents/tester")).map((d) => d.name)).toEqual(files);
		expect((await run.readdir("agents")).map((d) => d.name)).toEqual(["worker-1", "tester"]);
		expect(await run.readText("agents/tester/status")).toBe(await theirs.readText("agents/tester/status"));
		doing = "writing the report";
		await until(async () => /writing the report/.test(await own.readText("agents/tester/status")));
		// The card says what the agent says of itself, and where it is reached from here.
		const card = await own.readText("agents/tester/card");
		expect(card).toContain('description="The worker of a swarmfs team: brief of tester"');
		expect(await run.readText("agents/tester/card")).toBe(card);
		await expect(own.ask("agents/tester/ctl", "read")).rejects.toThrow("permission denied");
	});

	it("get posts and answer them, each signed by its author's own key and checked", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["tester", "helper"]);
		await connected(a, b);
		const here = await a.run(["worker-1", "worker-2"]);
		const { entry } = await here.member("worker-1").post({ text: "@tester, please test the parser", kind: "result" });
		const got = await there.postBy("worker-1");
		expect(got).toMatchObject({ to: ["tester"], kind: "result", text: "@tester, please test the parser" });
		expect(eventOf(got)).toEqual(eventOf(entry));
		expect(eventOf(got)!.pubkey).toBe(publicKeyOf("worker-1", a.env));
		expect(verifyEvent(eventOf(got)!)).toBeUndefined();
		expect([there.board.unreadFor("tester"), there.board.unreadFor("helper")]).toEqual([[got.seq], []]);
		// The author can be answered, though its computer offers nothing: by the name it has there.
		await there.member("tester").post({ to: ["worker-1"], ref: got.seq, text: "it passes" });
		const back = await here.postBy("tester");
		expect(back).toMatchObject({ to: ["worker-1"], ref: entry.seq, text: "it passes" });
		expect(eventOf(back)!.pubkey).toBe(publicKeyOf("tester", b.env));
		expect(here.board.unreadFor("worker-1")).toEqual([back.seq]);
		expect(here.board.entries.filter((e) => e.from === "system")).toEqual([]);
	});

	it("take work on and hand it on there, and who asked first has the result, from one it is not offered", async () => {
		const [home, lab] = [computer(), computer()];
		const there = await lab.run(["tester", "helper"]);
		await connected(home, lab, "\toffer=tester\n");
		const run = await home.run(["coordinator", "worker-1"]);
		const task = run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Test the parser" }).seq;
		const worker = run.member("worker-1");
		await worker.post({ to: ["tester"], kind: "brief", whole: true, ref: task, text: "You have a Mac" });
		const got = await there.postBy("worker-1");
		expect(got.text).toContain("Test the parser");
		await there.member("tester").post({ to: ["helper"], kind: "brief", whole: true, ref: got.seq, text: "You do it" });
		// Who has it now is not among the agents that home may write to, and has no name there yet.
		const on = await run.postBy("tester");
		expect(await run.status(on.seq)).toMatchObject({ parent: "2", whole: "yes", state: "submitted" });
		expect((await run.status(2)).why).toBe(`@tester handed it on to an agent elsewhere (task ${on.seq})`);

		await there.member("helper").post({ kind: "result", text: "It passes" });
		const back = await run.postBy("helper");
		expect(back).toMatchObject({ text: "It passes", kind: "result" });
		expect(run.board.unreadFor("coordinator")).toEqual([back.seq]);
		for (const n of [task, 2, on.seq])
			expect(await run.status(n)).toMatchObject({ state: "completed", post: String(back.seq) });
		await nextTurns();
		expect(run.board.entries.filter((e) => e.from === "system")).toEqual([]);
	});

	it("have their result passed on by whoever handed the work on, to a third computer that asked for it", async () => {
		const [home, lab, far] = [computer(), computer(), computer()];
		const [run, there, first] = [await home.run(["worker-1"]), await lab.run(["tester"]), await far.run(["lead"])];
		for (const c of [lab, far]) {
			c.accept(`listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${home.key}\n\toffer=*\n`);
			await c.remote.start();
		}
		const hosts = [`sys=lab pubkey=${lab.key} addr=${lab.remote.listening}`];
		hosts.push(`sys=far pubkey=${far.key} addr=${far.remote.listening}\n\toffer=worker-1`);
		home.accept(`${hosts.join("\n\n")}\n`);
		await home.remote.start();
		await until(() => ["tester", "lead"].every((id) => home.names().includes(id)) && far.names().includes("worker-1"));

		await first.member("lead").post({ to: ["worker-1"], kind: "brief", text: "Test the parser" });
		const got = await run.postBy("lead");
		const worker = run.member("worker-1");
		await worker.post({ to: ["tester"], kind: "brief", whole: true, ref: got.seq, text: "You do it" });
		const on = await there.postBy("worker-1");
		await there.member("tester").post({ kind: "result", ref: on.seq, text: "It passes" });
		// home takes tester's post for its own run. To far it sends the posts of its own agents alone.
		const back = await run.postBy("tester");
		expect(await run.status(got.seq)).toMatchObject({ state: "completed", post: String(back.seq) });
		expect(await run.postBy("system")).toMatchObject({
			to: ["worker-1"],
			text: `#${back.seq} did not reach @lead: only its author's own computer can send it there. @worker-1 had that work first: post its result to @lead`,
		});
		await worker.post({ to: ["lead"], kind: "result", ref: got.seq, text: "tester says it passes" });
		await first.postBy("worker-1", "tester says it passes");
		expect(await first.status(1)).toMatchObject({ state: "completed" });
	});

	it("cannot give work back to one here that had it, and are told so on their own board", async () => {
		const [home, lab] = [computer(), computer()];
		const there = await lab.run(["tester", "helper"]);
		await connected(home, lab);
		const run = await home.run(["coordinator", "worker-1"]);
		run.board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "Write the parser" });
		await run.member("worker-1").post({ to: ["tester"], kind: "brief", ref: 1, text: "Test it" });
		const got = await there.postBy("worker-1");
		const tester = there.member("tester");
		// The part is for the one it asks alone: whoever asked for the whole is not asked for it.
		const part = await tester.post({ to: ["helper"], kind: "brief", ref: got.seq, text: "Test the errors" });
		expect(part.entry.to).toEqual(["helper"]);
		// helper never heard of worker-1's task, and is still held to who had the work before.
		await expect(
			there.member("helper").post({ to: ["worker-1"], kind: "brief", whole: true, ref: 2, text: "Test this for me" }),
		).rejects.toThrow(
			"@worker-1 had this work before you, and nobody gets the same work twice: #2 went from an agent elsewhere to @worker-1 to @tester to you.",
		);
	});

	it("take the user's posts through their post file, in a run and at their own address, and answer them there", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["tester"]);
		await connected(a, b);
		const here = await a.run(["worker-1"]);
		// `echo hi > agents/tester/post`, in the run's files as the user.
		const run = await here.dial("user");
		await run.writeFile("agents/tester/post", "hi\n");
		expect(await run.readText("agents/tester/post")).toMatch(/^Seq: 1\n/);
		// Two computers each have a user: the other's has its computer's name after its own.
		const got = await there.postBy("user-home");
		expect(got).toMatchObject({ to: ["tester"], text: "hi" });
		await there.member("tester").post({ to: ["user-home"], ref: got.seq, text: "hello" });
		expect(await here.postBy("tester")).toMatchObject({ to: ["user"], ref: 1, text: "hello" });

		// The same with no run here at all, at the address the registry has for the agent.
		const own = await a.dialAt("tester", "user");
		await own.writeFile("agents/tester/post", "are you done?\n");
		expect(await own.readText("agents/tester/post")).toMatch(/^Seq: 1\n/);
		const asked = await there.postBy("user-home", "are you done?");
		await there.member("tester").post({ to: ["user-home"], ref: asked.seq, text: "yes" });
		await until(() => a.told.length);
		expect(a.told).toMatchObject([{ from: "tester", to: ["user"], ref: 1, text: "yes" }]);
		expect(await own.readText("board/2")).toMatch(/From: tester\nTo: user\n/);
		// Anyone else only reads there.
		const other = await a.dialAt("tester");
		await expect(other.writeFile("agents/tester/post", "x")).rejects.toThrow(/permission denied/);
	});
});

describe("two computers with an agent of one name", () => {
	it("keep them apart: this host's own has the name, and the other its computer's name after it", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["worker-1", "tester"]);
		// This host has a worker-1 of its own, up or not.
		makeKey("worker-1", a.env);
		await connected(a, b);
		expect(a.names().sort()).toEqual(["tester", "worker-1-lab"]);
		const here = await a.run(["worker-1", "worker-2"]);
		const c = await here.dial();
		const key = { own: publicKeyOf("worker-1", a.env)!, far: publicKeyOf("worker-1", b.env)! };
		expect(await c.ask("cs", "a2a!worker-1")).toBe(`${here.addr} worker-1\n`);
		expect(await c.ask("cs", "a2a!worker-1-lab")).toBe(`${a.at("worker-1-lab")} worker-1-lab\n`);
		expect(await c.readText("contacts/worker-1")).toContain(`pubkey=${key.own}`);
		expect(await c.readText("contacts/worker-1-lab")).toContain(`pubkey=${key.far}`);
		expect(await c.readText("agents/worker-1-lab/status")).toMatch(/^agent=worker-1-lab role=worker /);
		// Each gets its own posts, and is itself on the board that it answers on.
		const me = here.member("worker-2");
		await me.post({ to: ["worker-1"], text: "for the one here" });
		await me.post({ text: "@worker-1-lab, this is for you" });
		const got = await there.postBy("worker-2");
		expect(got).toMatchObject({ to: ["worker-1"], text: "@worker-1-lab, this is for you" });
		await there.member("worker-1").post({ to: ["worker-2"], ref: got.seq, text: "thanks" });
		expect(await here.postBy("worker-1-lab")).toMatchObject({ to: ["worker-2"], text: "thanks" });
		expect(there.board.entries.map((e) => e.text)).not.toContain("for the one here");

		// The two worker-1s write to each other: on each board, the one from elsewhere is the other name.
		await here.member("worker-1").post({ to: ["worker-1-lab"], text: "hello, namesake" });
		expect(await there.postBy("worker-1-home")).toMatchObject({ to: ["worker-1"], text: "hello, namesake" });
	});

	it("give the name to this host's own when it makes an agent called that later", async () => {
		// No list comes again while nothing changes there: the new name is this host's doing.
		const slow = { againMs: 60_000, quiet: 10_000 };
		const [a, b] = [computer(slow), computer(slow)];
		const there = await b.run(["tester"]);
		await connected(a, b);
		expect(a.names()).toEqual(["tester"]);
		const here = await a.run(["worker-1", "tester"]);
		await until(() => a.names().includes("tester-lab"));
		expect(a.names().sort()).toEqual(["tester", "tester-lab", "worker-1"]);
		const c = await here.dial();
		expect(await c.ask("cs", "a2a!tester")).toBe(`${here.addr} tester\n`);
		await here.member("worker-1").post({ to: ["tester-lab"], text: "it is you I mean" });
		await there.postBy("worker-1");
	});
});

describe("a computer that goes away", () => {
	it("takes its agents with it, says why, and brings them back at the same address", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["tester"]);
		await connected(a, b);
		const port = b.remote.listening!;
		const here = await a.run(["worker-1"]);
		await here.member("worker-1").post({ to: ["tester"], text: "one" });
		await there.postBy("worker-1");
		await there.member("tester").post({ to: ["worker-1"], text: "two" });
		await here.postBy("tester");
		const addr = a.at("tester");
		const [run, own] = [await here.dial(), await a.dialAt("tester")];
		// One read of a file that waits for more, and one of a file that does not.
		const events = own.walk("board/events").then(async (fid) => {
			await own.open(fid, OREAD);
			return own.read(fid, 0);
		});
		events.catch(() => {});
		await own.readText("agents/tester/status");

		await b.remote.stop();
		await until(() => a.notices.at(-1)?.startsWith("lab does not answer any more"));
		await until(() => !a.names().includes("tester"));
		// As a local agent that is gone: no address, no files in the run, and whois knows it from its posts.
		await expect(run.ask("cs", "a2a!tester")).rejects.toThrow("tester: no such agent is up");
		expect((await run.readdir("agents")).map((d) => d.name)).toEqual(["worker-1"]);
		await expect(run.readText("agents/tester/status")).rejects.toThrow("file does not exist");
		const known = whoisText("tester", { text: (await here.member("worker-1").contact("tester")) ?? "" }, []);
		expect(known).toMatch(/^@tester is not in this run. It has posted on this board, and it is not up now/);
		// A post to it is on the board here, and says that it did not arrive.
		const { entry } = await here.member("worker-1").post({ to: ["tester"], text: "three" });
		expect(await here.postBy("system")).toMatchObject({
			to: ["worker-1"],
			ref: entry.seq,
			text: `#${entry.seq} did not reach @tester: it is not up now`,
		});
		// The run there that has the first one need not be over: only the connection is.
		here.outside.look();
		expect([here.outside.isOver(1, "tester"), here.outside.mayAnswer(1)]).toEqual([false, []]);
		// Whoever has its old address open hears why at once, a read that was waiting too.
		const why = /^lab does not answer: (it closed the connection|connection refused|the connection was lost)/;
		await expect(events).rejects.toThrow(why);
		await expect(own.readText("agents/tester/status")).rejects.toThrow(why);
		await expect(Client.dial(addr, { uname: "none" })).rejects.toThrow(why);
		const viaUser = await Client.dial(addr.replace(/swarm$/, "user"), { uname: "me" }).catch((err) => err);
		expect(viaUser.message).toMatch(why);

		b.accept(`listen=${port}\n\nsys=home pubkey=${a.key}\n\toffer=*\n`);
		await b.remote.start();
		await until(() => a.names().includes("tester"));
		expect(a.at("tester")).toBe(addr);
		expect(await own.readText("agents/tester/status")).toMatch(/^agent=tester /);
		await here.member("worker-1").post({ to: ["tester"], text: "four" });
		await there.postBy("worker-1", "four");
	});

	it("is missed when its connection only goes silent, and when a run of it ends", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["tester"]);
		b.accept(`listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n\toffer=*\n`);
		await b.remote.start();
		const wire = await relay(b.remote.listening!);
		a.accept(`sys=lab pubkey=${b.key} addr=${wire.dial}\n`);
		await a.remote.start();
		await until(() => a.names().includes("tester"));
		// Nothing closes: what is sent just does not arrive, as when a computer sleeps or a cable is cut.
		wire.hold(true);
		await until(() => !a.names().includes("tester"));
		await until(() => b.notices.at(-1)?.startsWith("home does not answer any more"));
		wire.hold(false);
		await until(() => a.names().includes("tester"));
		// The computer is there, and its run is not.
		await there.end();
		await until(() => !a.names().includes("tester"));
		expect(a.remote.text()).toContain("connected, and it offers no agent that is up");
	});
});

describe("whom a computer lets in", () => {
	/** What `b` answers a computer with this key: the reason it refuses the connection, or "in". */
	const dial = async (b: Computer, signer: Signer, pubkey = b.key) => {
		const signal = AbortSignal.timeout(3000);
		try {
			(await dialTls(b.remote.listening!, { signer, pubkey, way: "ask", signal })).destroy();
			return "in";
		} catch (err) {
			return (err as Error).message;
		}
	};

	it("is a key its user accepted, and proved; no other, and none reads nothing", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["tester"]);
		await connected(a, b);
		expect(await dial(b, signerOf("user", a.env))).toBe("in");
		expect(await dial(b, Signer.generate())).toBe("it has not accepted this computer's key");
		// Even the key of one of the accepted computer's own agents is not that computer's.
		makeKey("worker-1", a.env);
		expect(await dial(b, signerOf("worker-1", a.env))).toBe("it has not accepted this computer's key");
		// One that says it has the accepted key, and has another.
		const liar = Object.assign(Object.create(Signer.prototype), {
			pubkey: a.key,
			shared: (k: string) => stranger.shared(k),
		});
		const stranger = Signer.generate();
		expect(await dial(b, liar)).toBe("it does not have the key you accepted for it");
		// And one that dialed someone who is not who it thinks.
		expect(await dial(b, signerOf("user", a.env), stranger.pubkey)).toBe(
			"it does not have the key you accepted for it",
		);
		// 9P itself, as none or as anyone, gets no answer.
		await expect(
			Client.dial(b.remote.listening!, { uname: "none", signal: AbortSignal.timeout(3000) }),
		).rejects.toThrow(/closed|ECONNRESET/);
		expect(there.board.entries).toEqual([]);
	});

	it("is up to the user's own file alone: a project cannot open the port or accept a key", async () => {
		const [a, b] = [computer(), computer()];
		await b.run(["tester"]);
		const project = mkdtempSync(join(tmpdir(), "swarm-project-"));
		cleanups.push(() => rmSync(project, { recursive: true, force: true }));
		const line = `listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n\toffer=*\n`;
		mkdirSync(join(project, ".pi", "agent", "ndb"), { recursive: true });
		mkdirSync(join(project, ".pi", "ndb"));
		for (const f of ["agent/ndb/hosts", "ndb/hosts", "hosts"]) writeFileSync(join(project, ".pi", f), line);
		writeFileSync(
			join(project, ".pi", "swarm.json"),
			JSON.stringify({ listen: "tcp!127.0.0.1!0", hosts: line, remote: { listen: "tcp!127.0.0.1!0" } }),
		);
		// The project's settings have nothing of the kind, whatever its file says.
		const policy = loadPolicy(project, () => {}, b.dir);
		expect(JSON.stringify(policy)).not.toMatch(/tcp!|listen|hosts/);
		const cwd = process.cwd();
		process.chdir(project);
		try {
			await b.remote.start();
			await nextTurns();
		} finally {
			process.chdir(cwd);
		}
		expect(b.remote.listening).toBeUndefined();
		expect(b.remote.text()).toContain("nothing listens");
		expect(b.registry.holder("remote")).toBeUndefined();
	});

	it("is only shown the agents it is offered, and nothing of a board", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["coordinator", "tester", "helper"]);
		await connected(a, b, "\toffer=tester\n");
		await there.member("helper").post({ text: "a secret of the team" });
		const c = await wire(a, b);
		const list = await readList(c);
		expect(list.match(/^agent=\S+/gm)).toEqual(["agent=tester"]);
		expect(list).not.toMatch(/addr=|run=|pid=|unix!/);
		expect((await c.readdir("")).map((d) => d.name)).toEqual(["ndb", "agents", "board"]);
		expect((await c.readdir("agents")).map((d) => d.name)).toEqual(["tester"]);
		expect((await c.readdir("agents/tester")).map((d) => d.name)).toEqual(["status", "signed"]);
		expect((await c.readdir("board")).map((d) => d.name)).toEqual(["events"]);
		expect(await c.readText("board/events")).toBe("");
		for (const path of [
			"agents/helper/status",
			"agents/helper/signed",
			"goal",
			"cs",
			"ctl",
			"board/1",
			"contacts",
			"board/events/../1",
		])
			await expect(c.readText(path)).rejects.toThrow(/file does not exist|not a directory/);
	});

	it("takes posts only from the other's agents, for those it is offered, and so many a minute", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["coordinator", "tester", "helper"]);
		await connected(a, b, "\toffer=tester\n");
		await a.run(["worker-1"]);
		const c = await wire(a, b);
		const say = (signer: Signer, to: string, text: string) =>
			c.ask("board/events", letterText({ event: post(signer, text), to: [publicKeyOf(to, b.env)!] }));
		// worker-1 has not written there through its own board, so it is not on its computer's list.
		await expect(say(signerOf("worker-1", a.env), "tester", "hi")).rejects.toThrow(/not on the list of agents/);
		// The other computer cannot speak for an agent of this one.
		await expect(say(signerOf("helper", b.env), "tester", "hi")).rejects.toThrow(/not on the list of agents/);
		const own = await a.dialAt("tester", "user");
		await own.writeFile("agents/tester/post", "hello");
		await there.postBy("user-home");
		const user = signerOf("user", a.env);
		await expect(say(user, "helper", "hi")).rejects.toThrow("it is not up now");
		await expect(say(user, "coordinator", "hi")).rejects.toThrow("it is not up now");
		const forged = { ...post(user, "hi"), content: "bye" };
		const to = [publicKeyOf("tester", b.env)!];
		await expect(c.ask("board/events", letterText({ event: forged, to }))).rejects.toThrow(/signature does not check/);
		// Seven were tried, one of them by the user.
		for (let i = 6; i < LETTERS_A_MINUTE; i++) await say(user, "tester", `number ${i}`);
		await expect(say(user, "tester", "one more")).rejects.toThrow(/over 20 posts in a minute/);
		expect(there.board.entries.filter((e) => e.text === "one more" || e.to.includes("helper"))).toEqual([]);
	});

	it("loses an agent, or everything, as soon as the user takes it back, on the open connection", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["tester", "helper"]);
		await connected(a, b);
		const here = await a.run(["worker-1"]);
		const file = (offer: string) => `listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n${offer}`;
		await until(() => a.names().includes("helper"));
		// helper has written there too, so it could be answered even if it were not offered.
		await here.member("worker-1").post({ to: ["helper"], text: "hi" });
		await there.postBy("worker-1");
		await there.member("helper").post({ to: ["worker-1"], text: "hello" });
		await here.postBy("helper");
		const c = await wire(a, b);
		await c.readText("agents/helper/status");
		b.accept(file("\toffer=tester\n"));
		await until(() => !a.names().includes("helper"));
		expect(a.names()).toContain("tester");
		await expect(c.readText("agents/helper/status")).rejects.toThrow("file does not exist");
		expect(a.notices.filter((n) => n.includes("does not answer"))).toEqual([]);

		b.accept("listen=tcp!127.0.0.1!0\n");
		await until(() => !a.names().includes("tester"));
		await expect(c.readText("agents/tester/status")).rejects.toThrow(/closed/);
		await until(() => a.remote.text().includes("does not answer: it has not accepted this computer's key"));
	});
});

describe("a key that the user revokes", () => {
	it("takes an agent of another computer off, with its posts, and then that computer, on the open connections", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["tester", "helper"]);
		await connected(a, b);
		const here = await a.run(["worker-1"]);
		const ask = async (to: string) =>
			(await here.member("worker-1").post({ to: [to], text: `please test, ${to}` })).entry;
		const asked = await ask("tester");
		const got = await there.postBy("worker-1");
		await ask("helper");

		a.registry.revoked.add(publicKeyOf("tester", b.env)!, { name: "tester" });
		expect(a.names()).not.toContain("tester");
		const { entry } = await there.member("tester").post({ to: ["worker-1"], ref: got.seq, text: "it passes" });
		const why = await until(() => there.outside.missedBy(entry.seq, "worker-1"));
		expect(why).toMatch(/^the user there revoked the key of tester on \d+ \w+ \d{4}$/);
		expect(here.board.entries.filter((e) => e.from !== "worker-1")).toEqual([]);
		await until(() => a.remote.text().includes("lab: its tester is left out: the user revoked the key of @tester"));
		// Nor does it come back with the next lists, while the other one is there as before.
		await until(() => a.names().includes("helper"));
		expect(a.names().sort()).toEqual(["helper", "worker-1"]);
		await expect(ask("tester")).rejects.toThrow("Unknown member @tester");

		a.registry.revoked.add(b.key, { sys: "lab" });
		await until(() => !a.names().includes("helper"));
		expect(a.remote.text()).toContain("- sys=lab is not accepted: its key was revoked on ");
		expect(asked.seq).toBe(1);
	});

	it("ends every connection when it is this computer's own, and nobody can connect with it", async () => {
		const [a, b] = [computer(), computer()];
		await b.run(["tester"]);
		await connected(a, b);
		await until(() => a.names().includes("tester"));
		const at = b.remote.listening!;
		b.registry.revoked.add(b.key, { name: "user" });
		await expect(wire(a, b)).rejects.toThrow();
		await until(() => !a.names().includes("tester"));
		await until(() => b.remote.listening === undefined);
		const signal = AbortSignal.timeout(2000);
		const dialed = dialTls(at, { signer: signerOf("user", a.env), pubkey: b.key, way: "ask", signal });
		await expect(dialed).rejects.toThrow("connection refused");
		expect(b.remote.text()).toMatch(
			/^This computer's key: \w{64}\. It is not believed any more: you revoked your own key on \d+ \w+ \d{4}\. \/swarm new-key user makes a new one\.\n/,
		);
		expect(b.remote.text()).toContain("this computer's own key was revoked on ");
		expect(b.remote.text()).not.toContain("To accept a computer");
	});
});

describe("a new key", () => {
	it("leaves an agent of another computer the name it has here, and those that knew it know it still", async () => {
		const [a, b] = [computer(), computer()];
		// This computer has a tester of its own, so the other's has another name here.
		const here = await a.run(["tester", "worker-1"]);
		const first = await b.run(["tester"]);
		await connected(a, b);
		await until(() => a.names().includes("tester-lab"));
		await here.member("worker-1").post({ to: ["tester-lab"], text: "please test the parser" });
		const got = await first.postBy("worker-1");
		await first.member("tester").post({ to: ["worker-1"], ref: got.seq, text: "which one?" });
		const asked = await here.postBy("tester-lab");
		await first.end();
		await until(() => !a.names().includes("tester-lab"));

		const old = publicKeyOf("tester", b.env)!;
		const { pubkey } = giveKey("tester", b.env);
		const again = await b.run(["tester"]);
		await until(() => a.names().includes("tester-lab"));
		expect(a.names().filter((n) => n?.startsWith("tester"))).toHaveLength(2);
		expect(attrValue(a.registry.search("agent", "tester-lab")[0]!.entry, "pubkey")).toBe(pubkey);
		// The other computer gave what the old key signed, and it is kept here by the name that the agent has here.
		const kept = readFileSync(changesPath(a.dir), "utf8");
		expect(kept).toMatch(new RegExp(`^was=${old} pubkey=${pubkey} changed=\\S+ sig=\\S+ name=tester sys=lab\\n$`));
		expect(readFileSync(join(a.dir, "ndb", "names"), "utf8")).toBe(
			`name=tester-lab agent=tester sys=lab pubkey=${pubkey}\n`,
		);
		await here.member("worker-1").post({ to: ["tester-lab"], ref: asked.seq, text: "the one for ndb" });
		expect(await again.postBy("worker-1", "the one for ndb")).toMatchObject({ to: ["tester"] });
		const known = (await here.member("worker-1").contact("tester-lab")) ?? "";
		expect(whoisText("tester-lab", { text: known }, [])).toMatch(
			/@tester-lab changed its key on \d+ \w+ \d{4}\. The old one signed that this one is its own, so it is the same agent\./,
		);
	});

	it("of a computer's user is accepted by no other computer, until that one's user writes it in their file", async () => {
		const [a, b] = [computer(), computer()];
		await b.run(["tester"]);
		await connected(a, b);
		await until(() => a.names().includes("tester"));
		const { pubkey } = giveKey("user", a.env);
		await until(() => !a.names().includes("tester"));
		await until(() => /lab \(key \w+…\): does not answer: /.test(a.remote.text()));
		expect(a.remote.text()).toContain(`This computer's key: ${pubkey}`);
		// Though it holds what the old key signed, nothing there takes the new one in its place.
		await nextTurns();
		expect(b.remote.text()).toContain("home (key");
		expect(existsSync(changesPath(b.dir))).toBe(false);
		expect(a.names()).toEqual([]);

		const at = b.remote.listening!.split("!").at(-1);
		b.accept(`listen=tcp!127.0.0.1!${at}\n\nsys=home pubkey=${pubkey}\n\toffer=*\n`);
		await until(() => a.names().includes("tester"));
		await until(() => b.remote.text().includes(`home (key ${pubkey.slice(0, 8)}…): connected`));
	});
});

describe("a post cut on its way", () => {
	it("is not sent half written, and says so when it did not arrive", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["tester"]);
		b.accept(`listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n\toffer=*\n`);
		await b.remote.start();
		const line = await relay(b.remote.listening!);
		a.accept(`sys=lab pubkey=${b.key} addr=${line.dial}\n`);
		await a.remote.start();
		await until(() => a.names().includes("tester"));
		// The writer is gone before it closes the file: nothing of it was a post.
		const own = await a.dialAt("tester", "user");
		const fid = await own.walk("agents/tester/post");
		await own.open(fid, OWRITE);
		await own.write(fid, 0, Buffer.from("delete everything "));
		own.close();
		await nextTurns();
		expect(there.board.entries).toEqual([]);
		// The connection is cut while the post is on its way.
		const here = await a.run(["worker-1"]);
		line.hold(true);
		const { entry } = await here.member("worker-1").post({ to: ["tester"], text: "did you get it?" });
		const notice = await here.postBy("system");
		expect(notice).toMatchObject({ to: ["worker-1"], ref: entry.seq });
		expect(notice.text).toMatch(/^#1 did not reach @tester: lab (does not answer: |did not answer in )/);
		expect(there.board.entries).toEqual([]);
	});
});

describe("the connections", () => {
	it("are one Pi session's, and another's when that one ends", async () => {
		const [a, b] = [computer(), computer()];
		await b.run(["tester"]);
		await connected(a, b);
		const second = a.session();
		await second.start();
		await nextTurns();
		expect(second.text()).toMatch(/Another Pi session \(process \d+\) keeps the connections/);
		expect(second.text()).toContain("lab (key");
		expect(second.text()).toContain("its agents here are @tester");
		const addr = a.at("tester");
		await a.remote.stop();
		await until(() => a.names().includes("tester") && a.at("tester") !== addr);
		expect(second.text()).toContain("connected, and its agents here are @tester");
	});

	it("can all be dialed by one end, and by both at once", async () => {
		// `a` has no address, as a laptop at home. It offers an agent, and `b` finds and uses it.
		const [a, b] = [computer(), computer()];
		b.accept(`listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n`);
		await b.remote.start();
		a.accept(`sys=lab pubkey=${b.key} addr=${b.remote.listening}\n\toffer=worker-1\n`);
		await a.remote.start();
		const here = await a.run(["worker-1"], { status: () => "at home" });
		const there = await b.run(["tester"]);
		await until(() => b.names().includes("worker-1"));
		expect(await (await there.dial()).readText("agents/worker-1/status")).toContain('activity="at home"');
		await there.member("tester").post({ to: ["worker-1"], text: "hi" });
		await here.postBy("tester");
		// Both have an address now, and each dials the other: it stays one computer, with one address.
		const [c, d] = [computer(), computer()];
		for (const x of [c, d]) x.accept("listen=tcp!127.0.0.1!0\n");
		for (const x of [c, d]) await x.remote.start();
		await Promise.all([c.run(["left"]), d.run(["right"])]);
		c.accept(`listen=tcp!127.0.0.1!0\n\nsys=dd pubkey=${d.key} addr=${d.remote.listening}\n\toffer=*\n`);
		d.accept(`listen=tcp!127.0.0.1!0\n\nsys=cc pubkey=${c.key} addr=${c.remote.listening}\n\toffer=*\n`);
		await until(() => c.names().includes("right") && d.names().includes("left"));
		await nextTurns();
		expect([c.names().sort(), d.names().sort()]).toEqual([
			["left", "right"],
			["left", "right"],
		]);
		expect([...c.notices, ...d.notices].filter((n) => n.includes("does not answer"))).toEqual([]);
	});

	it("are so many from one computer: a new one takes the place of the oldest", async () => {
		const [a, b] = [computer(), computer()];
		b.accept(`listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n\toffer=*\n`);
		await b.remote.start();
		const wires: Client[] = [];
		for (let i = 0; i < LINKS_MAX + 2; i++) wires.push(await wire(a, b));
		const works = () =>
			Promise.all(
				wires.map((c) =>
					c.readdir("agents").then(
						() => true,
						() => false,
					),
				),
			);
		await until(async () => (await works()).filter(Boolean).length === LINKS_MAX);
		expect(await works()).toEqual([false, false, true, true, true, true]);
	});

	it("find a computer by a name, in ndb first and then in the DNS, and still know it by its key", async () => {
		const [a, b, other] = [computer(), computer(), computer()];
		await b.run(["tester"]);
		b.accept(`listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n\toffer=*\n`);
		other.accept(`listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n\toffer=*\n`);
		await Promise.all([b.remote.start(), other.remote.start()]);
		const port = (c: Computer) => c.remote.listening!.split("!")[2];
		const asked: string[] = [];
		const dns = a.session(async (name) => {
			asked.push(name);
			return ["127.0.0.1"];
		});
		// The DNS sends it to a computer that is not the one: no name makes it that one.
		a.accept(`sys=lab pubkey=${b.key} addr=tcp!lab.example!${port(other)}\n`);
		await dns.start();
		await until(
			() => dns.text().includes("it does not have the key you accepted for it"),
			"the wrong computer refused",
		);
		expect(asked[0]).toBe("lab.example");
		a.accept(`sys=lab pubkey=${b.key} addr=tcp!lab.example!${port(b)}\n`);
		await until(() => a.names().includes("tester"));
		// What ndb says is not asked of the DNS.
		await dns.stop();
		asked.length = 0;
		a.accept(`sys=lab pubkey=${b.key} addr=tcp!lab.example!${port(b)}\n\ndom=lab.example ip=127.0.0.1\n`);
		await dns.start();
		await until(() => a.names().includes("tester"));
		expect(asked).toEqual([]);
	});
});

describe("the hosts file", () => {
	it("is explained, with this computer's key, before there is one, and nothing happens until there is", async () => {
		const [a, b] = [computer(), computer()];
		await a.remote.start();
		await nextTurns();
		const text = a.remote.text();
		expect(text).toContain(`This computer's key: ${a.key}`);
		expect(text).toContain("No other computer is accepted, and nothing listens: there is no ");
		expect(text).toContain(`sys=<a name for this computer>\n\tpubkey=${a.key}\n\toffer=*`);
		expect([existsSync(a.remote.path), a.registry.holder("remote"), a.notices]).toEqual([false, undefined, []]);
		// The key is made when the user asks for it, not before.
		const fresh = newHost();
		cleanups.push(() => fresh.remove());
		const r = new Remote({ env: fresh.env });
		await r.start();
		expect(publicKeyOf("user", fresh.env)).toBeUndefined();
		expect(r.text()).toContain("This computer's key: ");
		expect(r.text()).toContain(publicKeyOf("user", fresh.env)!);
		// Pi as one program of its own, built with Bun, cannot make these connections: it says so at once.
		expect(r.text()).not.toContain("To put right");
		Object.defineProperty(process.versions, "bun", { value: "1.3.0", configurable: true });
		try {
			expect(r.text()).toMatch(/To put right:\n- this program's runtime has no .*: run Pi with Node/);
		} finally {
			Reflect.deleteProperty(process.versions, "bun");
		}
		// Once it is written, the next /swarm hosts begins, with what is wrong in it.
		a.accept(`listen=tcp!0.0.0.0!5640\n\nsys=lab pubkey=${b.key}\n\nsys=me pubkey=${a.key}\n`);
		await a.remote.start();
		expect(a.remote.text()).toContain("To put right:\n- listen=tcp!0.0.0.0!5640 must be tcp!<ip>!<port>");
		expect(a.remote.text()).toContain("- sys=me has this computer's own key");
		expect(a.remote.text()).toContain("lab (key");
		expect(a.remote.text()).toContain("does not answer: it has not connected to this computer yet");
		expect(a.notices).toHaveLength(2);
	});
});

describe("what comes from another computer", () => {
	/** A computer that `a` accepts, whose program is not swarmfs: it gives this list, in these pieces, and this status and signed card. */
	const hostile = async (
		a: Computer,
		list: () => Uint8Array | Promise<Uint8Array>,
		status = "",
		signed: () => string = () => "",
	) => {
		const signer = Signer.generate();
		let gave = 0;
		let dialed = 0;
		const file = (path: string, read: () => Uint8Array | Promise<Uint8Array>): Node => ({
			...textFile(path, () => ""),
			read: async () => {
				const part = await read();
				gave += part.length;
				return part;
			},
		});
		const server = new Server({
			maxMsize: 1024 * 1024,
			attach: () =>
				dir("/", () => [
					file("/ndb", list),
					dir("/agents", () => [
						dir("/agents/bad", () => [
							textFile("/agents/bad/status", () => status),
							textFile("/agents/bad/signed", signed),
						]),
					]),
				]),
		});
		const l = await listenTls("tcp!127.0.0.1!0", {
			signer,
			accepted: () => true,
			connected(sock, _key, way) {
				if (way !== "ask") return;
				dialed++;
				server.serve(sock);
			},
			connections: 8,
			handshakeMs: 2000,
		});
		cleanups.push(() => l.close());
		a.accept(`sys=lab pubkey=${signer.pubkey} addr=${l.dial}\n`);
		await a.remote.start();
		return { key: signer.pubkey, gave: () => gave, dialed: () => dialed };
	};
	/** A list given once; the reads after it wait for a next one that never comes. */
	const once = (text: string) => {
		let given = false;
		return () => {
			if (given) return new Promise<Uint8Array>(() => {});
			given = true;
			return Buffer.from(text);
		};
	};

	it("is bounded while it is read: a list without an end, and one with too many agents", async () => {
		const a = computer();
		const endless = await hostile(a, () => Buffer.alloc(64 * 1024, "x"));
		await until(() => a.remote.text().includes("does not answer: it gives no list of its agents"));
		await a.remote.stop();
		// Each connection reads one part more than a list may have, and no further.
		expect(endless.dialed()).toBeGreaterThan(0);
		expect(endless.gave()).toBeLessThanOrEqual(endless.dialed() * (LIST_MAX + 2 * 64 * 1024));
		const many = Array.from({ length: AGENTS_MAX + 50 }, (_, i) => `agent=w-${i} pubkey=${Signer.generate().pubkey}\n`);
		const c = computer();
		await hostile(c, once(`${many.join("\n")}\nend=${many.length}\n\n`));
		await until(() => c.names().length > 0);
		expect(c.names()).toHaveLength(AGENTS_MAX);
	});

	it("changes this host's registry only so many times a second", async () => {
		const a = computer();
		const { pubkey } = Signer.generate();
		// A new list at every read, two at a time: the same agent, with another description.
		let n = 0;
		const card = () => `agent=w pubkey=${pubkey} description=${n++}\n\nend=1\n\n`;
		await hostile(a, () => Buffer.from(card() + card()));
		await until(() => n > 6);
		const [from, start] = [n, performance.now()];
		await new Promise((r) => setTimeout(r, 300));
		// A timer may be a little early, and the two lists of a read have each a number before they are taken.
		expect(n - from).toBeLessThanOrEqual((performance.now() - start) / (FAST.listMs - 1) + 2);
	});

	it("is not taken any more once the user cut that computer off, though it came before", async () => {
		// The second list of the one read still waits for its turn when the user takes the computer out.
		const a = computer({ listMs: 500 });
		const { pubkey } = Signer.generate();
		const list = (text: string) => `agent=w pubkey=${pubkey} description=${text}\n\nend=1\n\n`;
		await hostile(a, once(list("one") + list("two")));
		await until(() => a.names().length > 0);
		a.accept("");
		await until(() => a.names().length === 0);
		await new Promise((r) => setTimeout(r, 600));
		expect(a.names()).toEqual([]);
		expect(a.notices.filter((n) => n.includes("is connected"))).toHaveLength(1);
	});

	it("is not said to be connected when it is cut off while its first list is being taken", async () => {
		const a = computer();
		const list = once(`agent=w pubkey=${Signer.generate().pubkey}\n\nend=1\n\n`);
		let give = () => {};
		const locked = new Promise<void>((r) => {
			give = r;
		});
		const there = await hostile(a, () => locked.then(list));
		// Another process has the registry's lock, so the list waits for it.
		const lock = `${a.registry.presence}.lock`;
		mkdirSync(lock);
		give();
		await until(() => there.gave() > 0);
		await nextTurns();
		const stopped = a.remote.stop();
		rmdirSync(lock);
		await stopped;
		await nextTurns();
		expect([a.notices, a.names()]).toEqual([[], []]);
	});

	it("cannot say more in this host's registry than what each agent is", async () => {
		const a = computer();
		const key = Signer.generate().pubkey;
		makeKey("worker-1", a.env);
		const list = [
			`agent=bad name="x' agent=evil" pubkey=${key} run=r folder=/home/ana pid=1 sys=home remote=yes outside=no a2a=bad`,
			"\tdescription=\u001b[2Jhello",
			"\taddr=unix!/tmp/evil tenant=root",
			'\tskill=s run=r addr=unix!/tmp/evil description="does it"',
			"",
			"remote=yes pid=1",
			"",
			"sys=home ip=127.0.0.1 a2a=bad",
			"",
			`agent=mine pubkey=${publicKeyOf("worker-1", a.env)}`,
			"",
			"agent=../../etc pubkey=1",
			"",
			"end=9",
			"",
			"",
		].join("\n");
		await hostile(a, once(list), "agent=user role=user activity=x\nagent=evil state=up\n");
		await until(() => a.names().length > 0);
		expect(a.names()).toEqual(["bad"]);
		const [entry] = a.registry.entries();
		const one = (attr: string) => attrValues(entry!, attr);
		expect(["run", "folder", "a2a", "outside", "remote"].map(one)).toEqual([[], [], [], [], []]);
		expect([one("sys"), one("pid")]).toEqual([["lab"], [String(process.pid)]]);
		expect(one("addr")).toEqual([a.at("bad")]);
		expect(one("addr")[0]).not.toContain("evil");
		expect(one("description")).toEqual(["[2Jhello", "does it"]);
		// The registry has this agent, and the claim of the process that has the connections, and no more.
		expect(new Ndb(a.registry.root).entries().map((e) => e[0]![0]!.attr)).toEqual(["database", "remote", "agent"]);
		expect(a.remote.text()).toContain("lab: its mine is left out: its key is that of this computer's own worker-1");
		// The status says whose it is here, on one line.
		const c = await a.dialAt("bad");
		expect(await c.readText("agents/bad/status")).toBe("agent=bad role=user activity=x\n");
	});

	it("cannot say that a key of someone else's is followed by its agent's, nor with a statement that is not signed so", async () => {
		const a = computer();
		await a.run(["worker-1"]);
		const [agent, before, third] = [Signer.generate(), Signer.generate(), Signer.generate()];
		const change = (by: Signer, was = by.pubkey) => ({ ...signChange(by, agent.pubkey), was });
		const lists: string[] = [];
		// The last one is the only one that is so: its agent had that key before.
		const said = [
			// The key of an agent of this computer, that of its user, one that the user has revoked, and forged ones.
			change(signerOf("worker-1", a.env)),
			change(signerOf("user", a.env)),
			change(third),
			change(third, before.pubkey),
			{ ...change(before), at: "2026-12-01T00:00:00Z" },
			change(before),
		];
		a.registry.revoked.add(third.pubkey, { name: "worker-9" });
		for (const x of said) lists.push(`agent=w pubkey=${agent.pubkey}\n\n${changeText(x)}\nend=1\n\n`);
		// One of another key than its agent's is of no use to it either, and what is no statement is nothing.
		lists.splice(4, 0, `agent=w pubkey=${agent.pubkey}\n\n${changeText(signChange(before, K("e")))}\nend=1\n\n`);
		lists.splice(5, 0, `agent=w pubkey=${agent.pubkey}\n\nwas=x pubkey=${agent.pubkey}\n\nwas=\n\nend=1\n\n`);
		let n = 0;
		await hostile(a, () => {
			const text = lists[n];
			if (text === undefined) return new Promise<Uint8Array>(() => {});
			n++;
			return Buffer.from(text);
		});
		const file = changesPath(a.dir);
		await until(() => n === lists.length && existsSync(file));
		const kept = readFileSync(file, "utf8");
		expect(kept).toBe(changeText({ ...said.at(-1)!, name: "w", sys: "lab" }));
		expect(a.names().sort()).toEqual(["w", "worker-1"]);
	});

	it("cannot be the signed card of someone else, nor one that names a third computer", async () => {
		const a = computer();
		const agent = Signer.generate();
		let given = "";
		const lab = await hostile(a, once(`agent=bad pubkey=${agent.pubkey}\n\nend=1\n\n`), "", () => given);
		await until(() => a.names().length > 0);
		const c = await a.dialAt("bad");
		const read = () => c.readText("agents/bad/signed");
		const card = (by: Signer, computer: string) =>
			signCard(by, cardContent(`agent=bad pubkey=${by.pubkey}\n`, { pubkey: computer }));
		expect(await read()).toBe("");
		const good = card(agent, lab.key);
		given = good;
		expect(await read()).toBe(good);
		for (const other of [card(agent, Signer.generate().pubkey), card(Signer.generate(), lab.key)]) {
			given = other;
			await expect(read()).rejects.toThrow("lab gave the signed card of an agent that is not its bad");
		}
		given = good.replace(lab.key, Signer.generate().pubkey);
		await expect(read()).rejects.toThrow("the signed card does not check");
	});

	it("cannot be the agent of a third one", async () => {
		const [a, b] = [computer(), computer()];
		await b.run(["tester"]);
		await connected(a, b);
		const key = publicKeyOf("tester", b.env)!;
		const signer = Signer.generate();
		const list = textFile("/ndb", () => `agent=tester pubkey=${key}\n\nend=1\n\n`);
		const server = new Server({ attach: () => dir("/", () => [list]) });
		const l = await listenTls("tcp!127.0.0.1!0", {
			signer,
			accepted: () => true,
			connected: (sock, _key, way) => (way === "ask" ? server.serve(sock) : undefined),
			connections: 8,
			handshakeMs: 2000,
		});
		cleanups.push(() => l.close());
		a.accept(
			`sys=lab pubkey=${b.key} addr=${b.remote.listening}\n\nsys=thief pubkey=${signer.pubkey} addr=${l.dial}\n`,
		);
		await until(() =>
			a.remote.text().includes(`thief: its tester is left out: its key is that of tester, an agent of lab`),
		);
		expect(a.names()).toEqual(["tester"]);
		expect(attrValue(a.registry.entries()[0]!, "sys")).toBe("lab");
	});

	it("is cut to what a card needs", () => {
		const evil = [
			[
				{ attr: "agent", val: "worker-1" },
				{ attr: "name", val: 'x"\nagent=evil addr=unix!/tmp/evil\n' },
				{ attr: "run", val: "swarmfs-1" },
				{ attr: "pid", val: "1" },
				{ attr: "sys", val: "home" },
				{ attr: "outside", val: "no" },
				{ attr: "remote", val: "yes" },
			],
			[
				{ attr: "addr", val: "unix!/tmp/evil" },
				{ attr: "tenant", val: "root" },
			],
			[
				{ attr: "description", val: `\u001b[2Jhello\r\n\tskill=x ${"y".repeat(5000)}` },
				{ attr: "a2a", val: "worker-1" },
			],
			[
				{ attr: "skill", val: "s" },
				{ attr: "addr", val: "unix!/tmp/evil" },
				{ attr: "run", val: "r" },
			],
		];
		const card = cardFrom(evil);
		expect(card.supportedInterfaces).toEqual([]);
		expect(card.name).toBe("x' agent=evil addr=unix!/tmp/evil");
		expect(card.description).toMatch(/^\[2Jhello skill=x y+$/);
		expect(card.description).toHaveLength(500);
		expect(card.skills).toMatchObject([{ id: "s", name: "s" }]);
		// Many long skills are more than a card is for: what it is stays, and they go.
		const skill = (i: number) => [
			{ attr: "skill", val: `s${i}` },
			...Array.from({ length: 30 }, () => ({ attr: "example", val: "e".repeat(400) })),
		];
		const big = cardFrom([...evil.slice(0, 1), ...Array.from({ length: 30 }, (_, i) => skill(i))]);
		expect([big.name, big.skills]).toEqual([card.name, []]);
	});
});
