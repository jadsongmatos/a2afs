// A key that the user does not believe any more, and an agent that changes its key (src/keys/).
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { memberCard } from "../src/card.ts";
import { parseRevoked, RevokedKeys, revokedPath } from "../src/keys/revoked.ts";
import { attrValue } from "../src/ndb.ts";
import { type Host, newHost } from "./helpers/run.ts";

const K = (c: string) => c.repeat(64);
const DAY = Date.parse("2026-12-23T10:15:00Z");

const cleanups: (() => unknown)[] = [];
const host = (): Host => {
	const h = newHost();
	cleanups.push(() => h.remove());
	return h;
};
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
		expect(mine.add(K("a"), "worker-1", DAY)).toEqual({ pubkey: K("a"), at: "2026-12-23T10:15:00Z", name: "worker-1" });
		for (const keys of [mine, theirs]) {
			expect(keys.why(K("a"))).toBe(
				"the user revoked this key on 23 December 2026, so nothing that it signs counts here",
			);
			expect(keys.why(K("b"))).toBeUndefined();
		}
		expect(readFileSync(revokedPath(dir), "utf8")).toBe(
			`pubkey=${K("a")} revoked=2026-12-23T10:15:00Z name=worker-1\n`,
		);
		expect(statSync(revokedPath(dir)).mode & 0o777).toBe(0o600);
		// A second time changes nothing: the first date is the one that counts.
		expect(theirs.add(K("a"), "other", DAY + 9e7).at).toBe("2026-12-23T10:15:00Z");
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
		expect(keys.why(K("a"))).toBe("the user revoked this key, so nothing that it signs counts here");
		// The next entry starts a line of its own.
		keys.add(K("b"), undefined, DAY);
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

describe("the registry and revoked keys", () => {
	it("does not list the agent of a revoked key, and takes it out of the file at the next change", async () => {
		const { registry } = host();
		const card = (id: string, key: string) => ({
			id,
			card: {
				...memberCard({ id, role: "worker", brief: id }, { version: "0.1.0", addr: "unix!/tmp/x/swarm" }),
				pubkey: key,
			},
		});
		await registry.register("run-a", [card("worker-1", K("a")), card("verifier", K("b"))]);
		const up = () => registry.entries().map((e) => attrValue(e, "agent"));
		expect(up()).toEqual(["worker-1", "verifier"]);
		registry.revoked.add(K("a"), "worker-1", DAY);
		expect(up()).toEqual(["verifier"]);
		expect(() => registry.resolve("a2a!worker-1")).toThrow("no such agent is up");
		expect(readFileSync(registry.presence, "utf8")).toContain(K("a"));
		await registry.register("run-b", [card("worker-1", K("a")), card("worker-2", K("c"))]);
		expect(up()).toEqual(["verifier", "worker-2"]);
		expect(readFileSync(registry.presence, "utf8")).not.toContain(K("a"));
	});
});
