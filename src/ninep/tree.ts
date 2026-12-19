// The files a 9P server serves: synthetic nodes, each with a qid and the operations it allows.
// A node answers for itself, the way a Plan 9 file server's files do: a directory lists its
// children, a file reads and writes bytes at offsets. The helpers below build the kinds this
// project needs: a text file read as a snapshot per open, a file you write a request to and read
// its answer from (as /net/cs is used), and a log whose reads at its end wait for more.
import { createHash } from "node:crypto";
import { DMDIR, type Qid, QTDIR, QTFILE } from "./fcall.ts";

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
	clunk?(fid: Fid): void;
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

/** Wakes everyone waiting for a change. */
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
