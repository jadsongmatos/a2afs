import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	AUTH_KIND,
	authAnswer,
	authMessage,
	checkAuthAnswer,
	cleanText,
	eventId,
	eventOf,
	isEvent,
	makeKey,
	POST_KINDS,
	parseAuthMessage,
	postTemplate,
	publicKeyOf,
	Signer,
	SKEW_S,
	serialize,
	signerOf,
	verifyEvent,
} from "../src/identity.ts";
import type { BoardEntry } from "../src/types.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const agentEnv = () => {
	const d = mkdtempSync(join(tmpdir(), "identity-"));
	dirs.push(d);
	return { PI_CODING_AGENT_DIR: join(d, "agent") };
};

describe("events", () => {
	it("are NIP-01 events: the id is the sha256 of the serialization, signed by the pubkey", () => {
		const s = Signer.generate();
		expect(s.pubkey).toMatch(/^[0-9a-f]{64}$/);
		const e = s.sign({ kind: 1, created_at: 1_700_000_000, tags: [["p", s.pubkey]], content: 'hi "there"\n' });
		expect(serialize(e)).toBe(`[0,"${s.pubkey}",1700000000,1,[["p","${s.pubkey}"]],"hi \\"there\\"\\n"]`);
		expect(e.id).toBe(createHash("sha256").update(serialize(e)).digest("hex"));
		expect(e.id).toBe(eventId(e));
		expect(e.sig).toMatch(/^[0-9a-f]{128}$/);
		expect(isEvent(e)).toBe(true);
		expect(verifyEvent(e)).toBeUndefined();
	});

	it("say why an event does not check", () => {
		const s = Signer.generate();
		const e = s.sign({ kind: 1, created_at: 1_700_000_000, tags: [], content: "hi" });
		expect(verifyEvent({ ...e, content: "hello" })).toMatch(/id is not the hash/);
		const other = Signer.generate().sign({ kind: 1, created_at: 1_700_000_000, tags: [], content: "hi" });
		expect(verifyEvent({ ...e, sig: other.sig })).toMatch(/signature is not its pubkey's/);
		expect(verifyEvent({ ...e, pubkey: other.pubkey, id: eventId({ ...e, pubkey: other.pubkey }) })).toMatch(
			/signature is not its pubkey's/,
		);
		expect(verifyEvent({ ...e, pubkey: e.pubkey.toUpperCase() })).toMatch(/pubkey is not 64 lowercase hex/);
		expect(verifyEvent({ ...e, sig: "00" })).toMatch(/sig is not 128/);
		expect(isEvent({ ...e, created_at: "now" })).toBe(false);
		expect(isEvent({ ...e, tags: [[1]] })).toBe(false);
	});

	it("carry text without control characters or unpaired surrogates", () => {
		expect(cleanText("a\u0000b\u0007c\td\ne\rf\u001bg\u007f")).toBe("abc\td\ne\rfg");
		expect(cleanText("x\uD800y\uDC00z")).toBe("x\uFFFDy\uFFFDz");
		expect(cleanText("ok \u{1F600}")).toBe("ok \u{1F600}");
	});

	it("make a post's template: its kind, a p tag per recipient, an e tag for a signed ref", () => {
		const keys: Record<string, string> = { "worker-1": "a".repeat(64), verifier: "b".repeat(64) };
		const t = postTemplate(
			{ kind: "result", text: "done", to: ["@verifier", "worker-1", "verifier"], ref: 3, created_at: 5 },
			(id) => keys[id],
			(seq) => (seq === 3 ? "c".repeat(64) : undefined),
		);
		expect(t).toEqual({
			kind: POST_KINDS.result,
			created_at: 5,
			tags: [
				["p", "b".repeat(64)],
				["p", "a".repeat(64)],
				["e", "c".repeat(64), "", "reply"],
			],
			content: "done",
		});
		// A ref to a post with no signature has no e tag; an unknown recipient is refused.
		expect(
			postTemplate(
				{ kind: "message", text: "x", to: [], ref: 9, created_at: 5 },
				() => undefined,
				() => undefined,
			).tags,
		).toEqual([]);
		expect(() =>
			postTemplate(
				{ kind: "message", text: "x", to: ["nobody"], created_at: 5 },
				() => undefined,
				() => undefined,
			),
		).toThrow("Unknown member @nobody");
		expect(new Set(Object.values(POST_KINDS)).size).toBe(Object.keys(POST_KINDS).length);
	});

	it("are rebuilt from a board post's headers", () => {
		const s = Signer.generate();
		const t = postTemplate(
			{ kind: "message", text: "hello", to: [], created_at: 7 },
			() => undefined,
			() => undefined,
		);
		const e = s.sign(t);
		const entry = {
			seq: 1,
			ts: 7000,
			from: "worker-1",
			to: [],
			kind: "message",
			text: "hello",
			nostr: { id: e.id, pubkey: e.pubkey, created_at: 7, tags: [], sig: e.sig },
		} as BoardEntry;
		expect(eventOf(entry)).toEqual(e);
		expect(eventOf({ ...entry, nostr: undefined })).toBeUndefined();
	});
});

describe("keys on the host", () => {
	it("are made once, in the agent's own folder, the secret readable by the user alone", () => {
		const env = agentEnv();
		const pub = makeKey("worker-1", env);
		expect(pub).toMatch(/^[0-9a-f]{64}$/);
		const home = join(env.PI_CODING_AGENT_DIR, "agents", "worker-1");
		expect(statSync(join(home, "key")).mode & 0o777).toBe(0o600);
		expect(statSync(home).mode & 0o777).toBe(0o700);
		expect(readFileSync(join(home, "pubkey"), "utf8")).toBe(`${pub}\n`);
		const secret = readFileSync(join(home, "key"), "utf8");
		// Again: the same key, untouched.
		expect(makeKey("worker-1", env)).toBe(pub);
		expect(readFileSync(join(home, "key"), "utf8")).toBe(secret);
		expect(publicKeyOf("worker-1", env)).toBe(pub);
		expect(signerOf("worker-1", env).pubkey).toBe(pub);
		// A lost pubkey file is made again from the key.
		unlinkSync(join(home, "pubkey"));
		expect(publicKeyOf("worker-1", env)).toBeUndefined();
		expect(makeKey("worker-1", env)).toBe(pub);
		expect(publicKeyOf("worker-1", env)).toBe(pub);
	});

	it("say what is wrong with a key file", () => {
		const env = agentEnv();
		expect(() => signerOf("verifier", env)).toThrow(/@verifier has no key at .+ yet/);
		makeKey("verifier", env);
		const file = join(env.PI_CODING_AGENT_DIR, "agents", "verifier", "key");
		writeFileSync(file, "not a key\n");
		expect(() => signerOf("verifier", env)).toThrow(/must hold a secret key as 64 hex digits/);
		writeFileSync(file, `${"0".repeat(64)}\n`);
		expect(() => signerOf("verifier", env)).toThrow(/does not hold a valid secp256k1 secret key/);
		expect(() => makeKey("../x", env)).toThrow(/Not an agent id/);
	});
});

describe("authenticating a connection (NIP-42)", () => {
	const relay = "unix!/tmp/x/swarm";
	const challenge = "c".repeat(64);
	const now = 1_700_000_000_000;

	it("signs the challenge and the relay, and checks them", () => {
		const s = Signer.generate();
		expect(parseAuthMessage(authMessage(challenge))).toBe(challenge);
		const answer = authAnswer(s, relay, challenge, now);
		const [label, e] = JSON.parse(answer);
		expect(label).toBe("AUTH");
		expect(e).toMatchObject({ kind: AUTH_KIND, created_at: now / 1000, content: "" });
		expect(e.tags).toEqual([
			["relay", relay],
			["challenge", challenge],
		]);
		const want = { pubkey: s.pubkey, relay, challenge, now };
		expect(checkAuthAnswer(answer, want)).toBeUndefined();
		expect(checkAuthAnswer(answer, { ...want, challenge: "d".repeat(64) })).toMatch(/another challenge/);
		expect(checkAuthAnswer(answer, { ...want, relay: "unix!/tmp/y/swarm" })).toMatch(/is for unix!\/tmp\/x\/swarm/);
		expect(checkAuthAnswer(answer, { ...want, now: now + (SKEW_S + 1) * 1000 })).toMatch(/too far from now/);
		expect(checkAuthAnswer(answer, { ...want, pubkey: Signer.generate().pubkey })).toMatch(/another key/);
	});

	it("refuses what is not an answer", () => {
		const s = Signer.generate();
		const want = { pubkey: s.pubkey, relay, challenge, now };
		expect(checkAuthAnswer("hello", want)).toMatch(/not a NIP-42 AUTH message/);
		expect(checkAuthAnswer(JSON.stringify(["AUTH", {}]), want)).toMatch(/not a NIP-42 AUTH message/);
		const post = s.sign({
			kind: 1,
			created_at: now / 1000,
			tags: [
				["challenge", challenge],
				["relay", relay],
			],
			content: "",
		});
		expect(checkAuthAnswer(JSON.stringify(["AUTH", post]), want)).toMatch(/kind 1, not 22242/);
		const [, e] = JSON.parse(authAnswer(s, relay, challenge, now));
		expect(checkAuthAnswer(JSON.stringify(["AUTH", { ...e, content: "x" }]), want)).toMatch(/not valid: its id/);
		expect(() => parseAuthMessage('["NOTICE","x"]')).toThrow(/did not send a NIP-42 AUTH message/);
	});
});
