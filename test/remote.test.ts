// The agents of another computer (src/remote), used as this host's own: two hosts in one process, each
// with an agent folder of its own, connected through 127.0.0.1. test/remote-link.test.ts has the
// connection itself, and test/remote-names.test.ts the hosts file and the names.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authFor } from "../src/board/files.ts";
import { agentsUp, handOver, letterText } from "../src/board/outside.ts";
import { whoisText } from "../src/contacts.ts";
import { eventOf, makeKey, postTemplate, publicKeyOf, Signer, signerOf, verifyEvent } from "../src/identity.ts";
import { attrValue, attrValues, Ndb } from "../src/ndb.ts";
import { Client } from "../src/ninep/client.ts";
import { OREAD } from "../src/ninep/fcall.ts";
import { NONE } from "../src/ninep/server.ts";
import { loadPolicy } from "../src/policy.ts";
import { dialTls } from "../src/remote/channel.ts";
import { AGENTS_MAX, LIST_MAX } from "../src/remote/offer.ts";
import { cardFrom, LETTERS_A_MINUTE } from "../src/remote/peer.ts";
import { Remote } from "../src/remote/service.ts";
import type { BoardEntry } from "../src/types.ts";
import { newHost, type Run, startRun, until } from "./helpers/run.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** The waits of the connections, short. */
const FAST = { tickMs: 20, answerMs: 2000, againMs: 100, quiet: 75, dialMs: 20, dialMostMs: 100 };

type Computer = ReturnType<typeof computer>;

/** A computer: an agent folder, its user's key, and the connections its hosts file says. */
function computer() {
	const h = newHost();
	cleanups.push(() => h.remove());
	const notices: string[] = [];
	const told: BoardEntry[] = [];
	const session = () => {
		const r = new Remote({
			env: h.env,
			notify: (text) => notices.push(text),
			userPost: (e) => told.push(e),
			lookup: async (name) => {
				throw new Error(`no test asks the DNS, such as for ${name}`);
			},
			times: FAST,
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
		const files = ["card", "status", "post", "ctl"];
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
		expect((await c.readdir("agents/tester")).map((d) => d.name)).toEqual(["status"]);
		expect((await c.readdir("board")).map((d) => d.name)).toEqual(["events"]);
		expect(await c.readText("board/events")).toBe("");
		for (const path of ["agents/helper/status", "goal", "cs", "ctl", "board/1", "contacts", "board/events/../1"])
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

describe("what comes from another computer", () => {
	it("cannot say more in this host's registry than what one agent is", () => {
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
	});
});
