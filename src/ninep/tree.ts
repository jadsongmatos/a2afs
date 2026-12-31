// The files a 9P server serves: synthetic nodes, each with a qid and the operations it allows.
// A node answers for itself, the way a Plan 9 file server's files do: a directory lists its
// children, a file reads and writes bytes at offsets. The helpers below build the kinds this
// project needs: a text file read as a snapshot per open, a file you write a request to and read
// its answer from (as /net/cs is used), and a log whose reads at its end wait for more.
import { createHash } from "node:crypto";
import { DMDIR, OREAD, type Qid, QTDIR, QTFILE } from "./fcall.ts";

/** A fid as a node sees it: who attached, how it was opened, and room for the node's per-open state. */
export interface Fid {
	readonly id: number;
	readonly uname: string;
	mode: number;
	aux?: unknown;
}

export interface Node {
	readonly name: string;
	readonly qid: Qid;
	/** Permission bits, with DMDIR for a directory. */
	readonly mode: number;
	/** A directory's entries now. */
	children?(fid: Fid): Node[] | Promise<Node[]>;
	/** One entry by name; by default, the child of that name. */
	lookup?(name: string, fid: Fid): Node | undefined | Promise<Node | undefined>;
	/** Size in bytes, for stat; the fid is the one stat or the directory read came through. */
	length?(fid: Fid): number;
	mtime?(): number;
	open?(fid: Fid, mode: number): void | Promise<void>;
	read?(fid: Fid, offset: number, count: number, signal: AbortSignal): Uint8Array | Promise<Uint8Array>;
	write?(fid: Fid, offset: number, data: Uint8Array, signal: AbortSignal): number | Promise<number>;
	/**
	 * The client is done with the fid. Closing may act, as a post file sends what was written to it:
	 * the close is answered once it has, with its error if it throws. `dropped` says the client did
	 * not close it: its connection went away, or it removed the file. What it left unfinished is
	 * then thrown away.
	 */
	clunk?(fid: Fid, dropped?: boolean): void | Promise<void>;
}

/** A qid path for a file by its full path in the tree: the same file always gets the same one. */
export function qidPath(path: string): bigint {
	return createHash("sha256").update(path).digest().readBigUInt64LE(0);
}

const base = (path: string) => path.split("/").filter(Boolean).at(-1) ?? "/";

const EMPTY = new Uint8Array(0);

/** A directory whose entries are computed on each listing and walk. */
export function dir(path: string, children: (fid: Fid) => Node[], mode = 0o555): Node {
	return {
		name: base(path),
		qid: { type: QTDIR, vers: 0, path: qidPath(path) },
		mode: DMDIR | mode,
		children,
	};
}

const slice = (b: Uint8Array, offset: number, count: number) =>
	offset >= b.length ? EMPTY : b.subarray(offset, offset + count);

/**
 * A read-only text file whose content is taken when it is opened: one open, one consistent
 * snapshot, as a2afs's status files work.
 */
export function textFile(path: string, render: (fid: Fid) => string, opts: { mtime?: () => number } = {}): Node {
	return {
		name: base(path),
		qid: { type: QTFILE, vers: 0, path: qidPath(path) },
		mode: 0o444,
		length: (fid) => Buffer.byteLength(render(fid)),
		...(opts.mtime ? { mtime: opts.mtime } : {}),
		open(fid) {
			fid.aux = Buffer.from(render(fid), "utf8");
		},
		read(fid, offset, count) {
			return slice(fid.aux as Buffer, offset, count);
		},
	};
}

/** A read-only text file whose content is somewhere else: it is asked for when the file is opened, and the open waits for it. */
export function askedFile(path: string, text: () => Promise<string>): Node {
	return {
		name: base(path),
		qid: { type: QTFILE, vers: 0, path: qidPath(path) },
		mode: 0o444,
		async open(fid) {
			fid.aux = Buffer.from(await text(), "utf8");
		},
		read(fid, offset, count) {
			return slice(fid.aux as Buffer, offset, count);
		},
	};
}

/**
 * A file to ask questions of: each write is one request, and the fid then reads the answer (the
 * way /net/cs and /net/dns are used). The answer function's error is the write's error.
 * A request must arrive in one write.
 */
export function askFile(
	path: string,
	answer: (fid: Fid, request: string) => string | Promise<string>,
	mode = 0o666,
): Node {
	return {
		name: base(path),
		qid: { type: QTFILE, vers: 0, path: qidPath(path) },
		mode,
		open(fid) {
			fid.aux = EMPTY;
		},
		async write(fid, _offset, data) {
			fid.aux = Buffer.from(await answer(fid, Buffer.from(data).toString("utf8")), "utf8");
			return data.length;
		},
		read(fid, offset, count) {
			return slice(fid.aux as Uint8Array, offset, count);
		},
	};
}

/**
 * Hands each file under `node` to `take`: its path there, and all that is in it as `uname` reads it. `leave`
 * says which paths to leave out, with all that is under them. A file whose reads wait for more does so here
 * too, until `signal`. One that cannot be read or taken does not keep the others: what went wrong is returned.
 */
export async function eachFile(
	node: Node,
	take: (path: string, bytes: Uint8Array) => void,
	{ uname, signal, leave = () => false }: { uname: string; signal: AbortSignal; leave?(path: string): boolean },
): Promise<Error[]> {
	const errors: Error[] = [];
	const visit = async (n: Node, path: string): Promise<void> => {
		const fid: Fid = { id: 0, uname, mode: OREAD };
		try {
			signal.throwIfAborted();
			if (n.mode & DMDIR) {
				for (const c of await n.children!(fid)) {
					const at = path ? `${path}/${c.name}` : c.name;
					if (!leave(at)) await visit(c, at);
				}
				return;
			}
			await n.open?.(fid, OREAD);
			const parts: Uint8Array[] = [];
			try {
				for (let at = 0; ; at += parts.at(-1)!.length) {
					const b = await n.read!(fid, at, 64 * 1024, signal);
					if (!b.length) break;
					parts.push(b);
				}
			} finally {
				await n.clunk?.(fid);
			}
			take(path, Buffer.concat(parts));
		} catch (err) {
			errors.push(err as Error);
		}
	};
	await visit(node, "");
	return errors;
}

/**
 * Wakes everyone waiting for a change, as a Mesa monitor's notify does: each woken read checks
 * again whether what it waits for is there (logFile).
 */
export class Change {
	private waiters = new Set<() => void>();

	/** Resolves at the next notify(), or rejects when `signal` aborts (a Tflush). */
	wait(signal: AbortSignal): Promise<void> {
		return new Promise((res, rej) => {
			if (signal.aborted) return rej(new Error("interrupted"));
			const done = () => {
				this.waiters.delete(done);
				signal.removeEventListener("abort", stop);
				res();
			};
			const stop = () => {
				this.waiters.delete(done);
				rej(new Error("interrupted"));
			};
			this.waiters.add(done);
			signal.addEventListener("abort", stop, { once: true });
		});
	}

	notify(): void {
		for (const w of [...this.waiters]) w();
	}
}

/**
 * A condition of a Hoare monitor. The 9P server is the monitor: it handles one request at a time,
 * and a read it holds unanswered is a wait, with the client blocked in its own read. signal(v)
 * hands `v`, what made the condition true, to the first waiting read at once, and that read is
 * answered before the request or timer that signaled it (signal and urgent wait). So the woken
 * read never checks its condition again, and nothing happens between the signal and its answer.
 * A Tflush takes its read out of the queue, and nothing is handed to it.
 */
export class Condition<T> {
	private queue: { give(v: T): void }[] = [];

	/** How many reads wait. */
	get waiting(): number {
		return this.queue.length;
	}

	/** Holds the caller until a signal hands it a value, or rejects when `signal` aborts (a Tflush). */
	wait(signal: AbortSignal): Promise<T> {
		return new Promise((res, rej) => {
			if (signal.aborted) return rej(new Error("interrupted"));
			const waiter = {
				give: (v: T) => {
					signal.removeEventListener("abort", stop);
					res(v);
				},
			};
			const stop = () => {
				this.queue = this.queue.filter((w) => w !== waiter);
				rej(new Error("interrupted"));
			};
			signal.addEventListener("abort", stop, { once: true });
			this.queue.push(waiter);
		});
	}

	/** Hands `v` to the first waiting read; false when no read waits. */
	signal(v: T): boolean {
		const w = this.queue.shift();
		if (!w) return false;
		w.give(v);
		return true;
	}

	/** Hands `v` to every waiting read: what they wait for will not come. */
	signalAll(v: T): void {
		while (this.signal(v));
	}
}

/**
 * A log that only grows. A read below its end returns what is there; a read at its end waits for
 * more, until `ended()` says nothing more will come and the read returns end of file. The offset is
 * the reader's cursor: whoever kept it continues from the next byte.
 */
export function logFile(path: string, log: { bytes(): Uint8Array; change: Change; ended(): boolean }): Node {
	return {
		name: base(path),
		qid: { type: QTFILE, vers: 0, path: qidPath(path) },
		mode: 0o444,
		length: () => log.bytes().length,
		async read(_fid, offset, count, signal) {
			for (;;) {
				const b = log.bytes();
				if (offset < b.length) return b.subarray(offset, offset + count);
				if (log.ended()) return EMPTY;
				await log.change.wait(signal);
			}
		},
	};
}
