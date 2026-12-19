// 9P2000 messages (intro(5) in Plan 9's manual): the protocol every Plan 9 file server speaks.
// Each message is size[4] type[1] tag[2] and its fields, little-endian; a string is a 2-byte length
// and UTF-8 bytes. This is the codec only: server.ts and client.ts speak it over a stream.

export const VERSION = "9P2000";
export const NOTAG = 0xffff;
export const NOFID = 0xffffffff;
/** Room a Tread or Twrite header takes, so iounit = msize - IOHDRSZ. */
export const IOHDRSZ = 24;
export const MAXWELEM = 16;

export const QTDIR = 0x80;
/** The qid type of an auth fid. */
export const QTAUTH = 0x08;
export const QTAPPEND = 0x40;
export const QTFILE = 0;
export const DMDIR = 0x80000000;
export const DMAPPEND = 0x40000000;

export const OREAD = 0;
export const OWRITE = 1;
export const ORDWR = 2;
export const OEXEC = 3;
export const OTRUNC = 0x10;
export const ORCLOSE = 0x40;

export interface Qid {
	type: number;
	vers: number;
	path: bigint;
}

/** A directory entry (stat(5)). */
export interface Dir {
	type: number;
	dev: number;
	qid: Qid;
	mode: number;
	atime: number;
	mtime: number;
	length: bigint;
	name: string;
	uid: string;
	gid: string;
	muid: string;
}

export type Fcall =
	| { type: "Tversion"; tag: number; msize: number; version: string }
	| { type: "Rversion"; tag: number; msize: number; version: string }
	| { type: "Tauth"; tag: number; afid: number; uname: string; aname: string }
	| { type: "Rauth"; tag: number; aqid: Qid }
	| { type: "Tattach"; tag: number; fid: number; afid: number; uname: string; aname: string }
	| { type: "Rattach"; tag: number; qid: Qid }
	| { type: "Rerror"; tag: number; ename: string }
	| { type: "Tflush"; tag: number; oldtag: number }
	| { type: "Rflush"; tag: number }
	| { type: "Twalk"; tag: number; fid: number; newfid: number; wname: string[] }
	| { type: "Rwalk"; tag: number; wqid: Qid[] }
	| { type: "Topen"; tag: number; fid: number; mode: number }
	| { type: "Ropen"; tag: number; qid: Qid; iounit: number }
	| { type: "Tcreate"; tag: number; fid: number; name: string; perm: number; mode: number }
	| { type: "Rcreate"; tag: number; qid: Qid; iounit: number }
	| { type: "Tread"; tag: number; fid: number; offset: bigint; count: number }
	| { type: "Rread"; tag: number; data: Uint8Array }
	| { type: "Twrite"; tag: number; fid: number; offset: bigint; data: Uint8Array }
	| { type: "Rwrite"; tag: number; count: number }
	| { type: "Tclunk"; tag: number; fid: number }
	| { type: "Rclunk"; tag: number }
	| { type: "Tremove"; tag: number; fid: number }
	| { type: "Rremove"; tag: number }
	| { type: "Tstat"; tag: number; fid: number }
	| { type: "Rstat"; tag: number; stat: Uint8Array }
	| { type: "Twstat"; tag: number; fid: number; stat: Uint8Array }
	| { type: "Rwstat"; tag: number };

export type FcallType = Fcall["type"];
export type FcallOf<T extends FcallType> = Extract<Fcall, { type: T }>;

const CODES: Record<FcallType, number> = {
	Tversion: 100,
	Rversion: 101,
	Tauth: 102,
	Rauth: 103,
	Tattach: 104,
	Rattach: 105,
	Rerror: 107,
	Tflush: 108,
	Rflush: 109,
	Twalk: 110,
	Rwalk: 111,
	Topen: 112,
	Ropen: 113,
	Tcreate: 114,
	Rcreate: 115,
	Tread: 116,
	Rread: 117,
	Twrite: 118,
	Rwrite: 119,
	Tclunk: 120,
	Rclunk: 121,
	Tremove: 122,
	Rremove: 123,
	Tstat: 124,
	Rstat: 125,
	Twstat: 126,
	Rwstat: 127,
};
const NAMES = new Map(Object.entries(CODES).map(([k, v]) => [v, k as FcallType]));

class Writer {
	private parts: Buffer[] = [];
	private n = 0;
	private push(b: Buffer) {
		this.parts.push(b);
		this.n += b.length;
	}
	u8(v: number) {
		const b = Buffer.alloc(1);
		b.writeUInt8(v);
		this.push(b);
	}
	u16(v: number) {
		const b = Buffer.alloc(2);
		b.writeUInt16LE(v);
		this.push(b);
	}
	u32(v: number) {
		const b = Buffer.alloc(4);
		b.writeUInt32LE(v >>> 0);
		this.push(b);
	}
	u64(v: bigint) {
		const b = Buffer.alloc(8);
		b.writeBigUInt64LE(BigInt.asUintN(64, v));
		this.push(b);
	}
	str(s: string) {
		const b = Buffer.from(s, "utf8");
		if (b.length > 0xffff) throw new Error("9P string too long");
		this.u16(b.length);
		this.push(b);
	}
	bytes(b: Uint8Array) {
		this.push(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
	}
	qid(q: Qid) {
		this.u8(q.type);
		this.u32(q.vers);
		this.u64(q.path);
	}
	get length() {
		return this.n;
	}
	done(): Buffer {
		return Buffer.concat(this.parts, this.n);
	}
}

class Reader {
	private at = 0;
	constructor(private b: Buffer) {}
	private need(n: number) {
		if (this.at + n > this.b.length) throw new Error("short 9P message");
	}
	u8() {
		this.need(1);
		return this.b.readUInt8(this.at++);
	}
	u16() {
		this.need(2);
		const v = this.b.readUInt16LE(this.at);
		this.at += 2;
		return v;
	}
	u32() {
		this.need(4);
		const v = this.b.readUInt32LE(this.at);
		this.at += 4;
		return v;
	}
	u64() {
		this.need(8);
		const v = this.b.readBigUInt64LE(this.at);
		this.at += 8;
		return v;
	}
	bytes(n: number): Uint8Array {
		this.need(n);
		const v = this.b.subarray(this.at, this.at + n);
		this.at += n;
		return v;
	}
	str() {
		return Buffer.from(this.bytes(this.u16())).toString("utf8");
	}
	qid(): Qid {
		return { type: this.u8(), vers: this.u32(), path: this.u64() };
	}
	end() {
		if (this.at !== this.b.length) throw new Error("9P message has extra bytes");
	}
}

/** A message as bytes on the wire, size field included. */
export function pack(f: Fcall): Buffer {
	const w = new Writer();
	w.u8(CODES[f.type]);
	w.u16(f.tag);
	switch (f.type) {
		case "Tversion":
		case "Rversion":
			w.u32(f.msize);
			w.str(f.version);
			break;
		case "Tauth":
			w.u32(f.afid);
			w.str(f.uname);
			w.str(f.aname);
			break;
		case "Rauth":
			w.qid(f.aqid);
			break;
		case "Tattach":
			w.u32(f.fid);
			w.u32(f.afid);
			w.str(f.uname);
			w.str(f.aname);
			break;
		case "Rattach":
			w.qid(f.qid);
			break;
		case "Rerror":
			w.str(f.ename);
			break;
		case "Tflush":
			w.u16(f.oldtag);
			break;
		case "Twalk":
			if (f.wname.length > MAXWELEM) throw new Error("too many names in walk");
			w.u32(f.fid);
			w.u32(f.newfid);
			w.u16(f.wname.length);
			for (const n of f.wname) w.str(n);
			break;
		case "Rwalk":
			w.u16(f.wqid.length);
			for (const q of f.wqid) w.qid(q);
			break;
		case "Topen":
			w.u32(f.fid);
			w.u8(f.mode);
			break;
		case "Ropen":
		case "Rcreate":
			w.qid(f.qid);
			w.u32(f.iounit);
			break;
		case "Tcreate":
			w.u32(f.fid);
			w.str(f.name);
			w.u32(f.perm);
			w.u8(f.mode);
			break;
		case "Tread":
			w.u32(f.fid);
			w.u64(f.offset);
			w.u32(f.count);
			break;
		case "Rread":
			w.u32(f.data.length);
			w.bytes(f.data);
			break;
		case "Twrite":
			w.u32(f.fid);
			w.u64(f.offset);
			w.u32(f.data.length);
			w.bytes(f.data);
			break;
		case "Rwrite":
			w.u32(f.count);
			break;
		case "Tclunk":
		case "Tremove":
		case "Tstat":
			w.u32(f.fid);
			break;
		case "Rstat":
			w.u16(f.stat.length);
			w.bytes(f.stat);
			break;
		case "Twstat":
			w.u32(f.fid);
			w.u16(f.stat.length);
			w.bytes(f.stat);
			break;
		case "Rflush":
		case "Rclunk":
		case "Rremove":
		case "Rwstat":
			break;
	}
	const body = w.done();
	const out = Buffer.alloc(4 + body.length);
	out.writeUInt32LE(out.length);
	body.copy(out, 4);
	return out;
}

/** The message in `frame`, a whole message as read from the wire, size field included. */
export function unpack(frame: Buffer): Fcall {
	const r = new Reader(frame);
	const size = r.u32();
	if (size !== frame.length) throw new Error("9P size does not match the frame");
	const code = r.u8();
	const type = NAMES.get(code);
	if (!type) throw new Error(`unknown 9P message type ${code}`);
	const tag = r.u16();
	let f: Fcall;
	switch (type) {
		case "Tversion":
		case "Rversion":
			f = { type, tag, msize: r.u32(), version: r.str() };
			break;
		case "Tauth":
			f = { type, tag, afid: r.u32(), uname: r.str(), aname: r.str() };
			break;
		case "Rauth":
			f = { type, tag, aqid: r.qid() };
			break;
		case "Tattach":
			f = { type, tag, fid: r.u32(), afid: r.u32(), uname: r.str(), aname: r.str() };
			break;
		case "Rattach":
			f = { type, tag, qid: r.qid() };
			break;
		case "Rerror":
			f = { type, tag, ename: r.str() };
			break;
		case "Tflush":
			f = { type, tag, oldtag: r.u16() };
			break;
		case "Twalk": {
			const fid = r.u32();
			const newfid = r.u32();
			const n = r.u16();
			if (n > MAXWELEM) throw new Error("too many names in walk");
			const wname: string[] = [];
			for (let i = 0; i < n; i++) wname.push(r.str());
			f = { type, tag, fid, newfid, wname };
			break;
		}
		case "Rwalk": {
			const n = r.u16();
			const wqid: Qid[] = [];
			for (let i = 0; i < n; i++) wqid.push(r.qid());
			f = { type, tag, wqid };
			break;
		}
		case "Topen":
			f = { type, tag, fid: r.u32(), mode: r.u8() };
			break;
		case "Ropen":
		case "Rcreate":
			f = { type, tag, qid: r.qid(), iounit: r.u32() };
			break;
		case "Tcreate":
			f = { type, tag, fid: r.u32(), name: r.str(), perm: r.u32(), mode: r.u8() };
			break;
		case "Tread":
			f = { type, tag, fid: r.u32(), offset: r.u64(), count: r.u32() };
			break;
		case "Rread":
			f = { type, tag, data: r.bytes(r.u32()) };
			break;
		case "Twrite": {
			const fid = r.u32();
			const offset = r.u64();
			f = { type, tag, fid, offset, data: r.bytes(r.u32()) };
			break;
		}
		case "Rwrite":
			f = { type, tag, count: r.u32() };
			break;
		case "Tclunk":
		case "Tremove":
		case "Tstat":
			f = { type, tag, fid: r.u32() };
			break;
		case "Rstat":
			f = { type, tag, stat: r.bytes(r.u16()) };
			break;
		case "Twstat": {
			const fid = r.u32();
			f = { type, tag, fid, stat: r.bytes(r.u16()) };
			break;
		}
		case "Rflush":
		case "Rclunk":
		case "Rremove":
		case "Rwstat":
			f = { type, tag };
			break;
	}
	r.end();
	return f;
}

/** A directory entry as stat(5) lays it out, its own size field first. */
export function packDir(d: Dir): Buffer {
	const w = new Writer();
	w.u16(d.type);
	w.u32(d.dev);
	w.qid(d.qid);
	w.u32(d.mode);
	w.u32(d.atime);
	w.u32(d.mtime);
	w.u64(d.length);
	w.str(d.name);
	w.str(d.uid);
	w.str(d.gid);
	w.str(d.muid);
	const body = w.done();
	const out = Buffer.alloc(2 + body.length);
	out.writeUInt16LE(body.length);
	body.copy(out, 2);
	return out;
}

/** The directory entries in `b`: one stat, or a directory read's run of them. */
export function unpackDirs(b: Uint8Array): Dir[] {
	const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
	const out: Dir[] = [];
	let at = 0;
	while (at < buf.length) {
		if (at + 2 > buf.length) throw new Error("short stat");
		const n = buf.readUInt16LE(at);
		if (at + 2 + n > buf.length) throw new Error("short stat");
		const r = new Reader(buf.subarray(at + 2, at + 2 + n));
		const type = r.u16();
		const dev = r.u32();
		const qid = r.qid();
		const mode = r.u32();
		const atime = r.u32();
		const mtime = r.u32();
		const length = r.u64();
		out.push({ type, dev, qid, mode, atime, mtime, length, name: r.str(), uid: r.str(), gid: r.str(), muid: r.str() });
		at += 2 + n;
	}
	return out;
}

/** The size of the frame at the start of `b`, or undefined until its size field has arrived. */
export function frameSize(b: Buffer): number | undefined {
	return b.length < 4 ? undefined : b.readUInt32LE(0);
}
