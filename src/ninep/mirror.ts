// Another 9P server's tree, through one connection to it (client.ts): what plan9port's srv -a
// does with a connection it has authenticated, posting it for clients that do not authenticate.
// Each node asks the server behind it when it is walked, listed, opened, read or written, so the
// mirror is always the server's tree as it is now. `override` serves a path itself instead.
import type { Client } from "./client.ts";
import { type Dir, DMDIR } from "./fcall.ts";
import type { Node } from "./tree.ts";

/** What a mirror needs: the connection, and the paths it serves itself. */
export interface MirrorOptions {
	/** A node to serve at `path` (slash-separated, from the root) instead of the server's. */
	override?(path: string): Node | undefined;
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** The node for `path` on the server, whose stat is `d`. */
export function remoteNode(c: Client, path: string, d: Dir, opts: MirrorOptions = {}): Node {
	const base = {
		name: d.name,
		qid: d.qid,
		mode: d.mode,
		length: () => Number(d.length),
		mtime: () => d.mtime,
	};
	const at = (name: string, stat: Dir) => {
		const p = join(path, name);
		return opts.override?.(p) ?? remoteNode(c, p, stat, opts);
	};
	if (d.mode & DMDIR)
		return {
			...base,
			async children() {
				return (await c.readdir(path)).map((e) => at(e.name, e));
			},
			async lookup(name) {
				const p = join(path, name);
				const own = opts.override?.(p);
				if (own) return own;
				const stat = await c.stat(p).catch((err: Error) => {
					if (/file does not exist$/.test(err.message)) return undefined;
					// Any other reason is the server's, for whoever asks: that it has ended, say.
					throw err;
				});
				return stat && remoteNode(c, p, stat, opts);
			},
		};
	return {
		...base,
		async open(fid, mode) {
			const f = await c.walk(path);
			try {
				await c.open(f, mode);
			} catch (err) {
				await c.clunk(f).catch(() => {});
				throw err;
			}
			fid.aux = f;
		},
		read: (fid, offset, count, signal) => c.read(fid.aux as number, offset, count, signal),
		write: (fid, offset, data) => c.write(fid.aux as number, offset, data),
		clunk(fid, dropped) {
			if (typeof fid.aux !== "number") return;
			return dropped ? c.discard(fid.aux) : c.clunk(fid.aux);
		},
	};
}

/** The server's tree at `path` ("" for its root), as a mirror. */
export async function mirror(c: Client, path = "", opts: MirrorOptions = {}): Promise<Node> {
	return remoteNode(c, path, await c.stat(path), opts);
}
