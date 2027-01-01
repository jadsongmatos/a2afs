// A run without Pi, for tests of what goes on between runs and between computers: a board, its files on
// a Unix socket, its members in the host's registry, and a key for each, all under one agent folder. It
// is put together the way the controller does it (src/controller/controller.ts).
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authFor, BoardFiles, type BoardHandler, swarmFiles } from "../../src/board/files.ts";
import { Outside } from "../../src/board/outside.ts";
import { LocalBoard } from "../../src/board/store.ts";
import { cardText, memberCard } from "../../src/card.ts";
import { Introductions, type IntroductionsHost } from "../../src/controller/introductions.ts";
import { Suggestions } from "../../src/controller/suggestions.ts";
import { makeHome } from "../../src/home.ts";
import { authMessage, checkAuthAnswer, makeKey, signerOf } from "../../src/identity.ts";
import { cardContent, signCard, thisComputer, withCard } from "../../src/introduction.ts";
import { aboutKey, latestKey } from "../../src/keys/changes.ts";
import { mailboxes } from "../../src/mail/maildir.ts";
import { parseNdb } from "../../src/ndb.ts";
import { Client } from "../../src/ninep/client.ts";
import { NONE, Server } from "../../src/ninep/server.ts";
import type { BoardRules } from "../../src/policy.ts";
import { Registry } from "../../src/registry.ts";
import type { BoardEntry, MemberView } from "../../src/types.ts";

/** Wait until `check` gives something, for 8 seconds at most. */
export async function until<T>(check: () => T | Promise<T>, what = String(check)): Promise<NonNullable<T>> {
	for (let i = 0; ; i++) {
		const got = await check();
		if (got) return got as NonNullable<T>;
		if (i > 800) throw new Error(`still not so: ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** An agent folder of its own, as if on a computer of its own. */
export function newHost(): { dir: string; env: NodeJS.ProcessEnv; registry: Registry; remove(): void } {
	const dir = mkdtempSync(join(tmpdir(), "swarm-host-"));
	mkdirSync(join(dir, "ndb"));
	const env = { ...process.env, PI_CODING_AGENT_DIR: dir };
	return { dir, env, registry: Registry.forAgentDir(dir), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export type Host = ReturnType<typeof newHost>;
export type Run = Awaited<ReturnType<typeof startRun>>;

/**
 * Start a run of `ids` on `host`. `rules` are its board's, `userPosts` whether it takes the user's own
 * posts, and `ask` how the user answers about the computer of an agent that was introduced, if there is a
 * screen to ask them on; `most` is how often they may be asked. `project` is the folder its Pi is open in.
 */
export async function startRun(
	host: Host,
	ids: string[],
	opts: {
		rules?: BoardRules;
		userPosts?: boolean;
		/** What a member is doing now, in words, or with its state too. */
		status?: (id: string) => string | Pick<MemberView, "state" | "activity">;
		ask?: IntroductionsHost["ask"];
		most?: number;
		project?: string;
		goal?: string;
	} = {},
) {
	const { env, registry } = host;
	const folder = mkdtempSync(join(tmpdir(), "swarmfs-"));
	const addr = `unix!${join(folder, "swarm")}`;
	const board = new LocalBoard(join(folder, "board"), ids, Date.now, opts.rules ?? { wake: ["mention"] });
	for (const id of ids) makeHome(id, env);
	const keys = new Map([...ids, "user", "system"].map((id) => [id, makeKey(id, env)]));
	const signers = new Map(
		["coordinator", "user", "system"].filter((id) => keys.has(id)).map((id) => [id, signerOf(id, env)]),
	);
	const mayPost = (author: string) => {
		if (author === NONE) throw new Error("permission denied: authenticate first");
		if (author === "user" && opts.userPosts === false) throw new Error("permission denied: through the coordinator");
	};
	const notices: string[] = [];
	const suggestions = new Suggestions({
		most: opts.most ?? 3,
		closed: () => undefined,
		member: ({ id, role, brief }) => ({ id, role, brief, workspace: { kind: "none" } }),
		known: () => false,
		minutesLeft: () => undefined,
		ask: async () => undefined,
		join: () => Promise.reject(new Error("no agent joins here")),
		post: (text, wake, ref) =>
			board.postSync("system", { kind: "system", to: wake, wake, text, ...(ref ? { ref } : {}) }),
		notice: (text) => notices.push(text),
		changed: () => {},
	});
	const introductions = new Introductions({
		suggestions,
		registry,
		env,
		...(opts.ask ? { ask: opts.ask } : {}),
		post: (author, draft) => board.postSync(author, draft),
		notice: (text) => notices.push(text),
		lookMs: 20,
	});
	const outside = new Outside({
		board,
		registry,
		addr: () => addr,
		keyOf: (id) => keys.get(id),
		user: () => signers.get("user"),
		mayPost,
		mail: mailboxes(folder, env),
		introduced: (who, by) => introductions.met(who, by),
		...(opts.project ? { folder: opts.project } : {}),
	});
	board.outside = outside;
	const refused = registry.revoked.why;
	board.keys = {
		pubkeyOf: (id) => keys.get(id) ?? outside.keyOf(id),
		signer: (id) => signers.get(id),
		refused,
		latest: (key) => latestKey(key, env),
	};
	const views = ids.map(
		(id): MemberView => ({
			id,
			role: id === "coordinator" ? "coordinator" : "worker",
			state: "waiting",
			activity: "parked",
			workspace: { kind: "none" },
			brief: `brief of ${id}`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
			contextTokens: 0,
			readCursor: 0,
			wakes: 0,
			toolErrors: 0,
		}),
	);
	const cardOf = (id: string) => {
		const v = views.find((x) => x.id === id);
		const pubkey = keys.get(id);
		if (!v || !pubkey) return undefined;
		return { ...memberCard({ id, role: v.role, brief: v.brief }, { version: "0.1.0", addr }), pubkey };
	};
	const handle: BoardHandler = async (who, req) => {
		mayPost(who);
		if (req.op === "read") return { page: board.readSync(req.since ?? 0, who, req.limit) };
		if (req.op !== "post") throw new Error("only posts and reads here");
		if (who !== "user") board.checkRules(who, req.draft.text ?? "");
		const draft = signers.has(who) ? await withCard(req.draft, (id) => files.signed(id)) : req.draft;
		const entry = board.postSync(who, draft);
		const note = outside.note(entry.seq);
		return note ? { entry, note } : { entry };
	};
	const files: ReturnType<typeof swarmFiles> = swarmFiles({
		board,
		handle,
		goal: opts.goal ?? "Test the posts between boards",
		views: () =>
			views.map((v) => {
				const now = opts.status?.(v.id);
				return { ...v, ...(typeof now === "string" ? { activity: now } : now) };
			}),
		card: cardOf,
		keys: () => [...keys],
		aboutKey: (pubkey) => aboutKey(pubkey, env),
		signed: (id) => {
			const signer = signers.get(id);
			const card = signer && cardOf(id);
			return card ? signCard(signer!, cardContent(cardText(id, card), thisComputer(env)!)) : undefined;
		},
		resolve: (query) => registry.resolve(query),
		check: (author, draft) => {
			mayPost(author);
			board.addressed(author, draft);
		},
		outside,
		take: (letter) => outside.take(letter),
		// Its members do no work here: they are in no turn, and deliver nothing.
		tasks: {
			run: "run",
			lead: "coordinator",
			now: Date.now,
			standing: (id) =>
				ids.includes(id) ? { told: board.cursors.get(id) ?? 0, busy: false, activity: "parked" } : undefined,
			verifies: (id) => id === "verifier",
			outside,
			delivered: async () => ({ artifacts: [], left: [] }),
		},
	});
	board.subscribe((e) => outside.onPost(e));
	const server = new Server({
		owner: "swarm",
		attach: (uname, aname) => files.attach(uname, aname),
		auth: (uname) => {
			const pubkey = keys.get(uname);
			if (!pubkey) return undefined;
			const challenge = randomBytes(32).toString("hex");
			return {
				challenge: authMessage(challenge),
				answer: (text) => {
					const bad = checkAuthAnswer(text, { pubkey, relay: addr, challenge, refused });
					if (bad) throw new Error(bad);
				},
			};
		},
	});
	await server.announce(addr);
	const id = folder.split("/").at(-1)!;
	await registry.register(
		id,
		ids.map((x) => ({ id: x, card: cardOf(x)! })),
		opts.project,
	);
	// Each member's process signs its card as it starts (src/member.ts).
	for (const who of ids.filter((x) => !signers.has(x))) {
		const b = new BoardFiles(addr, who, signerOf(who, env));
		await b.signCard(thisComputer(env)!);
		b.close();
	}
	const open: { close(): void }[] = [];
	let ended = false;
	return {
		addr,
		board,
		files,
		outside,
		/** The questions to the user, and what they were told. */
		suggestions,
		notices,
		/** A member's side, as its process has it: its tools, and its key. */
		member(who: string): BoardFiles {
			const b = new BoardFiles(addr, who, signerOf(who, env));
			open.push(b);
			return b;
		},
		/** The run's files, through a connection that `who` authenticated, or as none. */
		async dial(who = NONE, at = addr): Promise<Client> {
			const c = await Client.dial(
				at,
				who === NONE ? { uname: NONE } : { uname: who, auth: authFor(signerOf(who, env), at) },
			);
			open.push(c);
			return c;
		},
		/** What the status of a task on this board says, by name. */
		async status(n: number): Promise<Record<string, string>> {
			const c = await Client.dial(addr, { uname: NONE });
			try {
				const pairs = parseNdb(await c.readText(`tasks/${n}/status`))[0]!.flat();
				return Object.fromEntries(pairs.map((p) => [p.attr, p.val]));
			} finally {
				c.close();
			}
		},
		/** Wait for a post by `from` on this board. */
		postBy: (from: string, text?: string): Promise<BoardEntry> =>
			until(
				() => board.entries.find((e) => e.from === from && (text === undefined || e.text === text)),
				`a post by ${from}${text ? `: ${text}` : ""}`,
			),
		async end(): Promise<void> {
			if (ended) return;
			ended = true;
			await suggestions.end("the run is over");
			files.end();
			outside.end();
			await registry.unregister(id);
			for (const c of open) c.close();
			await server.close();
			rmSync(folder, { recursive: true, force: true });
		},
	};
}
