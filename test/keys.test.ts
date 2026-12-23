// A key that the user does not believe any more, and an agent that changes its key (src/keys/).
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { handOver } from "../src/board/outside.ts";
import { cardText, memberCard } from "../src/card.ts";
import { loadContacts } from "../src/contacts.ts";
import { makeKey, postTemplate, publicKeyOf, Signer, signerOf } from "../src/identity.ts";
import { cardContent, signCard } from "../src/introduction.ts";
import { parseRevoked, RevokedKeys, revokedPath } from "../src/keys/revoked.ts";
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

const _lab = { pubkey: Signer.generate().pubkey };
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
