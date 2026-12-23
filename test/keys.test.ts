// A key that the user does not believe any more, and an agent that changes its key (src/keys/).
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handOver } from "../src/board/outside.ts";
import { cardText, memberCard } from "../src/card.ts";
import { asNow, keepIntroduced, loadContacts, meetTeam, shortKey, whoisText } from "../src/contacts.ts";
import { homeOf, makeHome } from "../src/home.ts";
import { makeKey, postTemplate, publicKeyOf, Signer, signerOf } from "../src/identity.ts";
import { cardContent, signCard } from "../src/introduction.ts";
import { changeText, giveKey, type KeyChange, KeyChanges, signChange } from "../src/keys/changes.ts";
import { changesPath, parseRevoked, RevokedKeys, revokedPath } from "../src/keys/revoked.ts";
import { deliver, mailFor, waiting } from "../src/mail/maildir.ts";
import { attrValue } from "../src/ndb.ts";
import { acceptHost, hostsPath, readHosts } from "../src/remote/hosts.ts";
import { type Host, newHost, type Run, startRun } from "./helpers/run.ts";

const K = (c: string) => c.repeat(64);
const DAY = Date.parse("2026-12-23T10:15:00Z");

const cleanups: (() => unknown)[] = [];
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
/** The user of `h` revokes the key of an author there. */
const revoke = (h: Host, name: string) => h.registry.revoked.add(publicKeyOf(name, h.env)!, { name }, DAY);
/** Why nothing by `name` counts, once its key was revoked on that day. */
const gone = (name: string, user = "the user") => `${user} revoked the key of @${name} on 23 December 2026`;
afterEach(async () => {
	for (const f of cleanups.splice(0).reverse()) await f();
});

describe("the file of revoked keys", () => {
	it("holds an entry per key, which counts at once for whoever asks, in this process and in others", () => {
		const { dir } = host();
		const mine = RevokedKeys.forAgentDir(dir);
		const theirs = RevokedKeys.forAgentDir(dir);
		expect(mine.why(K("a"))).toBeUndefined();
		expect(theirs.why(K("a"))).toBeUndefined();
		expect(mine.add(K("a"), { name: "worker-1" }, DAY)).toEqual({
			pubkey: K("a"),
			at: "2026-12-23T10:15:00Z",
			name: "worker-1",
		});
		for (const keys of [mine, theirs]) {
			expect(keys.why(K("a"))).toBe("the user revoked the key of @worker-1 on 23 December 2026");
			expect(keys.why(K("b"))).toBeUndefined();
		}
		expect(readFileSync(revokedPath(dir), "utf8")).toBe(
			`pubkey=${K("a")} revoked=2026-12-23T10:15:00Z name=worker-1\n`,
		);
		expect(statSync(revokedPath(dir)).mode & 0o777).toBe(0o600);
		// A second time changes nothing: the first date is the one that counts.
		expect(theirs.add(K("a"), { name: "other" }, DAY + 9e7).at).toBe("2026-12-23T10:15:00Z");
		expect(mine.list()).toHaveLength(1);
		// Taken out by hand, the key counts again.
		writeFileSync(revokedPath(dir), "");
		expect(mine.why(K("a"))).toBeUndefined();
	});

	it("takes what the user writes by hand, and says what is wrong with it", () => {
		const { dir } = host();
		const keys = RevokedKeys.forAgentDir(dir);
		// Without the line break at the end, in upper case, with no date and no name: the key is whole.
		writeFileSync(revokedPath(dir), `# stolen\npubkey=${K("A")}`);
		expect(keys.why(K("a"))).toBe("the user revoked this key");
		// The next entry starts a line of its own.
		keys.add(K("b"), { sys: "lab" }, DAY);
		expect(keys.list().map((r) => r.pubkey)).toEqual([K("a"), K("b")]);
		const { keys: read, problems } = parseRevoked(`pubkey=${"a".repeat(63)} name=x\nname=worker-1\npubkey=${K("c")}\n`);
		expect([...read.keys()]).toEqual([K("c")]);
		expect(problems).toEqual([
			"pubkey=aaaaaaaaaaaaaaaa… is not 64 hex digits, so it revokes nothing",
			"an entry has no pubkey=, so it revokes nothing: name=…",
		]);
		expect(() => keys.add("worker-1")).toThrow("64 lowercase hex digits");
	});

	it("believes no key while the file is there and cannot be read", () => {
		const { dir } = host();
		const keys = RevokedKeys.forAgentDir(dir);
		// A folder in its place: a file without the right to read it would be read by root all the same.
		mkdirSync(revokedPath(dir));
		expect(keys.why(K("a"))).toContain(`no key is believed now: cannot read ${revokedPath(dir)}`);
		expect(keys.problems()[0]).toContain("cannot read");
		expect(() => keys.add(K("a"))).toThrow("cannot read");
		rmSync(revokedPath(dir), { recursive: true });
		expect(keys.why(K("a"))).toBeUndefined();
	});
});

const cardOf = (id: string, pubkey: string) => ({
	...memberCard({ id, role: "worker", brief: id }, { version: "0.1.0", addr: "unix!/tmp/x/swarm" }),
	pubkey,
});

describe("the registry and revoked keys", () => {
	it("does not list the agent of a revoked key, and takes it out of the file at the next change", async () => {
		const { registry } = host();
		const card = (id: string, key: string) => ({ id, card: cardOf(id, key) });
		await registry.register("run-a", [card("worker-1", K("a")), card("verifier", K("b"))]);
		const up = () => registry.entries().map((e) => attrValue(e, "agent"));
		expect(up()).toEqual(["worker-1", "verifier"]);
		registry.revoked.add(K("a"), { name: "worker-1" }, DAY);
		expect(up()).toEqual(["verifier"]);
		expect(() => registry.resolve("a2a!worker-1")).toThrow("no such agent is up");
		expect(readFileSync(registry.presence, "utf8")).toContain(K("a"));
		await registry.register("run-b", [card("worker-1", K("a")), card("worker-2", K("c"))]);
		expect(up()).toEqual(["verifier", "worker-2"]);
		expect(readFileSync(registry.presence, "utf8")).not.toContain(K("a"));
	});
});

describe("a revoked key", () => {
	it("posts nothing more on a board, and signs in nowhere, in a run that goes on for the others", async () => {
		const h = host();
		const r = await run(h, ["coordinator", "worker-1", "verifier"]);
		const me = r.member("worker-1");
		await me.post({ text: "the first half is done" });
		revoke(h, "worker-1");
		// Its connection is open, and it signs as before.
		await expect(me.post({ text: "and the second" })).rejects.toThrow(
			`Post not sent: ${gone("worker-1")}. No board takes a post signed with it any more.`,
		);
		await expect(r.dial("worker-1")).rejects.toThrow(gone("worker-1"));
		await r.member("verifier").post({ to: ["worker-1"], text: "I check it" });
		expect(r.board.entries.map((e) => `${e.from}: ${e.text}`)).toEqual([
			"worker-1: the first half is done",
			"verifier: I check it",
		]);
		// The user takes the entry out again, and it is believed as before.
		writeFileSync(revokedPath(h.dir), "");
		expect((await me.post({ text: "and the second" })).entry.seq).toBe(3);
	});

	it("is not the user's word either, nor the coordinator's, while the run's own notices say to the end what becomes of it", async () => {
		const h = host();
		const r = await run(h, ["coordinator", "worker-1"]);
		for (const id of ["user", "coordinator", "system"]) revoke(h, id);
		for (const id of ["user", "coordinator"]) expect(() => r.board.postSync(id, { text: "stop" })).toThrow(gone(id));
		await expect(r.dial("user")).rejects.toThrow(gone("user"));
		expect(r.board.postSync("system", { kind: "system", text: "the run ends" }).seq).toBe(1);
	});

	it("writes to no other run, and its author hears why", async () => {
		const h = host();
		const a = await run(h, ["coordinator", "worker-1"]);
		const b = await run(h, ["tester"]);
		await a.member("worker-1").post({ to: ["tester"], text: "one" });
		const first = await b.postBy("worker-1");
		revoke(h, "worker-1");
		// As whoever has the key would: a letter that is signed and dated as it should be, by the user's own program.
		const event = signerOf("worker-1", h.env).sign(
			postTemplate(
				{ kind: "message", text: "two", to: ["tester"], created_at: Math.floor(Date.now() / 1000) },
				(id) => publicKeyOf(id, h.env),
				() => undefined,
			),
		);
		const letter = { event, to: [publicKeyOf("tester", h.env)!] };
		await expect(handOver(b.addr, letter, signerOf("user", h.env))).rejects.toThrow(gone("worker-1", "the user there"));
		expect(b.board.entries).toEqual([first]);
		expect(b.outside.list().map((x) => x.id)).toEqual(["coordinator"]);
	});

	it("introduces no one, and no one is introduced with it, nor with the key of a computer's user", async () => {
		const h = host();
		const r = await run(h, ["coordinator", "worker-1", "worker-2", "tester"]);
		await r.member("worker-1").post({ to: ["worker-2"], introduces: "tester", text: "@tester knows macOS" });
		revoke(h, "tester");
		await expect(
			r.member("worker-1").post({ to: ["worker-2"], introduces: "tester", text: "@tester knows macOS" }),
		).rejects.toThrow(`Post not sent: @tester cannot be introduced, since ${gone("tester")}.`);

		const lab = Signer.generate().pubkey;
		const worker = signerOf("worker-1", h.env);
		const card = signCard(
			worker,
			cardContent(cardText("worker-1", cardOf("worker-1", worker.pubkey)), { pubkey: lab }),
		);
		const introduce = () =>
			r.board.postSync("coordinator", { to: ["worker-2"], introduces: "worker-1", card, text: "it is on lab" });
		expect(introduce().introduces).toBe("worker-1");
		h.registry.revoked.add(lab, { sys: "lab" }, DAY);
		expect(introduce).toThrow(
			"@worker-1 cannot be introduced, since the user revoked the key of the computer lab on 23 December 2026",
		);
	});

	it("is not believed in a mailbox by the time that its messages are read, whatever their date", () => {
		const h = host();
		for (const id of ["worker-1", "verifier", "tester"]) makeKey(id, h.env);
		const put = (from: string, text: string, introduces?: string) => {
			const ts = Date.UTC(2026, 11, 22);
			const by = signerOf(introduces ?? from, h.env);
			const at = { pubkey: publicKeyOf("user", h.env)! };
			const card = introduces && signCard(by, cardContent(cardText(introduces, cardOf(introduces, by.pubkey)), at), ts);
			const e = signerOf(from, h.env).sign(
				postTemplate(
					{ kind: "message", text, to: ["verifier"], created_at: ts / 1000, ...(card ? { card } : {}) },
					(id) => publicKeyOf(id, h.env),
					() => undefined,
				),
			);
			const { id, pubkey, created_at, tags, sig } = e;
			const nostr = { id, pubkey, created_at, tags, sig };
			const post = { ts, from, to: ["verifier"], kind: "message" as const, text, nostr };
			deliver("verifier", { ...post, ...(introduces ? { introduces } : {}) }, h.env);
		};
		makeKey("user", h.env);
		put("worker-1", "written before");
		put("user", "@tester knows macOS", "tester");
		put("user", "use only the standard library");
		const read = () => waiting("verifier", h.env).map((m) => m.message?.text ?? m.bad);
		expect(read()).toEqual(["written before", "@tester knows macOS", "use only the standard library"]);
		for (const id of ["worker-1", "tester"]) revoke(h, id);
		expect(read()).toEqual([
			gone("worker-1"),
			`@tester cannot be introduced, since ${gone("tester")}`,
			"use only the standard library",
		]);
		const { text, taken } = mailFor("verifier", h.env)!;
		expect(text).toMatch(
			/^From your mailbox: a message written to you .*\n\n@user .*\nuse only the standard library\n/s,
		);
		expect(text).toContain(
			"2 files in your mailbox are not shown, since nothing shows that they came from who they say",
		);
		expect(text).not.toContain("written before");
		taken();
		expect(loadContacts("verifier", h.env)).toEqual([]);
	});

	it("is no computer's that this one accepts, now or by an answer on the screen; and its own ends them all", () => {
		const { dir, registry } = host();
		const file = hostsPath(dir);
		writeFileSync(
			file,
			`listen=tcp!127.0.0.1!0\n\nsys=lab pubkey=${K("a")} offer=*\n\nsys=office pubkey=${K("b")} offer=*\n`,
			{ mode: 0o600 },
		);
		const read = () => readHosts(file, K("c"))!;
		expect(read().hosts.map((x) => x.sys)).toEqual(["lab", "office"]);
		registry.revoked.add(K("a"), { sys: "lab" }, DAY);
		expect(read().hosts.map((x) => x.sys)).toEqual(["office"]);
		expect(read().problems).toEqual([
			"sys=lab is not accepted: its key was revoked on 23 December 2026. Put the new key of its user in its entry, or take the entry out",
		]);
		expect(() => acceptHost(file, { sys: "lab-2", pubkey: K("a") }, "worker-1 introduced it", K("c"))).toThrow(
			"the user revoked the key of the computer lab on 23 December 2026",
		);
		expect(readFileSync(file, "utf8")).not.toContain("lab-2");
		registry.revoked.add(K("c"), { name: "user" }, DAY);
		expect(read()).toMatchObject({ hosts: [], problems: [expect.stringContaining("/swarm new-key user")] });
		expect(read().listen).toBeUndefined();
	});
});

describe("a new key", () => {
	/** The secret in an agent's key file. */
	const secret = (h: Host, id: string) => readFileSync(join(homeOf(id, h.env), "key"), "utf8");
	const changesOf = (h: Host) => KeyChanges.forAgentDir(h.dir);
	const agent = (h: Host, id: string): string => {
		makeHome(id, h.env);
		return makeKey(id, h.env);
	};

	it("takes the old one's place, which signs that it is the same agent's, and is gone", () => {
		const h = host();
		const old = agent(h, "worker-1");
		const was = secret(h, "worker-1");
		const { pubkey, ...given } = giveKey("worker-1", h.env, DAY);
		expect(given).toEqual({ was: old, vouched: true });
		expect(pubkey).not.toBe(old);
		expect(publicKeyOf("worker-1", h.env)).toBe(pubkey);
		expect(signerOf("worker-1", h.env).pubkey).toBe(pubkey);
		const home = homeOf("worker-1", h.env);
		expect(readdirSync(home).sort()).toEqual(["key", "memory.md", "pubkey"]);
		expect(statSync(join(home, "key")).mode & 0o777).toBe(0o600);
		// The old secret is in no file any more, and the statement names both keys.
		for (const f of [join(home, "key"), changesPath(h.dir)]) expect(readFileSync(f, "utf8")).not.toContain(was.trim());
		expect(readFileSync(changesPath(h.dir), "utf8")).toMatch(
			new RegExp(`^was=${old} pubkey=${pubkey} changed=2026-12-23T10:15:00Z sig=[0-9a-f]{128} name=worker-1\n$`),
		);
		expect(changesOf(h).latest(old)).toBe(pubkey);
		expect(changesOf(h).latest(pubkey)).toBe(pubkey);
		// And another one after that: whoever knew the first knows the third.
		const third = giveKey("worker-1", h.env, DAY).pubkey;
		expect([old, pubkey, third].map((k) => changesOf(h).latest(k))).toEqual([third, third, third]);
	});

	it("changes nothing when what the old key signs cannot be kept", () => {
		const h = host();
		const old = agent(h, "worker-1");
		mkdirSync(changesPath(h.dir));
		expect(() => giveKey("worker-1", h.env)).toThrow();
		expect(publicKeyOf("worker-1", h.env)).toBe(old);
		expect(signerOf("worker-1", h.env).pubkey).toBe(old);
		expect(readdirSync(homeOf("worker-1", h.env)).sort()).toEqual(["key", "memory.md", "pubkey"]);
	});

	it("is only what the old key itself signed: a forged statement, one by another key and one by a revoked key say nothing", () => {
		const h = host();
		const [old, other] = [Signer.generate(), Signer.generate()];
		const next = Signer.generate().pubkey;
		const good = signChange(old, next, DAY);
		const says = (...all: KeyChange[]) => {
			rmSync(changesPath(h.dir), { force: true });
			for (const c of all) appendFileSync(changesPath(h.dir), changeText(c));
			return changesOf(h).latest(old.pubkey);
		};
		expect(says(good)).toBe(next);
		const flipped = `${good.sig[0] === "0" ? "1" : "0"}${good.sig.slice(1)}`;
		for (const bad of [
			// Forged: the signature, the key that it names, the date.
			{ ...good, sig: flipped },
			{ ...good, pubkey: other.pubkey },
			{ ...good, at: "2026-12-22T10:15:00Z" },
			// Signed by another key, for this one.
			{ ...signChange(other, next, DAY), was: old.pubkey },
			// A day from now.
			signChange(old, next, Date.now() + 864e5),
			signChange(old, old.pubkey, DAY),
		]) {
			expect(says(bad)).toBe(old.pubkey);
			expect(() => changesOf(h).keep(bad)).toThrow("the old key does not vouch for the new one");
		}
		// The first that the old key signed stands, and two keys that name each other lead nowhere for ever.
		expect(says(good, signChange(old, other.pubkey, DAY + 1000))).toBe(next);
		expect([old.pubkey, other.pubkey]).toContain(
			says(signChange(old, other.pubkey, DAY), signChange(other, old.pubkey, DAY)),
		);
		// By a revoked key, whenever it was signed.
		says(good);
		h.registry.revoked.add(old.pubkey, { name: "worker-1" }, DAY);
		expect(changesOf(h).latest(old.pubkey)).toBe(old.pubkey);
		expect(changesOf(h).to(next)).toEqual([]);
	});

	it("is not vouched for by a revoked one: to the others it is an agent they do not know", () => {
		const h = host();
		const old = agent(h, "worker-1");
		revoke(h, "worker-1");
		const { pubkey, vouched } = giveKey("worker-1", h.env, DAY);
		expect(vouched).toBe(false);
		expect(existsSync(changesPath(h.dir))).toBe(false);
		expect(changesOf(h).latest(old)).toBe(old);
		expect(h.registry.revoked.why(pubkey)).toBeUndefined();
	});

	it("carries an agent's place in the contacts over, and whois says when it changed, until the old one is revoked", () => {
		const h = host();
		agent(h, "verifier");
		const old = agent(h, "worker-1");
		const met = (run: string, day: string) => {
			const team: [string, string][] = [["worker-1", publicKeyOf("worker-1", h.env)!]];
			return asNow(meetTeam("verifier", run, team, h.env, Date.parse(day)), h.env);
		};
		met("run-a", "2026-12-18");
		met("run-b", "2026-12-19");
		const { pubkey } = giveKey("worker-1", h.env, DAY);
		const before = met("run-c", "2026-12-24");
		expect(before).toEqual([
			{
				pubkey,
				name: "worker-1",
				first: "2026-12-18",
				last: "2026-12-19",
				runs: 2,
				run: "run-b",
				changed: { at: "2026-12-23T10:15:00Z", met: false },
			},
		]);
		expect(loadContacts("verifier", h.env)).toEqual([
			{ ...before[0], last: "2026-12-24", runs: 3, run: "run-c", changed: { at: "2026-12-23T10:15:00Z", met: true } },
		]);
		const here = (changed = "") => ({ text: `agent=worker-1 pubkey=${pubkey}${changed}\n` });
		const whois = (contacts = loadContacts("verifier", h.env), changed?: string) =>
			whoisText("worker-1", here(changed), contacts);
		expect(whois(before)).toContain(
			"From your contacts: You have worked with this @worker-1 in 2 earlier runs, from 2026-12-18 to 2026-12-19, when it had another key.",
		);
		expect(whois()).toContain("in 3 earlier runs, from 2026-12-18 to 2026-12-24, first with another key.");
		// The run's files say when, also to one that never met it.
		expect(whois([], " changed=2026-12-23T10:15:00Z")).toContain(
			"@worker-1 changed its key on 23 December 2026. The old one signed that this one is its own, so it is the same agent.",
		);
		// In no run now.
		expect(whoisText("worker-1", undefined, before)).toContain(
			`You worked with an @worker-1 before, last on 2026-12-19, whose key is ${shortKey(pubkey)}. It changed its key on 23 December 2026.`,
		);

		// Whoever stole the old key could have signed that: with it revoked, nothing shows that they are one.
		h.registry.revoked.add(old, { name: "worker-1" }, DAY);
		expect(loadContacts("verifier", h.env)).toMatchObject([
			{ pubkey: old, runs: 2, revoked: "2026-12-23T10:15:00Z" },
			{ pubkey, runs: 1 },
		]);
		const after = whois();
		expect(after).toContain("You have worked with this @worker-1, the same key, in 1 earlier run, on 2026-12-24.");
		expect(after).toContain(
			`Careful: the @worker-1 you worked with before, last on 2026-12-19, had another key, ${shortKey(old)}, which the user revoked on 23 December 2026. Nothing shows that this @worker-1 is the same agent.`,
		);
	});

	it("keeps an introduction, and none by a key that is revoked", () => {
		const h = host();
		for (const id of ["verifier", "worker-1", "worker-2", "tester"]) agent(h, id);
		const shown = (by: string, at = DAY) => ({
			name: "tester",
			pubkey: publicKeyOf("tester", h.env)!,
			by,
			bykey: publicKeyOf(by, h.env)!,
			at,
		});
		keepIntroduced("verifier", [shown("worker-1")], h.env);
		const { pubkey } = giveKey("tester", h.env, DAY);
		expect(loadContacts("verifier", h.env)).toMatchObject([
			{ pubkey, runs: 0, introduced: { by: "worker-1", on: "2026-12-23" }, changed: { met: false } },
		]);
		revoke(h, "worker-1");
		expect(loadContacts("verifier", h.env)).toEqual([]);
		keepIntroduced("verifier", [shown("worker-1")], h.env);
		expect(loadContacts("verifier", h.env)).toEqual([]);
		// Another agent may introduce it, and then it stands until its own key is revoked.
		keepIntroduced("verifier", [shown("worker-2")], h.env);
		expect(loadContacts("verifier", h.env)).toMatchObject([{ pubkey, introduced: { by: "worker-2" } }]);
		revoke(h, "tester");
		keepIntroduced("worker-2", [shown("verifier")], h.env);
		expect(loadContacts("worker-2", h.env)).toEqual([]);
	});

	/** A message to verifier's mailbox, signed with the key that its author has now. */
	const write = (h: Host, from: string, text: string) => {
		const ts = Date.now();
		const { id, pubkey, created_at, tags, sig } = signerOf(from, h.env).sign(
			postTemplate(
				{ kind: "message", text, to: ["verifier"], created_at: Math.floor(ts / 1000) },
				(name) => publicKeyOf(name, h.env),
				() => undefined,
			),
		);
		const nostr = { id, pubkey, created_at, tags, sig };
		deliver("verifier", { ts, from, to: ["verifier"], kind: "message", text, nostr }, h.env);
	};

	it("leaves a message that waits in a mailbox from its author, unless the key that signed it is revoked", () => {
		const h = host();
		const old = agent(h, "worker-1");
		for (const id of ["verifier", "user", "tester"]) agent(h, id);
		write(h, "worker-1", "from the first key");
		write(h, "user", "from the user's first key");
		write(h, "tester", "from a key that its owner lost");
		giveKey("worker-1", h.env);
		giveKey("user", h.env);
		write(h, "worker-1", "from the second");
		// The tester's old key was revoked first, so nothing says that the new one is of the same agent.
		revoke(h, "tester");
		giveKey("tester", h.env);
		const read = () => waiting("verifier", h.env).map((m) => m.message?.text ?? m.bad);
		expect(read()).toEqual(["from the first key", "from the user's first key", gone("tester"), "from the second"]);
		h.registry.revoked.add(old, { name: "worker-1" }, DAY);
		expect(read()).toEqual([gone("worker-1"), "from the user's first key", gone("tester"), "from the second"]);
	});

	it("is not the one of an agent of the same name that nobody vouches for: its mail is not from the one before", () => {
		const h = host();
		for (const id of ["verifier", "worker-1"]) agent(h, id);
		write(h, "worker-1", "from the first one");
		rmSync(homeOf("worker-1", h.env), { recursive: true });
		agent(h, "worker-1");
		expect(waiting("verifier", h.env).map((m) => m.bad)).toEqual(["the key that signed it is not worker-1's"]);
	});

	it("keeps an agent's place on a board that it wrote to from its last run, and the work that it had", async () => {
		const h = host();
		const first = await run(h, ["worker-1"]);
		const b = await run(h, ["coordinator", "tester"]);
		await first.member("worker-1").post({ to: ["tester"], kind: "brief", text: "test the parser" });
		const asked = await b.postBy("worker-1");
		await first.end();
		const old = publicKeyOf("worker-1", h.env)!;
		const { pubkey } = giveKey("worker-1", h.env);
		const again = await run(h, ["worker-1"]);
		// It is up with its new key: under its name, on that board too, and what is written to it arrives.
		expect(b.outside.list().find((a) => a.id === "worker-1")).toMatchObject({ pubkey });
		expect([old, pubkey].map((k) => b.outside.nameOf(k))).toEqual(["worker-1", "worker-1"]);
		await b.member("tester").post({ to: ["worker-1"], ref: asked.seq, text: "which parser?" });
		const got = await again.postBy("tester");
		expect(got).toMatchObject({ to: ["worker-1"], text: "which parser?" });
		await again.member("worker-1").post({ to: ["tester"], ref: got.seq, text: "the one for ndb" });
		expect(await b.postBy("worker-1", "the one for ndb")).toMatchObject({ to: ["tester"] });
		// Nobody gets the same work twice, with a new key neither.
		await expect(
			b.member("tester").post({ to: ["worker-1"], kind: "brief", whole: true, ref: asked.seq, text: "you do it" }),
		).rejects.toThrow(
			"@worker-1 had this work before you, and nobody gets the same work twice: #1 went from @worker-1 to you",
		);
		// Another agent that has the name, and that no key vouches for, is not the one that wrote there.
		await again.end();
		rmSync(homeOf("worker-1", h.env), { recursive: true });
		await run(h, ["worker-1"]);
		expect(b.outside.list().find((a) => a.id === "worker-1")).toBeUndefined();
	});
});
