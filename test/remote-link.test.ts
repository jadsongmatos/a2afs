// What two computers' connection is made of: TLS keyed by the two users' keys (remote/channel.ts),
// the bounds on what a 9P connection may make this end hold (ninep/server.ts, ninep/client.ts), and
// the gate that says why a tree is away (ninep/gate.ts). Everything listens on 127.0.0.1 only.
import { createServer as createNetServer, connect as netConnect, type Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { Signer } from "../src/identity.ts";
import { Client } from "../src/ninep/client.ts";
import { parseDial } from "../src/ninep/dial.ts";
import { NOTAG, OREAD, pack } from "../src/ninep/fcall.ts";
import { Gate } from "../src/ninep/gate.ts";
import { type ConnLimits, Server } from "../src/ninep/server.ts";
import { Change, dir, logFile, type Node, textFile } from "../src/ninep/tree.ts";
import { dialTls, type Listener, linkKey, listenTls, type Way } from "../src/remote/channel.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

const lab = Signer.generate();
const home = Signer.generate();
const soon = () => AbortSignal.timeout(5000);

/** Wait until `check` holds, for 4 seconds at most. */
async function until(check: () => boolean): Promise<void> {
	for (let i = 0; !check(); i++) {
		if (i > 400) throw new Error(`still not so: ${check}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** The lab's end, on loopback: it accepts home's key, and serves one file to who connects. */
async function listening(accepted: (pubkey: string) => boolean = (k) => k === home.pubkey, signer = lab) {
	const got: { pubkey: string; way: Way; sock: TLSSocket }[] = [];
	const server = new Server({
		owner: "lab",
		attach: () => dir("/", () => [textFile("/greeting", () => "hello from the lab\n")]),
	});
	const listener: Listener = await listenTls("tcp!127.0.0.1!0", {
		signer,
		accepted,
		connections: 8,
		handshakeMs: 500,
		connected: (sock, pubkey, way) => {
			got.push({ pubkey, way, sock });
			if (way === "ask") server.serve(sock);
		},
	});
	cleanups.push(async () => {
		for (const g of got) g.sock.destroy();
		await listener.close();
	});
	return { dial: listener.dial, got };
}

/** A computer in the middle: it passes on what goes by, changed by `edit`. */
async function between(to: string, edit: (chunk: Buffer, way: "up" | "down") => Buffer = (c) => c) {
	const where = parseDial(to) as { host: string; port: number };
	const seen: Buffer[] = [];
	const socks: Socket[] = [];
	const proxy = createNetServer((a) => {
		const b = netConnect(where.port, where.host);
		socks.push(a, b);
		const pass = (from: Socket, dest: Socket, way: "up" | "down") => {
			from.on("data", (c: Buffer) => {
				seen.push(c);
				dest.write(edit(c, way));
			});
			from.on("close", () => dest.destroy());
			from.on("error", () => {});
		};
		pass(a, b, "up");
		pass(b, a, "down");
	});
	await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
	cleanups.push(() => {
		for (const s of socks) s.destroy();
		return new Promise<void>((r) => proxy.close(() => r()));
	});
	return { dial: `tcp!127.0.0.1!${(proxy.address() as { port: number }).port}`, seen };
}

describe("the connection between two computers", () => {
	it("takes both ends' keys, and tells the one that listens who dialed and which end serves", async () => {
		const { dial, got } = await listening();
		const sock = await dialTls(dial, { signer: home, pubkey: lab.pubkey, way: "ask", signal: soon() });
		const c = await Client.over(sock, { uname: "home" });
		expect(await c.readText("greeting")).toBe("hello from the lab\n");
		c.close();
		const back = await dialTls(dial, { signer: home, pubkey: lab.pubkey, way: "serve", signal: soon() });
		expect(got.map((g) => [g.pubkey, g.way])).toEqual([
			[home.pubkey, "ask"],
			[home.pubkey, "serve"],
		]);
		back.destroy();
	});

	it("refuses a key its user has not accepted, before anything is served", async () => {
		const { dial, got } = await listening(() => false);
		await expect(dialTls(dial, { signer: home, pubkey: lab.pubkey, way: "ask", signal: soon() })).rejects.toThrow(
			"it has not accepted this computer's key",
		);
		expect(got).toEqual([]);
	});

	it("refuses someone who names an accepted key without having it", async () => {
		const { dial, got } = await listening();
		const thief = Signer.generate();
		// The thief knows home's public key, which is no secret, and says it is home.
		const posing = Object.assign(Object.create(Signer.prototype) as Signer, {
			pubkey: home.pubkey,
			shared: (pubkey: string) => thief.shared(pubkey),
		});
		await expect(dialTls(dial, { signer: posing, pubkey: lab.pubkey, way: "ask", signal: soon() })).rejects.toThrow();
		expect(got).toEqual([]);
	});

	it("does not take another computer for the one dialed: an address proves nothing", async () => {
		const other = Signer.generate();
		const { dial, got } = await listening(() => true, other);
		await expect(dialTls(dial, { signer: home, pubkey: lab.pubkey, way: "ask", signal: soon() })).rejects.toThrow(
			"it does not have the key you accepted for it",
		);
		expect(got).toEqual([]);
	});

	it("gives nothing to a client that speaks plain 9P, and lets it go in time", async () => {
		const { dial, got } = await listening();
		await expect(Client.dial(dial, { uname: "none", signal: soon() })).rejects.toThrow();
		// Someone who connects and says nothing is let go too.
		const { host, port } = parseDial(dial) as { host: string; port: number };
		const quiet = netConnect(port, host);
		quiet.on("error", () => {});
		await new Promise<void>((r) => quiet.once("close", () => r()));
		expect(got).toEqual([]);
	});

	it("hides what goes by from someone in the middle, and ends when they change it", async () => {
		const { dial } = await listening();
		const quiet = await between(dial);
		const c = await Client.over(
			await dialTls(quiet.dial, { signer: home, pubkey: lab.pubkey, way: "ask", signal: soon() }),
			{ uname: "home" },
		);
		expect(await c.readText("greeting")).toBe("hello from the lab\n");
		c.close();
		const went = Buffer.concat(quiet.seen).toString("latin1");
		expect(went).toContain(home.pubkey);
		expect(went).not.toContain("greeting");
		expect(went).not.toContain("hello from the lab");

		// Once connected, one byte of the lab's answer is turned over on its way.
		let meddle = false;
		const loud = await between(dial, (chunk, way) => {
			if (!meddle || way !== "down") return chunk;
			const b = Buffer.from(chunk);
			b[b.length - 1]! ^= 1;
			return b;
		});
		const d = await Client.over(
			await dialTls(loud.dial, { signer: home, pubkey: lab.pubkey, way: "ask", signal: soon() }),
			{ uname: "home" },
		);
		meddle = true;
		await expect(d.readText("greeting")).rejects.toThrow(/bad record mac/);
	});

	it("has one key per pair of computers and per direction, the same for both ends", () => {
		const key = linkKey(home, home.pubkey, lab.pubkey);
		expect(linkKey(lab, home.pubkey, lab.pubkey).equals(key)).toBe(true);
		expect(linkKey(home, lab.pubkey, home.pubkey).equals(key)).toBe(false);
		expect(linkKey(Signer.generate(), home.pubkey, lab.pubkey).equals(key)).toBe(false);
		expect(key).toHaveLength(32);
	});
});

/** A 9P server with limits: one file, and a log that never has more. */
async function limited(limits: ConnLimits) {
	const change = new Change();
	const server = new Server({
		owner: "lab",
		limits,
		maxMsize: 8192,
		attach: () =>
			dir("/", () => [
				textFile("/a", () => ""),
				logFile("/log", { bytes: () => Buffer.alloc(0), change, ended: () => false }),
			]),
	});
	const dial = await server.announce("tcp!127.0.0.1!0");
	cleanups.push(() => server.close());
	return dial;
}

describe("what one connection may make this end hold", () => {
	it("bounds the open files and the requests that wait", async () => {
		const dial = await limited({ fids: 4, requests: 2, rate: 1000, unsent: 1024 });
		const c = await Client.dial(dial, { uname: "x" });
		cleanups.push(() => c.close());
		// The root is one of them.
		const fids = [await c.walk("log"), await c.walk("a"), await c.walk("a")];
		await expect(c.walk("a")).rejects.toThrow("too many open files");
		await c.clunk(fids[2]!);
		await c.walk("a");
		await c.open(fids[0]!, OREAD);
		const waits = [c.read(fids[0]!, 0), c.read(fids[0]!, 0)];
		for (const w of waits) w.catch(() => {});
		await expect(c.read(fids[0]!, 0)).rejects.toThrow("too many requests at once");
	});

	it("counts a request until its work is done, whatever became of its tag", async () => {
		// A file whose reads never end, not even when they are flushed.
		let began = 0;
		const slow: Node = {
			...textFile("/slow", () => ""),
			read: () => {
				began++;
				return new Promise(() => {});
			},
		};
		const server = new Server({
			limits: { fids: 8, requests: 3, rate: 1000, unsent: 1024 * 1024 },
			attach: () => dir("/", () => [slow]),
		});
		const dial = parseDial(await server.announce("tcp!127.0.0.1!0")) as { host: string; port: number };
		cleanups.push(() => server.close());
		const sock = netConnect(dial.port, dial.host);
		cleanups.push(() => sock.destroy());
		const c = await Client.over(sock, { uname: "x" });
		const fid = await c.walk("slow");
		await c.open(fid, OREAD);
		// One tag again and again, and NOTAG, which only a Tversion may have; each read is given up on.
		const read = (tag: number) => pack({ type: "Tread", tag, fid, offset: 0n, count: 1 });
		const flush = pack({ type: "Tflush", tag: 901, oldtag: 900 });
		sock.write(Buffer.concat(Array.from({ length: 20 }, () => Buffer.concat([read(900), flush, read(NOTAG)]))));
		await expect(c.walk("slow")).rejects.toThrow("too many requests at once");
		expect(began).toBe(3);
	});

	it("takes so many requests in a second, and the rest in the next", async () => {
		const dial = await limited({ fids: 100, requests: 100, rate: 20, unsent: 1024 * 1024 });
		const start = performance.now();
		const c = await Client.dial(dial, { uname: "x" });
		cleanups.push(() => c.close());
		const done: number[] = [];
		await Promise.all(Array.from({ length: 45 }, () => c.walk("a").then(() => done.push(performance.now() - start))));
		// The two that attached count too. Nothing is refused. A busy machine may be slower than this, never faster.
		expect(done).toHaveLength(45);
		expect(done.filter((ms) => ms < 990).length).toBeLessThanOrEqual(18);
		expect(done.filter((ms) => ms < 1990).length).toBeLessThanOrEqual(38);
	});

	it("reads no more requests while the client does not take its answers", async () => {
		const big = new Server({
			owner: "lab",
			limits: { fids: 8, requests: 500, rate: 1_000_000, unsent: 64 * 1024 },
			maxMsize: 8192,
			attach: () => dir("/", () => [textFile("/a", () => "x".repeat(8000))]),
		});
		let held: Socket | undefined;
		const net = createNetServer((s) => {
			held = s;
			big.serve(s);
		});
		await new Promise<void>((r) => net.listen(0, "127.0.0.1", r));
		cleanups.push(() => new Promise<void>((r) => net.close(() => r())));
		const sock = netConnect((net.address() as { port: number }).port, "127.0.0.1");
		sock.on("error", () => {});
		cleanups.push(() => sock.destroy());
		const c = await Client.over(sock, { uname: "x" });
		const fid = await c.walk("a");
		await c.open(fid, OREAD);
		sock.pause();
		// 2 MiB of requests, whose answers would come to 128 MiB, and none of them read.
		const reads = Array.from({ length: 1000 }, (_, tag) => pack({ type: "Tread", tag, fid, offset: 0n, count: 8000 }));
		const all = Buffer.concat(Array.from({ length: 90 }, () => Buffer.concat(reads)));
		sock.write(all);
		await until(() => held!.isPaused());
		// What it holds is the answers to the requests it had taken already, 500 at most each time it reads.
		expect(held!.writableLength).toBeLessThan(16 * 1024 * 1024);
	});

	it("does not keep an answer over the size agreed", async () => {
		// A server that says its answer is 1 GiB long.
		const server = createNetServer((s) => {
			s.on("error", () => {});
			s.once("data", () => s.write(Buffer.from([0, 0, 0, 0x40, 101, 0xff, 0xff])));
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
		const dial = `tcp!127.0.0.1!${(server.address() as { port: number }).port}`;
		await expect(Client.dial(dial, { uname: "x", signal: soon() })).rejects.toThrow(/over the 8216 agreed/);
	});

	it("gives up a dial when told to", async () => {
		const server = createNetServer((s) => {
			s.on("error", () => {});
			cleanups.push(() => s.destroy());
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
		const dial = `tcp!127.0.0.1!${(server.address() as { port: number }).port}`;
		await expect(Client.dial(dial, { uname: "x", signal: AbortSignal.timeout(50) })).rejects.toThrow("interrupted");
	});
});

describe("Gate", () => {
	it("fails every operation with the reason while shut, a read that waits too, and passes them again once open", async () => {
		const gate = new Gate();
		const change = new Change();
		let sent = 0;
		const post = {
			...textFile("/post", () => ""),
			mode: 0o666,
			write: (_f: unknown, _o: number, d: Uint8Array) => d.length,
			clunk: (_f: unknown, dropped?: boolean) => {
				if (!dropped) sent++;
			},
		};
		const root = dir("/", () => [
			textFile("/card", () => "agent=x\n"),
			logFile("/log", { bytes: () => Buffer.alloc(0), change, ended: () => false }),
			post,
		]);
		const server = new Server({ owner: "x", attach: () => gate.node(root) });
		const dial = await server.announce("tcp!127.0.0.1!0");
		cleanups.push(() => server.close());
		const c = await Client.dial(dial, { uname: "x" });
		cleanups.push(() => c.close());

		const log = await c.walk("log");
		await c.open(log, OREAD);
		const waiting = c.read(log, 0);
		const half = await c.walk("post");
		await c.open(half, 1);
		await c.write(half, 0, Buffer.from("half a po"));
		await c.stat("card");
		gate.shut("lab is away: connection refused");
		await expect(waiting).rejects.toThrow("lab is away: connection refused");
		await expect(c.readText("card")).rejects.toThrow("lab is away: connection refused");
		await expect(c.readdir("")).rejects.toThrow("lab is away: connection refused");
		await expect(c.read(log, 0)).rejects.toThrow("lab is away: connection refused");
		// What closing would have sent is thrown away, and the close says why.
		await expect(c.clunk(half)).rejects.toThrow("lab is away: connection refused");
		expect(sent).toBe(0);
		gate.open();
		expect(await c.readText("card")).toBe("agent=x\n");
		await c.writeFile("post", "whole");
		expect(sent).toBe(1);
	});
});
