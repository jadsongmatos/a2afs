// What a task's members delivered, as files: tasks/<n>/artifacts/ in the run's tree (tasks.ts).
//
//	ndb                one entry per artifact, a line for each of its files, and what is left out, with why
//	<k>/id             the commit's SHA; without git, folder-<member>
//	<k>/name           the commit's subject; without git, whose folder it is
//	<k>/body           the commit as a mail message with its patch, which git am takes (body.patch is
//	                   body too); without git there is none
//	<k>/files/<path>   the files, as the member left them
//
// k counts from 1, in the order the commits landed; the name of an artifact's folder may also be
// its id, or the first 7 digits or more of its SHA. Where the artifacts come from is the caller's:
// controller/deliveries.ts reads them from git's objects or from the member's folder. They are read
// a piece at a time, whatever their size, and nothing says which host or path they are at. What is in
// a member's folder is for that member and the user: a teammate asks it for a copy (../ns.ts).
import type { Artifact } from "../a2a.ts";
import { ndbText } from "../card.ts";
import { formatNdb, type Pair } from "../ndb.ts";
import { QTFILE } from "../ninep/fcall.ts";
import { dir, type Fid, type Node, qidPath } from "../ninep/tree.ts";
import type { MemberId } from "../types.ts";

/** Something to read a piece at a time, from any offset: a large file is never whole in memory. */
export interface ByteSource {
	read(offset: number, count: number): Promise<Uint8Array>;
	/** Whoever opened it is done with it. */
	close(): void;
}

/** What is not served, and why. */
export interface Left {
	what: string;
	why: string;
}

export interface DeliveredFile {
	/** Its path in the repository or in the member's folder, with `/`. */
	path: string;
	size: number;
	exec: boolean;
	/** When it was last written, in ms, if known. */
	at?: number;
	open(): ByteSource;
}

/** One thing a member delivered: a commit on the team branch or, without git, its folder. */
export interface Delivered {
	id: string;
	name: string;
	by: MemberId;
	/** When it was made, in ms, if known. */
	at?: number;
	body?(): ByteSource;
	files: DeliveredFile[];
	left: Left[];
	/** Why `reader`, who opens one of its files, does not get what is in it; undefined when it does, as with what has landed. */
	closed?(reader: string): string | undefined;
}

/** What a task's members delivered, and what of theirs is left out as a whole. */
export interface Delivery {
	artifacts: Delivered[];
	left: Left[];
}

const EMPTY = new Uint8Array(0);
export const slice = (b: Uint8Array, offset: number, count: number): Uint8Array =>
	offset >= b.length ? EMPTY : b.subarray(offset, offset + count);

/** A read-only file of the tree. */
export const readFile = (path: string, ops: Partial<Node>): Node => ({
	name: path.split("/").at(-1)!,
	qid: { type: QTFILE, vers: 0, path: qidPath(path) },
	mode: 0o444,
	...ops,
});

/** A text that takes a while to make: it is made when the file is opened, so its length is not known before. */
export const laterFile = (path: string, render: () => Promise<string>): Node =>
	readFile(path, {
		async open(fid) {
			fid.aux = Buffer.from(await render(), "utf8");
		},
		read: (fid, offset, count) => slice(fid.aux as Buffer, offset, count),
	});

/** A file read from its source, a piece at a time. */
const sourceFile = (path: string, open: (fid: Fid) => ByteSource, more: Partial<Node> = {}): Node =>
	readFile(path, {
		open(fid: Fid) {
			fid.aux = open(fid);
		},
		read: (fid, offset, count) => (fid.aux as ByteSource).read(offset, count),
		clunk: (fid) => (fid.aux as ByteSource).close(),
		...more,
	});

const seconds = (at: number | undefined): Partial<Node> =>
	at === undefined ? {} : { mtime: () => Math.floor(at / 1000) };

/** The folder of the artifact's files whose path starts with `prefix` ("" or "a/b/"). */
function filesDir(path: string, a: Delivered, prefix = ""): Node {
	const open = (f: DeliveredFile) => (fid: Fid) => {
		const why = a.closed?.(fid.uname);
		if (why) throw new Error(`permission denied: ${why}`);
		return f.open();
	};
	return dir(path, () => {
		const names = new Map<string, DeliveredFile | undefined>();
		for (const f of a.files) {
			if (!f.path.startsWith(prefix)) continue;
			const [name = "", ...rest] = f.path.slice(prefix.length).split("/");
			names.set(name, rest.length ? undefined : f);
		}
		return [...names].map(([name, f]) =>
			f
				? sourceFile(`${path}/${name}`, open(f), {
						mode: f.exec ? 0o555 : 0o444,
						length: () => f.size,
						...seconds(f.at),
					})
				: filesDir(`${path}/${name}`, a, `${prefix}${name}/`),
		);
	});
}

function artifactDir(path: string, a: Delivered): Node {
	const text = (name: string, s: string) =>
		readFile(`${path}/${name}`, {
			length: () => Buffer.byteLength(s),
			read: (_fid, offset, count) => slice(Buffer.from(s, "utf8"), offset, count),
			...seconds(a.at),
		});
	const body = a.body && sourceFile(`${path}/body`, a.body, seconds(a.at));
	const list = [
		text("id", `${a.id}\n`),
		text("name", `${a.name}\n`),
		...(body ? [body] : []),
		filesDir(`${path}/files`, a),
	];
	return {
		...dir(path, () => list),
		// A name with a suffix, body.patch, is body: a program that goes by names opens it, as in upas/fs.
		lookup: (name) => list.find((n) => n.name === name) ?? (/^body\./.test(name) ? body : undefined),
	};
}

const p = (attr: string, val: string): Pair => ({ attr, val: ndbText(val) });
const leftLine = (l: Left): Pair[] => [p("left", l.what), p("why", l.why)];

/** The artifacts as ndb text: what there is, and what is left out. */
export function deliveryNdb(d: Delivery): string {
	return formatNdb([
		...d.artifacts.map((a, i) => [
			[
				p("artifact", String(i + 1)),
				p("agent", a.by),
				p("id", a.id),
				...(a.at === undefined ? [] : [p("date", new Date(a.at).toISOString())]),
				p("name", a.name),
			],
			...a.files.map((f) => [p("file", f.path), p("size", String(f.size)), ...(f.exec ? [p("exec", "yes")] : [])]),
			...a.left.map(leftLine),
		]),
		...d.left.map((l) => [leftLine(l)]),
	]);
}

/** A path of the tree as a URL reference: relative to the run's root, so that it names no host. */
const ref = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** The artifacts in A2A's form. Each part names a file of the run's tree, by its path there; none holds its content. */
export const deliveryToA2a = (d: Delivery, path: string): Artifact[] =>
	d.artifacts.map((a, i) => {
		const at = `${path}/${i + 1}`;
		return {
			artifactId: a.id,
			name: a.name,
			parts: [
				...(a.body ? [{ url: ref(`${at}/body`), mediaType: "text/x-patch" }] : []),
				...a.files.map((f) => ({
					url: ref(`${at}/files/${f.path}`),
					filename: f.path,
					metadata: { size: f.size, ...(f.exec ? { exec: true } : {}) },
				})),
			],
			metadata: {
				agent: a.by,
				...(a.at === undefined ? {} : { date: new Date(a.at).toISOString() }),
				...(a.left.length ? { left: a.left } : {}),
			},
		};
	});

/** The folder of a task's artifacts, asked for again on each listing and walk. */
export function artifactsDir(path: string, delivered: () => Promise<Delivery>): Node {
	const ndb = laterFile(`${path}/ndb`, async () => deliveryNdb(await delivered()));
	const all = async () => (await delivered()).artifacts;
	return {
		...dir(path, () => []),
		children: async () => [ndb, ...(await all()).map((a, i) => artifactDir(`${path}/${i + 1}`, a))],
		async lookup(name) {
			if (name === "ndb") return ndb;
			const list = await all();
			const i = /^[1-9]\d{0,5}$/.test(name)
				? Number(name) - 1
				: list.findIndex((a) => a.id === name || (/^[0-9a-f]{7,}$/.test(name) && a.id.startsWith(name)));
			const a = list[i];
			return a && artifactDir(`${path}/${i + 1}`, a);
		},
	};
}
