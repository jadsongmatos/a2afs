import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "../src/ninep/client.ts";
import { parseDial } from "../src/ninep/dial.ts";
import {
	DMDIR,
	type Fcall,
	NOFID,
	NOTAG,
	OREAD,
	OWRITE,
	pack,
	packDir,
	QTDIR,
	unpack,
	unpackDirs,
} from "../src/ninep/fcall.ts";
import { Server } from "../src/ninep/server.ts";
import { askFile, Change, dir, logFile, type Node, textFile } from "../src/ninep/tree.ts";

const plan9 = process.env.PLAN9 ?? "/usr/local/plan9";
const ninep = join(plan9, "bin", "9p");

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const qid = { type: QTDIR, vers: 3, path: 0x0123456789abcdefn };

describe("fcall", () => {
	it("packs and unpacks every message", () => {
		const stat = packDir({
			type: 0,
			dev: 0,
			qid,
			mode: DMDIR | 0o555,
			atime: 1,
			mtime: 2,
			length: 0n,
			name: "board",
			uid: "u",
			gid: "g",
			muid: "m",
		});
		const all: Fcall[] = [
			{ type: "Tversion", tag: NOTAG, msize: 8216, version: "9P2000" },
			{ type: "Rversion", tag: NOTAG, msize: 8216, version: "9P2000" },
			{ type: "Tauth", tag: 1, afid: 7, uname: "glenda", aname: "" },
			{ type: "Rauth", tag: 1, aqid: qid },
			{ type: "Tattach", tag: 1, fid: 0, afid: NOFID, uname: "glenda", aname: "worker-1" },
			{ type: "Rattach", tag: 1, qid },
			{ type: "Rerror", tag: 1, ename: "file does not exist" },
			{ type: "Tflush", tag: 2, oldtag: 1 },
			{ type: "Rflush", tag: 2 },
			{ type: "Twalk", tag: 1, fid: 0, newfid: 1, wname: ["agents", "worker-1", "card"] },
			{ type: "Rwalk", tag: 1, wqid: [qid, qid] },
			{ type: "Topen", tag: 1, fid: 1, mode: OREAD },
			{ type: "Ropen", tag: 1, qid, iounit: 8192 },
			{ type: "Tcreate", tag: 1, fid: 1, name: "x", perm: 0o644, mode: OWRITE },
			{ type: "Rcreate", tag: 1, qid, iounit: 0 },
			{ type: "Tread", tag: 1, fid: 1, offset: 2n ** 40n, count: 100 },
			{ type: "Rread", tag: 1, data: Buffer.from("héllo") },
			{ type: "Twrite", tag: 1, fid: 1, offset: 5n, data: Buffer.from("x") },
			{ type: "Rwrite", tag: 1, count: 1 },
			{ type: "Tclunk", tag: 1, fid: 1 },
			{ type: "Rclunk", tag: 1 },
			{ type: "Tremove", tag: 1, fid: 1 },
			{ type: "Rremove", tag: 1 },
			{ type: "Tstat", tag: 1, fid: 1 },
			{ type: "Rstat", tag: 1, stat },
			{ type: "Twstat", tag: 1, fid: 1, stat },
			{ type: "Rwstat", tag: 1 },
		];
		for (const f of all) {
			const back = unpack(pack(f));
			expect(JSON.parse(JSON.stringify(back, (_, v) => (typeof v === "bigint" ? `${v}n` : v)))).toEqual(
				JSON.parse(JSON.stringify(f, (_, v) => (typeof v === "bigint" ? `${v}n` : v))),
			);
		}
		expect(unpackDirs(stat)[0]?.name).toBe("board");
		expect(() => unpack(pack(all[0]!).subarray(0, 10))).toThrow();
	});

	it("parses dial strings", () => {
		expect(parseDial("unix!/tmp/s")).toEqual({ path: "/tmp/s" });
		expect(parseDial("tcp!127.0.0.1!564")).toEqual({ host: "127.0.0.1", port: 564 });
		expect(parseDial("tcp!*!0")).toEqual({ host: "0.0.0.0", port: 0 });
		for (const bad of ["unix", "tcp!h", "tcp!h!9fs", "tcp!h!70000", "udp!h!1"]) expect(() => parseDial(bad)).toThrow();
	});
});

/** A small tree: hello, an ask file, a log, and sub/x; the attach name "sub" roots it at sub. */
function fixture() {
	const lines: string[] = [];
	const change = new Change();
	let ended = false;
	let pendingReads = 0;
	const sub = dir("/sub", () => [textFile("/sub/x", () => "in sub\n")]);
	const log = logFile("/log", {
		bytes: () => Buffer.from(lines.join("")),
		change,
		ended: () => ended,
	});
	const root = dir("/", () => [
		textFile("/hello", (fid) => `hello ${fid.uname}\n`),
		askFile("/ask", (_fid, req) => {
			if (req.startsWith("fail")) throw new Error(`refused: ${req.trim()}`);
			return req.toUpperCase();
		}),
		{
			...log,
			async read(fid, offset, count, signal) {
				pendingReads++;
				try {
					return await log.read!(fid, offset, count, signal);
				} finally {
					pendingReads--;
				}
			},
		} satisfies Node,
		sub,
	]);
	return {
		root,
		sub,
		append(s: string) {
			lines.push(s);
			change.notify();
		},
		end() {
			ended = true;
			change.notify();
		},
		pending: () => pendingReads,
	};
}

async function serve(t: ReturnType<typeof fixture>) {
	const d = mkdtempSync(join(tmpdir(), "ninep-"));
	const dial = `unix!${join(d, "srv")}`;
	const server = new Server({
		owner: "swarm",
		attach: (uname, aname) => {
			if (uname === "nobody") throw new Error("nobody may attach");
			return aname === "sub" ? t.sub : t.root;
		},
	});
	await server.announce(dial);
	cleanups.push(async () => {
		await server.close();
		rmSync(d, { recursive: true, force: true });
	});
	return dial;
}

async function client(dial: string, uname = "glenda", aname?: string) {
	const c = await Client.dial(dial, { uname, ...(aname ? { aname } : {}) });
	cleanups.push(() => c.close());
	return c;
}

const until = async (ok: () => boolean) => {
	for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
	expect(ok()).toBe(true);
};

describe("Server and Client", () => {
	it("lists, stats, reads and asks", async () => {
		const t = fixture();
		const c = await client(await serve(t));
		expect((await c.readdir("/")).map((d) => d.name)).toEqual(["hello", "ask", "log", "sub"]);
		const st = await c.stat("sub");
		expect(st.mode & DMDIR).toBeTruthy();
		expect(st.uid).toBe("swarm");
		expect((await c.stat("hello")).length).toBe(BigInt("hello glenda\n".length));
		expect(await c.readText("hello")).toBe("hello glenda\n");
		expect(await c.readText("sub/../sub/x")).toBe("in sub\n");
		expect(await c.ask("ask", "who is there")).toBe("WHO IS THERE");
		await expect(c.ask("ask", "fail now")).rejects.toThrow("refused: fail now");
		await expect(c.readText("nope")).rejects.toThrow(/does not exist/);
		await expect(c.readText("hello/x")).rejects.toThrow(/does not exist/);
		await expect(c.writeFile("hello", "x")).rejects.toThrow(/permission denied/);
		await expect(c.withOpen("sub", OWRITE, async () => 0)).rejects.toThrow(/is a directory/);
	});

	it("roots an attach at its attach name, and refuses one the tree refuses", async () => {
		const t = fixture();
		const dial = await serve(t);
		const c = await client(dial, "glenda", "sub");
		expect((await c.readdir("/")).map((d) => d.name)).toEqual(["x"]);
		expect(await c.readText("../x")).toBe("in sub\n");
		await expect(Client.dial(dial, { uname: "nobody" })).rejects.toThrow("nobody may attach");
	});

	it("waits at the end of a log, continues from the reader's offset, and ends", async () => {
		const t = fixture();
		const c = await client(await serve(t));
		t.append("1 posted\n");
		const fid = await c.walk("log");
		await c.open(fid, OREAD);
		expect(Buffer.from(await c.read(fid, 0)).toString()).toBe("1 posted\n");
		const next = c.read(fid, 9);
		await until(() => t.pending() === 1);
		t.append("2 posted\n");
		expect(Buffer.from(await next).toString()).toBe("2 posted\n");
		t.end();
		expect((await c.read(fid, 18)).length).toBe(0);
		await c.clunk(fid);
	});

	it("aborts a waiting read on Tflush and on hang-up", async () => {
		const t = fixture();
		const dial = await serve(t);
		const c = await client(dial);
		const fid = await c.walk("log");
		await c.open(fid, OREAD);
		const ctl = new AbortController();
		const read = c.read(fid, 0, 100, ctl.signal);
		await until(() => t.pending() === 1);
		ctl.abort();
		await expect(read).rejects.toThrow("interrupted");
		await until(() => t.pending() === 0);
		expect(await c.readText("hello")).toBe("hello glenda\n");
		const other = await client(dial);
		const fid2 = await other.walk("log");
		await other.open(fid2, OREAD);
		void other.read(fid2, 0).catch(() => {});
		await until(() => t.pending() === 1);
		other.close();
		await until(() => t.pending() === 0);
	});
});

// The server runs in this process, so the 9p commands must not block its event loop: no execFileSync.
describe.skipIf(!existsSync(ninep))("plan9port's 9p uses the same server", () => {
	const env = { ...process.env, PLAN9: plan9 };
	const run = async (dial: string, ...args: string[]) =>
		(await promisify(execFile)(ninep, ["-a", dial, ...args], { encoding: "utf8", env, timeout: 10_000 })).stdout;

	it("ls, read, stat, rdwr and an attach name", async () => {
		const t = fixture();
		const dial = await serve(t);
		expect((await run(dial, "ls", "/")).split("\n").filter(Boolean)).toEqual(["ask", "hello", "log", "sub"]);
		expect(await run(dial, "read", "hello")).toMatch(/^hello \S+\n$/);
		expect((await run(dial, "-A", "sub", "ls", "/")).trim()).toBe("x");
		expect(await run(dial, "stat", "sub")).toMatch(/'sub'/);
		const rdwr = spawn(ninep, ["-a", dial, "rdwr", "ask"], { env });
		let out = "";
		rdwr.stdout.on("data", (b) => {
			out += b;
		});
		rdwr.stdin.end("ping\n");
		await new Promise((res) => rdwr.on("close", res));
		expect(out).toContain("PING");
	});

	it("a killed 9p read leaves no read waiting in the server", async () => {
		const t = fixture();
		const dial = await serve(t);
		const child = execFile(ninep, ["-a", dial, "read", "log"], { env: { ...process.env, PLAN9: plan9 } });
		await until(() => t.pending() === 1);
		child.kill("SIGTERM");
		await until(() => t.pending() === 0);
	});
});
