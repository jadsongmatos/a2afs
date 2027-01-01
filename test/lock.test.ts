// What two processes of one agent change at once, one in a run of each project (src/lock.ts). Here the
// other process is a thread that has the lock of a file and is slow about what it writes in it.
import fs, {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	utimesSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keepIntroduced, loadContacts, meetTeam } from "../src/contacts.ts";
import { homeOf, makeHome, remember } from "../src/home.ts";
import { makeKey, publicKeyOf, Signer, signerOf } from "../src/identity.ts";
import { giveKey } from "../src/keys/changes.ts";
import { alone, LOCK_TRIES, LOCK_WAIT_MS, lockOf, tryLock, unlock } from "../src/lock.ts";

const undo: (() => unknown)[] = [];
afterEach(async () => {
	for (const f of undo.splice(0).reverse()) await f();
});

const agentHost = () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-lock-"));
	undo.push(() => rmSync(dir, { recursive: true, force: true }));
	return { PI_CODING_AGENT_DIR: dir } as NodeJS.ProcessEnv;
};

const SLOW_MS = 150;
/** Another that has the lock of `file` now, and in a while puts `text` after what it found there, and gives the lock back. */
async function another(file: string, text: string): Promise<void> {
	const code = `
		const { workerData: { file, text, ms }, parentPort } = require("node:worker_threads");
		const fs = require("node:fs");
		fs.mkdirSync(file + ".lock");
		const had = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
		parentPort.postMessage("has it");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
		fs.writeFileSync(file, had + text);
		fs.rmdirSync(file + ".lock");`;
	const w = new Worker(code, { eval: true, workerData: { file, text, ms: SLOW_MS } });
	undo.push(() => w.terminate());
	await new Promise((res, rej) => {
		w.once("message", res);
		w.once("error", rej);
	});
}

describe("a file that two processes change", () => {
	it("is changed by one at a time: the next one waits, and finds what the first wrote", async () => {
		const file = join(agentHost().PI_CODING_AGENT_DIR!, "notes");
		await another(file, "one\n");
		const from = Date.now();
		expect(alone(file, () => readFileSync(file, "utf8"))).toBe("one\n");
		expect(Date.now() - from).toBeGreaterThan(SLOW_MS / 3);
		expect(existsSync(lockOf(file))).toBe(false);
		// A change that fails gives its turn back too.
		expect(() =>
			alone(file, () => {
				throw new Error("no room");
			}),
		).toThrow("no room");
		expect(tryLock(file)).toBe(true);
		expect(tryLock(file)).toBe(false);
		unlock(file);
		// Another may have taken it for one that was left.
		unlock(file);
	});

	it("is not locked for good by a process that died, and one that waits in vain says what to remove", () => {
		const file = join(agentHost().PI_CODING_AGENT_DIR!, "notes");
		mkdirSync(lockOf(file));
		const from = Date.now();
		expect(() => alone(file, () => "changed")).toThrow(
			`${file} is in use: remove ${lockOf(file)} if no Pi is using it`,
		);
		expect(Date.now() - from).toBeGreaterThanOrEqual(LOCK_TRIES * LOCK_WAIT_MS);
		const before = new Date(Date.now() - 11_000);
		utimesSync(lockOf(file), before, before);
		expect(alone(file, () => "changed")).toBe("changed");
		expect(existsSync(lockOf(file))).toBe(false);
	});
});

describe("an agent in the runs of two projects at once", () => {
	const K = (c: string) => c.repeat(64);
	const contact = (name: string, key: string) =>
		`pubkey=${key} name=${name}\n\tfirst=2026-12-18 last=2026-12-18 runs=1 run=the-other\n`;

	it("keeps those that it met in each of them, and those that were introduced to it", async () => {
		const env = agentHost();
		const file = join(makeHome("worker-1", env), "contacts");
		await another(file, contact("ana", K("a")));
		meetTeam("worker-1", "this-one", [["bruno", K("b")]], env);
		await another(file, contact("carla", K("c")));
		const at = Date.parse("2026-12-19T10:00:00Z");
		keepIntroduced("worker-1", [{ name: "diego", pubkey: K("d"), by: "ana", bykey: K("a"), at }], env);
		expect(
			loadContacts("worker-1", env)
				.map((c) => c.name)
				.sort(),
		).toEqual(["ana", "bruno", "carla", "diego"]);
		// Whoever reads it during a change has it whole, as it was, and nothing is left beside it.
		const before = readFileSync(file, "utf8");
		const reader = openSync(file, "r");
		undo.push(() => closeSync(reader));
		meetTeam("worker-1", "this-one", [["eva", K("e")]], env);
		expect(readFileSync(reader, "utf8")).toBe(before);
		expect(existsSync(`${file}.new`)).toBe(false);
	});

	it("never has a key there half written, for the other to read", () => {
		const env = agentHost();
		const files = ["key", "pubkey"].map((f) => join(homeOf("worker-1", env), f));
		const { writeFileSync: write } = fs;
		const written: string[] = [];
		// While a file is written it is there without its text.
		const slow = vi.spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
			write(path, "", options);
			written.push(String(path));
			for (const f of files) if (existsSync(f)) expect(readFileSync(f, "utf8"), f).toMatch(/^[0-9a-f]{64}\n$/);
			write(path, data, options);
		});
		syncBuiltinESMExports();
		try {
			makeKey("worker-1", env);
			giveKey("worker-1", env);
			rmSync(files[1]!);
			expect(makeKey("worker-1", env)).toBe(signerOf("worker-1", env).pubkey);
		} finally {
			slow.mockRestore();
			syncBuiltinESMExports();
		}
		expect(written.filter((f) => f.startsWith(files[0]!) || f.startsWith(files[1]!))).toHaveLength(5);
	});

	it("has one key and keeps every note, when both projects are the first to have it", async () => {
		const env = agentHost();
		const text = `${K("1")}\n`;
		const other = Signer.fromKeyFile(text);
		const keyFile = join(homeOf("worker-1", env), "key");
		mkdirSync(homeOf("worker-1", env), { recursive: true });
		await another(keyFile, text);
		expect(makeKey("worker-1", env)).toBe(other.pubkey);
		expect(publicKeyOf("worker-1", env)).toBe(other.pubkey);
		expect(readFileSync(keyFile, "utf8")).toBe(text);

		// A new key waits for its turn too: the other, which has the old one, does not put it back.
		await another(keyFile, "");
		const { pubkey } = giveKey("worker-1", env);
		await vi.waitFor(() => expect(existsSync(lockOf(keyFile))).toBe(false));
		expect([signerOf("worker-1", env).pubkey, publicKeyOf("worker-1", env)]).toEqual([pubkey, pubkey]);

		// Just as this one goes to make its memory.md, the other has made it and has a note in it.
		const memory = join(homeOf("worker-1", env), "memory.md");
		const { existsSync: there } = fs;
		const look = vi.spyOn(fs, "existsSync").mockImplementation((path) => {
			const was = there(path);
			if (path === memory && !was) appendFileSync(memory, "- 2027-01-01 in /srv/docs: tabs, not spaces\n");
			return was;
		});
		syncBuiltinESMExports();
		try {
			makeHome("worker-1", env);
		} finally {
			look.mockRestore();
			syncBuiltinESMExports();
		}
		remember("worker-1", "no regexes", "/srv/site", env);
		expect(readFileSync(memory, "utf8")).toMatch(
			/^- \S+ in \/srv\/docs: tabs, not spaces\n- \S+ in \/srv\/site: no regexes\n$/,
		);
	});
});
