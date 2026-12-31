// A 9P2000 file server over a tree of synthetic nodes (tree.ts), one per attach. Requests on a
// connection are answered concurrently, so a read that waits does not hold up the others, and a
// Tflush aborts the request it names.
//
// Without `auth`, there is no authentication: every attach is the user it names. With it, a client
// authenticates the 9P way: Tauth gives it an auth fid, it reads the server's challenge from that
// fid and writes its answer, and then attaches with it. An attach without a good auth fid is the
// user none. What the challenge and the answer are is up to `auth` (the swarm's is NIP-42's).
//
// `limits` bounds what one connection may make the server hold, for a server that other computers
// reach (../remote).
import { randomUUID } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { parseDial } from "./dial.ts";
import {
	type Dir,
	DMDIR,
	type Fcall,
	frameSize,
	IOHDRSZ,
	MAXWELEM,
	NOFID,
	NOTAG,
	OEXEC,
	ORCLOSE,
	ORDWR,
	OTRUNC,
	OWRITE,
	pack,
	packDir,
	QTAUTH,
	unpack,
	unpackDirs,
	VERSION,
} from "./fcall.ts";
import { type Fid, type Node, qidPath } from "./tree.ts";

/** One client's authentication on its auth fid: the client reads the challenge, then writes its answer. */
export interface AuthConversation {
	/** What the auth fid reads. */
	readonly challenge: string;
	/** Check the answer, written in one write: throw to refuse it. */
	answer(text: string): void | Promise<void>;
}

/** What one connection may make a server hold. */
export interface ConnLimits {
	/** Fids at once, open files among them. */
	fids: number;
	/** Requests at once whose work is not done: reads that wait among them, and flushed ones that still run. */
	requests: number;
	/** Requests in one second: past it, the server reads no more of them until the second is over. */
	rate: number;
	/** Bytes of answers the client has not taken yet: past it, the server reads no more of its requests until it has. */
	unsent: number;
}

export interface ServerOptions {
	/** The root for an attach: who attaches, and the tree they name (aname). Throw to refuse. */
	attach(uname: string, aname: string): Node | Promise<Node>;
	/** The owner shown in stat. */
	owner?: string;
	/** The largest message this server takes. */
	maxMsize?: number;
	/**
	 * How `uname` authenticates to the tree `aname`, or undefined when it cannot (Tauth then says
	 * authentication is not required, and the client attaches as none). With `auth`, only an attach
	 * with an auth fid that authenticated is the user it names.
	 */
	auth?(uname: string, aname: string): AuthConversation | undefined;
	/** Without them, a connection is not limited: its client is a process of this user's. */
	limits?: ConnLimits;
}

type Options = Required<Omit<ServerOptions, "auth" | "limits">> & Pick<ServerOptions, "auth" | "limits">;

/** The user of an attach that did not authenticate, on a server that authenticates. */
export const NONE = "none";

interface FidState extends Fid {
	node: Node;
	/** From the root down to node, for walks to "..". */
	path: Node[];
	opened: boolean;
	/** A directory read: its entries, packed when it was opened, and where the next read must start. */
	dirents?: Buffer[];
	/** An auth fid: the tree it is for, and whether its answer was taken. */
	auth?: { aname: string; ok: boolean };
	dirAt?: { offset: number; index: number };
}

const DEFAULT_MSIZE = 8192 + IOHDRSZ;

class Refusal extends Error {}
const refuse = (msg: string): never => {
	throw new Refusal(msg);
};

const now = () => Math.floor(Date.now() / 1000);

/** The stat of a node. */
export function statOf(node: Node, owner: string, fid: Fid): Dir {
	const t = node.mtime?.() ?? now();
	return {
		type: 0,
		dev: 0,
		qid: node.qid,
		mode: node.mode,
		atime: t,
		mtime: t,
		length: node.mode & DMDIR ? 0n : BigInt(node.length?.(fid) ?? 0),
		name: node.name,
		uid: owner,
		gid: owner,
		muid: owner,
	};
}

class Conn {
	private buf: Buffer = Buffer.alloc(0);
	private fids = new Map<number, FidState>();
	private pending = new Map<number, AbortController>();
	/** The requests whose work is not done, whatever became of their tags. */
	private running = 0;
	/** The requests taken since the time `second` began. */
	private taken = 0;
	private second = Number.NEGATIVE_INFINITY;
	/** Why no more requests are read now: the client has not taken its answers, or it asked too much this second. */
	private full = false;
	private late = false;
	private msize = DEFAULT_MSIZE;

	constructor(
		private sock: Socket,
		private opts: Options,
	) {
		sock.on("data", (chunk: Buffer) => this.input(chunk));
		sock.on("error", () => {});
		sock.on("close", () => this.reset());
	}

	private input(chunk: Buffer): void {
		this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
		for (;;) {
			const size = frameSize(this.buf);
			if (size === undefined) return;
			if (size < 7 || size > Math.max(this.msize, this.opts.maxMsize)) {
				this.sock.destroy();
				return;
			}
			if (this.buf.length < size || !this.inTime()) return;
			const frame = this.buf.subarray(0, size);
			this.buf = this.buf.subarray(size);
			let f: Fcall;
			try {
				f = unpack(Buffer.from(frame));
			} catch {
				this.sock.destroy();
				return;
			}
			void this.request(f);
		}
	}

	/** A request here is not answered yet, or a file is open: whoever reads it has not come to its end, or not closed it. */
	get busy(): boolean {
		return this.pending.size > 0 || [...this.fids.values()].some((f) => f.opened);
	}

	/** Whether anything on it is open as `uname`, or its sign-in under that name has begun. */
	has(uname: string): boolean {
		return [...this.fids.values()].some((f) => f.uname === uname);
	}

	/** Whether one more request may be taken now. When not, the rest is read once the second is over. */
	private inTime(): boolean {
		const { limits } = this.opts;
		if (!limits) return true;
		if (this.late) return false;
		const at = performance.now();
		if (at - this.second >= 1000) {
			this.second = at;
			this.taken = 0;
		}
		if (this.taken++ < limits.rate) return true;
		this.late = true;
		this.flow();
		setTimeout(
			() => {
				this.late = false;
				if (this.sock.destroyed) return;
				this.flow();
				this.input(Buffer.alloc(0));
			},
			1000 - (at - this.second),
		).unref();
		return false;
	}

	private flow(): void {
		if (this.full || this.late) this.sock.pause();
		else this.sock.resume();
	}

	private send(f: Fcall): void {
		if (this.sock.destroyed) return;
		this.sock.write(pack(f));
		const { limits } = this.opts;
		if (limits && !this.full && this.sock.writableLength > limits.unsent) {
			this.full = true;
			this.flow();
			this.sock.once("drain", () => {
				this.full = false;
				this.flow();
			});
		}
	}

	private async request(f: Fcall): Promise<void> {
		if (f.type === "Tflush") {
			// The flushed request's answer, whenever it comes, is not sent: its tag is free once Rflush is.
			this.pending.get(f.oldtag)?.abort();
			this.pending.delete(f.oldtag);
			this.send({ type: "Rflush", tag: f.tag });
			return;
		}
		if (this.opts.limits && this.running >= this.opts.limits.requests) {
			this.send({ type: "Rerror", tag: f.tag, ename: "too many requests at once" });
			return;
		}
		const ctl = new AbortController();
		if (f.tag !== NOTAG) this.pending.set(f.tag, ctl);
		this.running++;
		let reply: Fcall;
		try {
			reply = await this.answer(f, ctl.signal);
		} catch (err) {
			reply = { type: "Rerror", tag: f.tag, ename: err instanceof Error ? err.message : String(err) };
		}
		this.running--;
		if (this.pending.get(f.tag) === ctl) this.pending.delete(f.tag);
		if (!ctl.signal.aborted) this.send(reply);
	}

	private reset(): void {
		for (const ctl of this.pending.values()) ctl.abort();
		this.pending.clear();
		for (const f of this.fids.values()) if (f.opened) void (async () => f.node.clunk?.(f, true))().catch(() => {});
		this.fids.clear();
	}

	private fid(id: number): FidState {
		return this.fids.get(id) ?? refuse("unknown fid");
	}

	/** Keep a new fid, within the connection's limit. */
	private keep(fid: FidState): void {
		const { limits } = this.opts;
		if (limits && !this.fids.has(fid.id) && this.fids.size >= limits.fids) refuse("too many open files");
		this.fids.set(fid.id, fid);
	}

	private iounit(): number {
		return this.msize - IOHDRSZ;
	}

	private async walk1(from: FidState, path: Node[], node: Node, name: string): Promise<{ node: Node; path: Node[] }> {
		if (!(node.mode & DMDIR)) refuse("not a directory");
		if (name === "..") return path.length > 1 ? { node: path.at(-2)!, path: path.slice(0, -1) } : { node, path };
		if (name === "." || name === "" || name.includes("/")) refuse("file does not exist");
		const next = node.lookup
			? await node.lookup(name, from)
			: (await node.children?.(from))?.find((c) => c.name === name);
		if (!next) refuse("file does not exist");
		return { node: next!, path: [...path, next!] };
	}

	private async answer(f: Fcall, signal: AbortSignal): Promise<Fcall> {
		const tag = f.tag;
		switch (f.type) {
			case "Tversion": {
				this.reset();
				this.msize = Math.max(256, Math.min(f.msize, this.opts.maxMsize));
				return {
					type: "Rversion",
					tag,
					msize: this.msize,
					version: f.version.startsWith(VERSION) ? VERSION : "unknown",
				};
			}
			case "Tauth": {
				const conv = this.opts.auth?.(f.uname, f.aname);
				if (!conv) return refuse("authentication not required");
				if (this.fids.has(f.afid)) refuse("fid in use");
				const auth = { aname: f.aname, ok: false };
				const node = authNode(conv, auth);
				this.keep({ id: f.afid, uname: f.uname, mode: ORDWR, node, path: [node], opened: true, auth });
				return { type: "Rauth", tag, aqid: node.qid };
			}
			case "Tattach": {
				if (this.fids.has(f.fid)) refuse("fid in use");
				let uname = f.uname;
				if (this.opts.auth) {
					const a = f.afid === NOFID ? undefined : this.fids.get(f.afid);
					if (f.afid !== NOFID && !a?.auth) refuse("not an auth fid");
					const ok = a?.auth?.ok && a.uname === f.uname && a.auth.aname === f.aname;
					if (!ok) uname = NONE;
				} else if (f.afid !== NOFID) refuse("authentication not required");
				const root = await this.opts.attach(uname, f.aname);
				this.keep({ id: f.fid, uname, mode: 0, node: root, path: [root], opened: false });
				return { type: "Rattach", tag, qid: root.qid };
			}
			case "Twalk": {
				const from = this.fid(f.fid);
				if (from.opened) refuse("cannot walk an open fid");
				if (f.newfid !== f.fid && this.fids.has(f.newfid)) refuse("fid in use");
				if (f.wname.length > MAXWELEM) refuse("too many names");
				let node = from.node;
				let path = from.path;
				const wqid = [];
				for (const name of f.wname) {
					try {
						({ node, path } = await this.walk1(from, path, node, name));
					} catch (err) {
						if (!wqid.length) throw err;
						return { type: "Rwalk", tag, wqid };
					}
					wqid.push(node.qid);
				}
				this.keep({ id: f.newfid, uname: from.uname, mode: 0, node, path, opened: false });
				return { type: "Rwalk", tag, wqid };
			}
			case "Topen": {
				const fid = this.fid(f.fid);
				if (fid.opened) refuse("file already open");
				const node = fid.node;
				const rw = f.mode & 3;
				const writes = rw === OWRITE || rw === ORDWR || (f.mode & OTRUNC) !== 0;
				const reads = rw !== OWRITE;
				if (f.mode & ORCLOSE) refuse("permission denied");
				if (node.mode & DMDIR) {
					if (writes) refuse("is a directory");
					fid.dirents = ((await node.children?.(fid)) ?? []).map((c) => packDir(statOf(c, this.opts.owner, fid)));
					fid.dirAt = { offset: 0, index: 0 };
				} else {
					if (rw === OEXEC) refuse("permission denied");
					if (reads && (!node.read || !(node.mode & 0o444))) refuse("permission denied");
					if (writes && (!node.write || !(node.mode & 0o222))) refuse("permission denied");
					fid.mode = f.mode;
					await node.open?.(fid, f.mode);
				}
				fid.mode = f.mode;
				fid.opened = true;
				return { type: "Ropen", tag, qid: node.qid, iounit: this.iounit() };
			}
			case "Tcreate":
				return refuse("create prohibited");
			case "Tread": {
				const fid = this.fid(f.fid);
				if (!fid.opened || (fid.mode & 3) === OWRITE) refuse("file not open for reading");
				const count = Math.min(f.count, this.iounit());
				const offset = Number(f.offset);
				if (fid.dirents) {
					const at = fid.dirAt!;
					if (offset === 0) Object.assign(at, { offset: 0, index: 0 });
					else if (offset !== at.offset) refuse("bad offset in directory read");
					const out: Buffer[] = [];
					let n = 0;
					while (at.index < fid.dirents.length && n + fid.dirents[at.index]!.length <= count) {
						out.push(fid.dirents[at.index]!);
						n += fid.dirents[at.index]!.length;
						at.index++;
					}
					at.offset += n;
					return { type: "Rread", tag, data: Buffer.concat(out, n) };
				}
				const data = await fid.node.read!(fid, offset, count, signal);
				return { type: "Rread", tag, data: data.length > count ? data.subarray(0, count) : data };
			}
			case "Twrite": {
				const fid = this.fid(f.fid);
				const rw = fid.mode & 3;
				if (!fid.opened || (rw !== OWRITE && rw !== ORDWR)) refuse("file not open for writing");
				const count = await fid.node.write!(fid, Number(f.offset), f.data, signal);
				return { type: "Rwrite", tag, count };
			}
			case "Tclunk": {
				const fid = this.fid(f.fid);
				this.fids.delete(f.fid);
				if (fid.opened) await fid.node.clunk?.(fid);
				return { type: "Rclunk", tag };
			}
			case "Tremove": {
				const fid = this.fid(f.fid);
				this.fids.delete(f.fid);
				if (fid.opened) await fid.node.clunk?.(fid, true);
				return refuse("remove prohibited");
			}
			case "Tstat": {
				const fid = this.fid(f.fid);
				return { type: "Rstat", tag, stat: packDir(statOf(fid.node, this.opts.owner, fid)) };
			}
			case "Twstat": {
				// Allow what changes nothing here: a "don't touch" stat, or truncating a writable file
				// (some clients do that before they write).
				const fid = this.fid(f.fid);
				const [d] = unpackDirs(f.stat);
				const keeps =
					d &&
					d.mode === 0xffffffff &&
					d.mtime === 0xffffffff &&
					d.name === "" &&
					d.uid === "" &&
					d.gid === "" &&
					(d.length === 0xffffffffffffffffn || (d.length === 0n && !!fid.node.write));
				if (!keeps) refuse("wstat prohibited");
				return { type: "Rwstat", tag };
			}
			default:
				return refuse(`unexpected ${f.type}`);
		}
	}
}

/** An auth fid's file: it reads the challenge, and takes one answer. */
function authNode(conv: AuthConversation, state: { ok: boolean }): Node {
	const said = Buffer.from(conv.challenge, "utf8");
	return {
		name: "auth",
		qid: { type: QTAUTH, vers: 0, path: qidPath(`/auth/${randomUUID()}`) },
		mode: 0o600,
		length: () => said.length,
		read: (_fid, offset, count) => said.subarray(offset, offset + count),
		async write(_fid, _offset, data) {
			if (state.ok) refuse("already authenticated");
			await conv.answer(Buffer.from(data).toString("utf8"));
			state.ok = true;
			return data.length;
		},
	};
}

export class Server {
	private listener: NetServer | undefined;
	private conns = new Map<Socket, Conn>();
	private unixPath: string | undefined;
	private opts: Options;

	constructor(opts: ServerOptions) {
		this.opts = { owner: "none", maxMsize: 256 * 1024, ...opts };
	}

	/** Serve one connection, such as one end of a pipe. */
	serve(sock: Socket): void {
		sock.on("close", () => this.conns.delete(sock));
		this.conns.set(sock, new Conn(sock, this.opts));
	}

	/**
	 * Listen at a dial string: `unix!/path` (made private to its owner) or `tcp!host!port`.
	 * Port 0 picks a free one; the dial string to reach it is returned.
	 */
	async announce(dial: string): Promise<string> {
		const where = parseDial(dial);
		const server = createServer((sock) => this.serve(sock));
		this.listener = server;
		await new Promise<void>((res, rej) => {
			server.once("error", rej);
			if ("path" in where) server.listen(where.path, () => res());
			else server.listen(where.port, where.host, () => res());
		});
		if ("path" in where) {
			this.unixPath = where.path;
			chmodSync(where.path, 0o600);
			return dial;
		}
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : where.port;
		return `tcp!${where.host}!${port}`;
	}

	/** Hang up on `uname`, on every connection that it has: it is not let in any more. */
	hangUp(uname: string): void {
		for (const [sock, conn] of this.conns) if (conn.has(uname)) sock.destroy();
	}

	/**
	 * Stop serving and hang up. With `graceMs`, the clients first get to the end of what they have open, for
	 * at most that long: a read that waited is given what it waited for, though the answer comes through
	 * another server (mirror.ts), and so is the read after it, which finds the end of the file.
	 */
	async close(graceMs = 0): Promise<void> {
		const end = Date.now() + graceMs;
		while (Date.now() < end && [...this.conns.values()].some((c) => c.busy)) await new Promise((r) => setTimeout(r, 5));
		for (const s of this.conns.keys()) s.destroy();
		await new Promise<void>((res) => (this.listener ? this.listener.close(() => res()) : res()));
		this.listener = undefined;
		if (this.unixPath) rmSync(this.unixPath, { force: true });
	}
}
