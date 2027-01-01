// Identity in the style of Nostr (NIP-01): each agent, the user and the system have a secp256k1
// key, and every board post is an event signed with its author's key. A connection to the run's
// files is authenticated once, the way NIP-42 authenticates a client to a relay: the server sends a
// challenge and the client signs it.
//
// The keys are in each one's own folder (home.ts), made when the user starts a plan that names it:
//
//	agents/<id>/key     the secret key, 64 hex digits. Only the agent's own process reads it, and no
//	                    tool may name it, the agent's own included.
//	agents/<id>/pubkey  its public key (x-only, 64 hex digits): the system's copy, and the cards'.
//
// Posts are events of the kinds in POST_KINDS, a block of regular kinds that swarmfs uses and that
// is not registered with Nostr. An agent's card is one too, once the agent signed it (CARD_KIND).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { type Work, workTags } from "./board/work.ts";
import { homeOf, KEY_FILE, PUBKEY_FILE } from "./home.ts";
import type { Refused } from "./keys/revoked.ts";
import { alone } from "./lock.ts";
import type { BoardEntry, PostKind } from "./types.ts";

/** A signed Nostr event (NIP-01). */
export interface NostrEvent {
	/** The sha256 of the serialized event, 64 hex digits. */
	id: string;
	/** The author's public key, 64 hex digits. */
	pubkey: string;
	/** Unix time in seconds. */
	created_at: number;
	kind: number;
	tags: string[][];
	content: string;
	/** The Schnorr signature of the id, 128 hex digits. */
	sig: string;
}

/** What the author says; the signer adds its key, the id and the signature. */
export type EventTemplate = Pick<NostrEvent, "created_at" | "kind" | "tags" | "content">;

/** The board's post kinds as Nostr event kinds. */
export const POST_KINDS: Readonly<Record<PostKind, number>> = {
	brief: 4870,
	message: 4871,
	result: 4872,
	reject: 4873,
	system: 4874,
	alert: 4875,
};

/** The post kind of a Nostr event kind, or undefined when it is none of the board's. */
export function postKindOf(kind: number): PostKind | undefined {
	return (Object.keys(POST_KINDS) as PostKind[]).find((k) => POST_KINDS[k] === kind);
}

/** The kind of a card that its agent signed (introduction.ts), next to the posts' kinds. */
export const CARD_KIND = 4876;
/** And of what an agent's old key signs when it has a new one (keys/changes.ts). */
export const KEY_KIND = 4877;

/** NIP-42's kind for the event that authenticates a client. */
export const AUTH_KIND = 22242;
/** How far, in seconds, an event's created_at may be from the clock of whoever checks it. */
export const SKEW_S = 600;

const HEX32 = /^[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{128}$/;

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

/**
 * NIP-01's serialization, whose sha256 is the event's id. It is JSON.stringify's, as in Nostr's
 * tools; it matches NIP-01's escaping rules for any text cleanText has passed.
 */
export function serialize(e: Omit<NostrEvent, "id" | "sig">): string {
	return JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]);
}

export const eventId = (e: Omit<NostrEvent, "id" | "sig">): string =>
	createHash("sha256").update(serialize(e), "utf8").digest("hex");

/**
 * Text as an event carries it: without control characters other than tab, line feed and carriage
 * return (NIP-01's escaping and JSON.stringify's differ on some of them), and with any unpaired
 * surrogate replaced.
 */
export function cleanText(text: string): string {
	return (
		text
			.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
			// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters to remove.
			.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
	);
}

/** Whoever holds a secret key: it signs events with it and never shows it. */
export class Signer {
	readonly pubkey: string;
	readonly #secret: Uint8Array;

	constructor(secret: Uint8Array) {
		this.#secret = secret;
		this.pubkey = hex(schnorr.getPublicKey(secret));
	}

	sign(t: EventTemplate): NostrEvent {
		const e = { pubkey: this.pubkey, created_at: t.created_at, kind: t.kind, tags: t.tags, content: t.content };
		const id = eventId(e);
		return { id, ...e, sig: hex(schnorr.sign(bytes(id), this.#secret)) };
	}

	/**
	 * What the holder of this key and the holder of `pubkey` can both compute, and no one else: the
	 * x coordinate of their Diffie-Hellman point, as Nostr's NIP-44 takes it. Two computers derive the
	 * key of their connection from it (remote/channel.ts).
	 */
	shared(pubkey: string): Uint8Array {
		if (!HEX32.test(pubkey)) throw new Error("a public key is 64 lowercase hex digits");
		return secp256k1.getSharedSecret(this.#secret, bytes(`02${pubkey}`)).subarray(1);
	}

	/** A signer with a fresh key, for tests and for a key being made. */
	static generate(): Signer {
		return new Signer(schnorr.utils.randomSecretKey());
	}

	/** The secret key as it is kept in a key file. */
	static fromKeyFile(text: string, path = "the key file"): Signer {
		const h = text.trim().toLowerCase();
		if (!HEX32.test(h)) throw new Error(`${path} must hold a secret key as 64 hex digits`);
		try {
			return new Signer(bytes(h));
		} catch {
			throw new Error(`${path} does not hold a valid secp256k1 secret key`);
		}
	}
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/** Whether `v` has the shape of a signed event; verifyEvent checks the rest. */
export function isEvent(v: unknown): v is NostrEvent {
	const e = v as NostrEvent;
	return (
		typeof v === "object" &&
		v !== null &&
		typeof e.id === "string" &&
		typeof e.pubkey === "string" &&
		Number.isSafeInteger(e.created_at) &&
		Number.isSafeInteger(e.kind) &&
		Array.isArray(e.tags) &&
		e.tags.every(isStrings) &&
		typeof e.content === "string" &&
		typeof e.sig === "string"
	);
}

/** Why an event is not valid, or undefined when it is: its id is its hash, and its key signed it. */
export function verifyEvent(e: NostrEvent): string | undefined {
	if (!HEX32.test(e.pubkey)) return "its pubkey is not 64 lowercase hex digits";
	if (!HEX64.test(e.sig)) return "its sig is not 128 lowercase hex digits";
	if (e.id !== eventId(e)) return "its id is not the hash of its content";
	try {
		if (schnorr.verify(bytes(e.sig), bytes(e.id), bytes(e.pubkey))) return undefined;
	} catch {
		// An invalid point or signature encoding: not signed by that key.
	}
	return "its signature is not its pubkey's";
}

/**
 * A post's tags: a p tag for each recipient named in To, member or user, by key, an e tag for the post it
 * refs, and a card tag with the signed card (introduction.ts) of the agent it introduces.
 */
export function postTags(recipients: readonly string[], ref?: string, card?: string): string[][] {
	return [
		...recipients.map((p) => ["p", p]),
		...(ref ? [["e", ref, "", "reply"]] : []),
		...(card ? [["card", card]] : []),
	];
}

/**
 * The event a post is, before it is signed: what its author signs, and what the board rebuilds to
 * check it. `to` is the recipients the author named (To), each once, by key (`keyOf`); `idOf` gives
 * the event id of the post it refs, if that post is signed. A brief also says what board/work.ts has.
 */
export function postTemplate(
	post: { kind: PostKind; text: string; to: readonly string[]; ref?: number; card?: string; created_at: number } & Work,
	keyOf: (id: string) => string | undefined,
	idOf: (seq: number) => string | undefined,
): EventTemplate {
	const named = [...new Set(post.to.map((t) => t.replace(/^@/, "")))];
	const keys = named.map((id) => {
		const k = keyOf(id);
		if (!k) throw new Error(`Unknown member @${id}`);
		return k;
	});
	return {
		kind: POST_KINDS[post.kind],
		created_at: post.created_at,
		tags: [...postTags(keys, post.ref ? idOf(post.ref) : undefined, post.card), ...workTags(post)],
		content: post.text,
	};
}

/** A board post's signed event, or undefined for a post made before posts were signed. */
export function eventOf(e: Pick<BoardEntry, "kind" | "text" | "nostr">): NostrEvent | undefined {
	if (!e.nostr) return undefined;
	const { id, pubkey, created_at, tags, sig } = e.nostr;
	return { id, pubkey, created_at, kind: POST_KINDS[e.kind], tags, content: e.text, sig };
}

// ── Keys on the host ────────────────────────────────────────────────────────

/**
 * Make `id`'s key if it has none, in its own folder (made too, if need be, private to the user),
 * and return its public key. A key with no pubkey file beside it gets one.
 */
export function makeKey(id: string, env: NodeJS.ProcessEnv = process.env): string {
	const home = homeOf(id, env);
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const keyFile = join(home, KEY_FILE);
	const has = () => (existsSync(keyFile) ? publicKeyOf(id, env) : undefined);
	// Two runs may make the agent at once, each in its own project: the key that is there first is its key.
	const make = () => {
		const there = has();
		if (there) return there;
		// The secret is written once, here, readable by the user alone, and kept nowhere else.
		if (!existsSync(keyFile)) writeWhole(keyFile, hex(schnorr.utils.randomSecretKey()), 0o600);
		const { pubkey } = Signer.fromKeyFile(readFileSync(keyFile, "utf8"), keyFile);
		writeWhole(join(home, PUBKEY_FILE), pubkey, 0o644);
		return pubkey;
	};
	return has() ?? alone(keyFile, make);
}

/** Write half of a key. Another process that reads the file meanwhile has it whole, or finds none. */
function writeWhole(file: string, key: string, mode: number): void {
	const whole = `${file}.new`;
	writeFileSync(whole, `${key}\n`, { mode });
	renameSync(whole, file);
}

/**
 * Put a new key in the place of `id`'s, and return its public key. Before that `said` gets the old key's
 * signer and the new public key, to have the one speak of the other (keys/changes.ts); when it throws,
 * nothing has changed. The old secret is kept nowhere.
 */
export function replaceKey(id: string, env: NodeJS.ProcessEnv, said: (old: Signer, pubkey: string) => void): string {
	const [keyFile, pubFile] = [KEY_FILE, PUBKEY_FILE].map((f) => join(homeOf(id, env), f)) as [string, string];
	const [newKey, newPub] = [`${keyFile}.new`, `${pubFile}.new`];
	return alone(keyFile, () => {
		const old = signerOf(id, env);
		const secret = schnorr.utils.randomSecretKey();
		const { pubkey } = new Signer(secret);
		try {
			writeFileSync(newKey, `${hex(secret)}\n`, { mode: 0o600 });
			writeFileSync(newPub, `${pubkey}\n`, { mode: 0o644 });
			said(old, pubkey);
			// Without a pubkey file, whoever needs it makes it from the key: it never speaks of another one.
			rmSync(pubFile, { force: true });
			renameSync(newKey, keyFile);
			renameSync(newPub, pubFile);
		} finally {
			for (const f of [newKey, newPub]) rmSync(f, { force: true });
		}
		return pubkey;
	});
}

/** `id`'s public key on this host, or undefined when it has none. */
export function publicKeyOf(id: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const file = join(homeOf(id, env), PUBKEY_FILE);
	if (!existsSync(file)) return undefined;
	const pub = readFileSync(file, "utf8").trim().toLowerCase();
	if (!HEX32.test(pub)) throw new Error(`${file} must hold a public key as 64 hex digits`);
	return pub;
}

/** `id`'s signer, from its secret key. Only `id`'s own process calls this. */
export function signerOf(id: string, env: NodeJS.ProcessEnv = process.env): Signer {
	const file = join(homeOf(id, env), KEY_FILE);
	if (!existsSync(file)) throw new Error(`@${id} has no key at ${file} yet: it is made when a plan with @${id} starts`);
	return Signer.fromKeyFile(readFileSync(file, "utf8"), file);
}

// ── Authenticating a connection (NIP-42) ────────────────────────────────────

/** What a 9P auth file reads first: NIP-42's AUTH message with the challenge. */
export const authMessage = (challenge: string): string => `${JSON.stringify(["AUTH", challenge])}\n`;

/** The challenge in an AUTH message from the server. */
export function parseAuthMessage(text: string): string {
	let v: unknown;
	try {
		v = JSON.parse(text);
	} catch {
		throw new Error("the auth file did not send a NIP-42 AUTH message");
	}
	if (!Array.isArray(v) || v[0] !== "AUTH" || typeof v[1] !== "string" || !v[1])
		throw new Error("the auth file did not send a NIP-42 AUTH message");
	return v[1];
}

/** The client's answer to a challenge: NIP-42's AUTH message with an event that names the relay and the challenge. */
export function authAnswer(signer: Signer, relay: string, challenge: string, now = Date.now()): string {
	const e = signer.sign({
		kind: AUTH_KIND,
		created_at: Math.floor(now / 1000),
		tags: [
			["relay", relay],
			["challenge", challenge],
		],
		content: "",
	});
	return JSON.stringify(["AUTH", e]);
}

const tag = (e: NostrEvent, name: string) => e.tags.find((t) => t[0] === name)?.[1];

/**
 * Why an answer does not authenticate `pubkey` to this relay for this challenge, or undefined
 * when it does. No answer does once the user has revoked the key (`refused`).
 */
export function checkAuthAnswer(
	text: string,
	want: { pubkey: string; relay: string; challenge: string; refused?: Refused; now?: number },
): string | undefined {
	let v: unknown;
	try {
		v = JSON.parse(text);
	} catch {
		return "the answer is not a NIP-42 AUTH message";
	}
	if (!Array.isArray(v) || v[0] !== "AUTH" || !isEvent(v[1])) return "the answer is not a NIP-42 AUTH message";
	const e = v[1];
	if (e.kind !== AUTH_KIND) return `the event is of kind ${e.kind}, not ${AUTH_KIND}`;
	if (tag(e, "challenge") !== want.challenge) return "the event answers another challenge";
	if (tag(e, "relay") !== want.relay) return `the event is for ${tag(e, "relay") ?? "no relay"}, not ${want.relay}`;
	const now = Math.floor((want.now ?? Date.now()) / 1000);
	if (Math.abs(e.created_at - now) > SKEW_S) return "the event's created_at is too far from now";
	if (e.pubkey !== want.pubkey) return "the event is signed with another key";
	const bad = verifyEvent(e);
	return bad ? `the event is not valid: ${bad}` : want.refused?.(want.pubkey);
}
