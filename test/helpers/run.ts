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
import { memberCard } from "../../src/card.ts";
import { makeHome } from "../../src/home.ts";
import { authMessage, checkAuthAnswer, makeKey, signerOf } from "../../src/identity.ts";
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

/** Start a run of `ids` on `host`. `rules` are its board's, and `userPosts` whether it takes the user's own posts. */
export async function startRun(
	host: Host,
	ids: string[],
	opts: { rules?: BoardRules; userPosts?: boolean; status?: (id: string) => string } = {},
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
	const outside = new Outside({
		board,
		registry,
		addr: () => addr,
		keyOf: (id) => keys.get(id),
		user: () => signers.get("user"),
		mayPost,
	});
	board.outside = outside;
	board.keys = { pubkeyOf: (id) => keys.get(id) ?? outside.keyOf(id), signer: (id) => signers.get(id) };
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
	const handle: BoardHandler = (who, req) => {
		mayPost(who);
		if (req.op === "read") return { page: board.readSync(req.since ?? 0, who, req.limit) };
		if (req.op !== "post") throw new Error("only posts and reads here");
		if (who !== "user") board.checkRules(who, req.draft.text ?? "");
		return { entry: board.postSync(who, req.draft) };
	};
	const files = swarmFiles({
		board,
		handle,
		goal: "Test the posts between boards",
		views: () => views.map((v) => ({ ...v, activity: opts.status?.(v.id) ?? v.activity })),
		card: cardOf,
		keys: () => [...keys],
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
			now: Date.now,
			standing: (id) =>
				ids.includes(id) ? { told: board.cursors.get(id) ?? 0, busy: false, activity: "parked" } : undefined,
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
					const bad = checkAuthAnswer(text, { pubkey, relay: addr, challenge });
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
	);
	const open: { close(): void }[] = [];
	let ended = false;
	return {
		addr,
		board,
		files,
		outside,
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
			files.end();
			outside.end();
			await registry.unregister(id);
			for (const c of open) c.close();
			await server.close();
			rmSync(folder, { recursive: true, force: true });
		},
	};
}
