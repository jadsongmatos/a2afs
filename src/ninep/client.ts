// A 9P2000 client: dial a server, attach, and use its files by path, as plan9port's 9p(1) does.
// Requests carry their own tags, so several can be outstanding on one connection; aborting a
// request sends Tflush for it.
import { createConnection, type Socket } from "node:net";
import { parseDial } from "./dial.ts";
import {
	type Dir,
	type Fcall,
	type FcallOf,
	type FcallType,
	frameSize,
	IOHDRSZ,
	MAXWELEM,
	NOFID,
	NOTAG,
	ORDWR,
	OREAD,
	OTRUNC,
	OWRITE,
	pack,
	type Qid,
	unpack,
	unpackDirs,
	VERSION,
} from "./fcall.ts";

type Request = Fcall extends infer F ? (F extends { tag: number } ? Omit<F, "tag"> : never) : never;

interface Waiter {
	res: (f: Fcall) => void;
	rej: (e: Error) => void;
}

export interface AttachOptions {
	uname: string;
	aname?: string;
	/** The largest message, 256 KiB unless given: the server may lower it. */
	msize?: number;
	/** Authenticate first: the answer to the server's challenge. */
	auth?: (challenge: string) => string | Promise<string>;
	/** Gives up connecting and attaching when it aborts. Once attached, the connection stays. */
	signal?: AbortSignal;
	/** The most bytes of a file that is read to its end, for a server that is not to be trusted with more. */
	most?: number;
}

/** What a server says when it refuses a request, as opposed to a connection that fails. */
export class Refusal extends Error {}

export class Client {
	private buf: Buffer = Buffer.alloc(0);
	private waiters = new Map<number, Waiter>();
	/** Tags of flushed requests, held until their Rflush frees them. */
	private held = new Set<number>();
	private lastTag = 0;
	private lastFid = 0;
	private closed: Error | undefined;
	private hangups = new Set<() => void>();
	msize = 8192 + IOHDRSZ;
	/** The fid of the attached root. */
	readonly root = 0;

	private constructor(
		private sock: Socket,
		private most = Number.POSITIVE_INFINITY,
	) {
		sock.on("data", (chunk: Buffer) => this.input(chunk));
		sock.on("error", (err) => this.shut(err));
		sock.on("close", () => this.shut(new Error("9P connection closed")));
	}

	/**
	 * Connect to `dial` (unix!/path or tcp!host!port) and attach as `uname` to the tree `aname`.
	 * With `auth`, authenticate first: read the server's challenge from an auth fid, and write
	 * `auth`'s answer to it. A server that refuses to authenticate, or refuses the answer, fails the dial.
	 */
	static async dial(dial: string, opts: AttachOptions): Promise<Client> {
		const where = parseDial(dial);
		const { signal } = opts;
		const sock = await new Promise<Socket>((res, rej) => {
			if (signal?.aborted) return rej(new Error("interrupted"));
			const s = "path" in where ? createConnection(where.path) : createConnection(where.port, where.host);
			const stop = () => s.destroy(new Error("interrupted"));
			signal?.addEventListener("abort", stop, { once: true });
			s.once("connect", () => {
				signal?.removeEventListener("abort", stop);
				res(s);
			});
			s.once("error", (err) => {
				signal?.removeEventListener("abort", stop);
				rej(err);
			});
		});
		return Client.over(sock, opts);
	}

	/** Attach over a connection already made, as dial does over the one it makes. */
	static async over(sock: Socket, opts: AttachOptions): Promise<Client> {
		const c = new Client(sock, opts.most);
		const { signal } = opts;
		const stop = () => {
			sock.destroy();
			c.shut(new Error("interrupted"));
		};
		if (signal?.aborted) stop();
		signal?.addEventListener("abort", stop, { once: true });
		try {
			const v = await c.rpc({ type: "Tversion", msize: opts.msize ?? 256 * 1024, version: VERSION }, "Rversion", {
				tag: NOTAG,
			});
			if (v.version !== VERSION) throw new Error(`server speaks ${v.version}, not ${VERSION}`);
			c.msize = v.msize;
			const aname = opts.aname ?? "";
			let afid = NOFID;
			if (opts.auth) {
				afid = c.fid();
				try {
					await c.rpc({ type: "Tauth", afid, uname: opts.uname, aname }, "Rauth");
					const said: Buffer[] = [];
					for (let off = 0; ; ) {
						const r = await c.rpc({ type: "Tread", fid: afid, offset: BigInt(off), count: c.iounit }, "Rread");
						if (!r.data.length) break;
						said.push(Buffer.from(r.data));
						off += r.data.length;
					}
					const answer = Buffer.from(await opts.auth(Buffer.concat(said).toString("utf8")), "utf8");
					await c.rpc({ type: "Twrite", fid: afid, offset: 0n, data: answer }, "Rwrite");
				} catch (err) {
					throw new Error(`could not authenticate as ${opts.uname}: ${(err as Error).message}`);
				}
			}
			await c.rpc({ type: "Tattach", fid: c.root, afid, uname: opts.uname, aname }, "Rattach");
			if (afid !== NOFID) await c.rpc({ type: "Tclunk", fid: afid }, "Rclunk");
		} catch (err) {
			c.close();
			throw err;
		} finally {
			signal?.removeEventListener("abort", stop);
		}
		return c;
	}

	get iounit(): number {
		return this.msize - IOHDRSZ;
	}

	private input(chunk: Buffer): void {
		this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
		for (;;) {
			const size = frameSize(this.buf);
			// No answer may be over msize: a server that says it is would have us keep all it sends.
			if (size !== undefined && (size < 7 || size > this.msize)) {
				this.sock.destroy();
				this.shut(new Error(`9P: a message of ${size} bytes, over the ${this.msize} agreed`));
				return;
			}
			if (size === undefined || this.buf.length < size) return;
			let f: Fcall;
			try {
				f = unpack(Buffer.from(this.buf.subarray(0, size)));
			} catch (err) {
				this.sock.destroy();
				this.shut(err instanceof Error ? err : new Error(String(err)));
				return;
			}
			this.buf = this.buf.subarray(size);
			const w = this.waiters.get(f.tag);
			this.waiters.delete(f.tag);
			w?.res(f);
		}
	}

	/** Call `fn` once when the connection is gone. */
	onHangup(fn: () => void): void {
		if (this.closed) fn();
		else this.hangups.add(fn);
	}

	private shut(err: Error): void {
		if (!this.closed) {
			this.closed = err;
			for (const fn of this.hangups) fn();
			this.hangups.clear();
		}
		for (const w of this.waiters.values()) w.rej(this.closed);
		this.waiters.clear();
	}

	private tag(): number {
		for (let i = 0; i < 0xffff; i++) {
			this.lastTag = (this.lastTag + 1) % 0xffff;
			if (!this.waiters.has(this.lastTag) && !this.held.has(this.lastTag)) return this.lastTag;
		}
		throw new Error("no free 9P tag");
	}

	/** A fresh fid number. */
	fid(): number {
		this.lastFid = (this.lastFid + 1) % NOFID || 1;
		return this.lastFid;
	}

	/** Send `req` and wait for its answer of type `want`; an Rerror is thrown as a Refusal with its message. */
	async rpc<T extends FcallType>(
		req: Request,
		want: T,
		opts: { signal?: AbortSignal; tag?: number } = {},
	): Promise<FcallOf<T>> {
		if (this.closed) throw this.closed;
		const { signal } = opts;
		if (signal?.aborted) throw new Error("interrupted");
		const tag = opts.tag ?? this.tag();
		const reply = await new Promise<Fcall>((res, rej) => {
			this.waiters.set(tag, { res, rej });
			const onAbort = () => {
				if (!this.waiters.has(tag)) return;
				this.waiters.delete(tag);
				this.held.add(tag);
				rej(new Error("interrupted"));
				this.rpc({ type: "Tflush", oldtag: tag }, "Rflush")
					.catch(() => {})
					.finally(() => this.held.delete(tag));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.sock.write(pack({ ...req, tag } as Fcall));
		});
		if (reply.type === "Rerror") throw new Refusal(reply.ename);
		if (reply.type !== want) throw new Error(`9P: wanted ${want}, got ${reply.type}`);
		return reply as FcallOf<T>;
	}

	/** A new fid for `path` (slash-separated, from the root). */
	async walk(path: string): Promise<number> {
		const names = path.split("/").filter(Boolean);
		const fid = this.fid();
		let from = this.root;
		let done = 0;
		do {
			const part = names.slice(done, done + MAXWELEM);
			const r = await this.rpc({ type: "Twalk", fid: from, newfid: fid, wname: part }, "Rwalk");
			if (r.wqid.length < part.length) {
				if (from === fid) await this.clunk(fid);
				throw new Error(`${path}: file does not exist`);
			}
			done += part.length;
			from = fid;
		} while (done < names.length);
		return fid;
	}

	async open(fid: number, mode: number): Promise<{ qid: Qid; iounit: number }> {
		const r = await this.rpc({ type: "Topen", fid, mode }, "Ropen");
		return { qid: r.qid, iounit: r.iounit || this.iounit };
	}

	async read(fid: number, offset: number, count = this.iounit, signal?: AbortSignal): Promise<Uint8Array> {
		const r = await this.rpc(
			{ type: "Tread", fid, offset: BigInt(offset), count: Math.min(count, this.iounit) },
			"Rread",
			signal ? { signal } : {},
		);
		return r.data;
	}

	async write(fid: number, offset: number, data: Uint8Array, signal?: AbortSignal): Promise<number> {
		const req = { type: "Twrite" as const, fid, offset: BigInt(offset), data };
		return (await this.rpc(req, "Rwrite", signal ? { signal } : {})).count;
	}

	async clunk(fid: number): Promise<void> {
		await this.rpc({ type: "Tclunk", fid }, "Rclunk");
	}

	/**
	 * Give up an open file of a swarmfs server without closing it, so that it does not act on what
	 * was written to it (tree.ts clunk): a Tremove, which that server never grants. Any other server
	 * could remove the file.
	 */
	async discard(fid: number): Promise<void> {
		await this.rpc({ type: "Tremove", fid }, "Rremove").catch(() => {});
	}

	/** Open `path`, run `fn` on the open fid, and clunk it whatever happens. */
	async withOpen<T>(path: string, mode: number, fn: (fid: number) => Promise<T>): Promise<T> {
		const fid = await this.walk(path);
		try {
			await this.open(fid, mode);
			return await fn(fid);
		} finally {
			await this.clunk(fid).catch(() => {});
		}
	}

	private async drain(fid: number, signal?: AbortSignal): Promise<Buffer> {
		const parts: Uint8Array[] = [];
		for (let off = 0; ; ) {
			const b = await this.read(fid, off, this.iounit, signal);
			if (!b.length) return Buffer.concat(parts);
			parts.push(b);
			off += b.length;
			if (off > this.most) throw new Error(`the file is over ${this.most} bytes`);
		}
	}

	/** The whole file, read until end of file. */
	async readFile(path: string, signal?: AbortSignal): Promise<Buffer> {
		return this.withOpen(path, OREAD, (fid) => this.drain(fid, signal));
	}

	async readText(path: string, signal?: AbortSignal): Promise<string> {
		return (await this.readFile(path, signal)).toString("utf8");
	}

	/** Write `data` to `path` from its start, in as many writes as it takes. A file that acts when it is closed says here why it did not. */
	async writeFile(path: string, data: string | Uint8Array): Promise<void> {
		const b = typeof data === "string" ? Buffer.from(data, "utf8") : data;
		const fid = await this.walk(path);
		try {
			await this.open(fid, OWRITE | OTRUNC);
			for (let off = 0; off < b.length || off === 0; ) {
				const n = await this.write(fid, off, b.subarray(off, off + this.iounit));
				if (!b.length) break;
				off += n;
			}
		} catch (err) {
			await this.clunk(fid).catch(() => {});
			throw err;
		}
		await this.clunk(fid);
	}

	/** Write one request to `path` and read the whole answer on the same fid, as /net/cs is asked. */
	async ask(path: string, request: string, signal?: AbortSignal): Promise<string> {
		const b = Buffer.from(request, "utf8");
		if (b.length > this.iounit) throw new Error(`${path}: request of ${b.length} bytes is over ${this.iounit}`);
		return this.withOpen(path, ORDWR, async (fid) => {
			await this.write(fid, 0, b, signal);
			return (await this.drain(fid, signal)).toString("utf8");
		});
	}

	async stat(path: string): Promise<Dir> {
		const fid = await this.walk(path);
		try {
			const [d] = unpackDirs((await this.rpc({ type: "Tstat", fid }, "Rstat")).stat);
			if (!d) throw new Error(`${path}: bad stat`);
			return d;
		} finally {
			await this.clunk(fid).catch(() => {});
		}
	}

	async readdir(path: string): Promise<Dir[]> {
		return this.withOpen(path, OREAD, async (fid) => {
			const out: Dir[] = [];
			for (let off = 0; ; ) {
				const b = await this.read(fid, off);
				if (!b.length) return out;
				out.push(...unpackDirs(b));
				off += b.length;
			}
		});
	}

	close(): void {
		this.sock.destroy();
		this.shut(new Error("9P connection closed"));
	}
}
