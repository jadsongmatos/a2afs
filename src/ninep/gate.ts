// A tree that can be shut: while it is, every operation on its files fails at once with the reason,
// and a read that was waiting fails too. What stands behind such a tree can go away and come back
// (the agents of another computer, ../remote), and a reader must hear why, not hang.
import type { Fid, Node } from "./tree.ts";

export class Gate {
	private why: string | undefined;
	/** How to interrupt each read that waits. */
	private waits = new Set<() => void>();

	/** The reason it is shut, or undefined while it is open. */
	get shutBy(): string | undefined {
		return this.why;
	}

	open(): void {
		this.why = undefined;
	}

	/** Shut it, or give a new reason: the reads that wait are answered with it now. */
	shut(why: string): void {
		this.why = why;
		for (const stop of [...this.waits]) stop();
	}

	/** Throws the reason while it is shut. */
	pass(): void {
		if (this.why !== undefined) throw new Error(this.why);
	}

	/** `n`, and all that is under it, behind this gate. */
	node(n: Node): Node {
		const { children, lookup, open, read, write, clunk } = n;
		return {
			...n,
			...(children
				? {
						children: async (fid: Fid) => {
							this.pass();
							return (await children.call(n, fid)).map((c) => this.node(c));
						},
					}
				: {}),
			...(lookup
				? {
						lookup: async (name: string, fid: Fid) => {
							this.pass();
							const found = await lookup.call(n, name, fid);
							return found && this.node(found);
						},
					}
				: {}),
			...(open
				? {
						open: (fid: Fid, mode: number) => {
							this.pass();
							return open.call(n, fid, mode);
						},
					}
				: {}),
			...(read
				? {
						read: async (fid: Fid, offset: number, count: number, signal: AbortSignal) => {
							this.pass();
							const ctl = new AbortController();
							const stop = () => ctl.abort();
							this.waits.add(stop);
							signal.addEventListener("abort", stop, { once: true });
							try {
								return await read.call(n, fid, offset, count, ctl.signal);
							} catch (err) {
								if (!signal.aborted) this.pass();
								throw err;
							} finally {
								this.waits.delete(stop);
								signal.removeEventListener("abort", stop);
							}
						},
					}
				: {}),
			...(write
				? {
						write: (fid: Fid, offset: number, data: Uint8Array, signal: AbortSignal) => {
							this.pass();
							return write.call(n, fid, offset, data, signal);
						},
					}
				: {}),
			...(clunk
				? {
						// Closing always frees the file. What closing it would have sent is thrown away while shut.
						clunk: async (fid: Fid, dropped?: boolean) => {
							const why = this.why;
							await clunk.call(n, fid, dropped || why !== undefined);
							if (!dropped) this.pass();
						},
					}
				: {}),
		};
	}
}
