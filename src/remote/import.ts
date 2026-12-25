// Another computer's agents, as this host has them: what Plan 9's import does with another machine's
// files. They get one address here, a folder with two sockets like a run's, and it serves the files a
// run serves: agents/<name>/{card,signed,status,post,ctl}, a board, the post office. Whoever has the address
// cannot tell it from a run's, and never handles the other computer's.
//
// Behind it, a status line is asked of the other computer when it is read (peer.ts). A post to one of
// the agents goes there as a letter (../board/outside.ts), whether a run of this host hands it over or
// the user writes it here; the board here keeps the user's own, and the answers to them. While the
// other computer does not answer, everything here fails at once with the reason (../ninep/gate.ts), and
// the address stays the same for when it does.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { A2A_VERSION, type AgentCard, dialToUrl } from "../a2a.ts";
import { authFor, swarmFiles, USER_SOCKET } from "../board/files.ts";
import { type Letter, letterAnswer, parseLetter, plainReason } from "../board/outside.ts";
import { LocalBoard } from "../board/store.ts";
import { NINEP_BINDING } from "../card.ts";
import { authMessage, checkAuthAnswer, eventOf, type Signer } from "../identity.ts";
import { withCard } from "../introduction.ts";
import { Client } from "../ninep/client.ts";
import { Gate } from "../ninep/gate.ts";
import { mirror } from "../ninep/mirror.ts";
import { NONE, Server } from "../ninep/server.ts";
import type { Registry } from "../registry.ts";
import { type BoardEntry, type MemberView, USER, ZERO_USAGE } from "../types.ts";

/** An agent of the other computer: its name here (names.ts), and its card, without the address it has there. */
export interface Imported {
	name: string;
	pubkey: string;
	card: AgentCard;
}

export interface ImportOpts {
	registry: Registry;
	/** This host's user, who signs in here and signs what they write here, and the system, which signs its notices. */
	user: Signer;
	system: Signer;
	/** Pass a post on to the other computer. */
	send(letter: Letter): Promise<string>;
	/** What an agent there is doing now, and its signed card, by its name here. */
	status(name: string): Promise<string>;
	signed(name: string): Promise<string>;
	/** Show the user an answer to what they wrote here. */
	userPost(entry: BoardEntry): void;
}

const owner = (): string => {
	try {
		return userInfo().username;
	} catch {
		return NONE;
	}
};

/** What the files need to know of an agent whose process is somewhere else; its status is asked for there. */
const viewOf = (id: string): MemberView => ({
	id,
	role: "worker",
	state: "waiting",
	activity: "",
	workspace: { kind: "none" },
	brief: "",
	usage: ZERO_USAGE,
	contextTokens: 0,
	readCursor: 0,
	wakes: 0,
	toolErrors: 0,
});

export class Import {
	readonly addr: string;
	private folder = mkdtempSync(join(tmpdir(), "swarmfs-"));
	private agents: Imported[] = [];
	/** The names of the agents now: the board's members. */
	private roster: string[] = [];
	private keys = new Map<string, string>();
	private board: LocalBoard;
	private gate = new Gate();
	private files: ReturnType<typeof swarmFiles>;
	private server: Server;
	private userServer: Server;
	private client: Client | undefined;

	private constructor(private o: ImportOpts) {
		const { user, registry } = o;
		this.addr = `unix!${join(this.folder, "swarm")}`;
		this.board = new LocalBoard(join(this.folder, "board"), this.roster);
		this.board.keys = {
			pubkeyOf: (id) => (id === USER ? user.pubkey : this.keys.get(id)),
			signer: (id) => (id === USER ? user : id === "system" ? o.system : undefined),
			refused: registry.revoked.why,
		};
		this.board.subscribe((e) => void this.pass(e));
		const mayPost = (who: string) => {
			if (who !== USER)
				throw new Error(
					"permission denied: a member posts on its own run's board, to these agents too; here, the user does",
				);
		};
		this.files = swarmFiles({
			board: this.board,
			goal: "None: these agents are in no run of this host. Write to them as to any other.",
			views: () => this.agents.map((a) => viewOf(a.name)),
			card: (id) => this.cards().find((c) => c.id === id)?.card,
			keys: () => [
				[USER, user.pubkey],
				["system", o.system.pubkey],
			],
			resolve: (query) => registry.resolve(query),
			status: (id) => o.status(id),
			signed: (id) => o.signed(id),
			handle: async (who, req) => {
				mayPost(who);
				if (req.op !== "post")
					throw new Error("permission denied: the user has no ctl; read the board's files instead.");
				return { entry: this.board.postSync(who, await withCard(req.draft, (id) => o.signed(id))) };
			},
			check: (who, draft) => {
				mayPost(who);
				this.board.addressed(who, draft);
			},
			// A run of this host hands over a post for one of the agents here.
			take: (letter) => o.send(parseLetter(letter)),
		});
		this.server = new Server({
			owner: owner(),
			attach: (uname, aname) => {
				this.gate.pass();
				return this.gate.node(this.files.attach(uname, aname));
			},
			auth: (uname) => {
				if (uname !== USER) return undefined;
				const challenge = randomBytes(32).toString("hex");
				return {
					challenge: authMessage(challenge),
					answer: (text) => {
						const refused = registry.revoked.why;
						const bad = checkAuthAnswer(text, { pubkey: user.pubkey, relay: this.addr, challenge, refused });
						if (bad) throw new Error(`@${uname} is not authenticated: ${bad}`);
					},
				};
			},
		});
		// The user's own socket beside it, as a run has one: what comes through it is the user's.
		this.userServer = new Server({
			owner: owner(),
			attach: (_uname, aname) => {
				this.gate.pass();
				return mirror(this.client!, aname ? `agents/${aname}` : "");
			},
		});
	}

	static async open(o: ImportOpts): Promise<Import> {
		const i = new Import(o);
		try {
			await i.server.announce(i.addr);
			i.client = await Client.dial(i.addr, { uname: USER, auth: authFor(o.user, i.addr) });
			await i.userServer.announce(`unix!${join(i.folder, USER_SOCKET)}`);
		} catch (err) {
			await i.close();
			throw err;
		}
		return i;
	}

	/** The other computer answers, and these are its agents now. */
	set(agents: Imported[]): void {
		this.agents = agents;
		this.roster.splice(0, this.roster.length, ...agents.map((a) => a.name));
		for (const a of agents) this.keys.set(a.name, a.pubkey);
		this.gate.open();
	}

	/** It does not: everything fails with the reason, a read that waits too. */
	shut(why: string): void {
		this.gate.shut(why);
	}

	/** The agents' cards, with the address they have here. */
	cards(): { id: string; card: AgentCard }[] {
		return this.agents.map(({ name, pubkey, card }) => ({
			id: name,
			card: {
				...card,
				pubkey,
				supportedInterfaces: [
					{ url: dialToUrl(this.addr), protocolBinding: NINEP_BINDING, protocolVersion: A2A_VERSION, tenant: name },
				],
			},
		}));
	}

	/** An answer to what the user wrote here, from the agent called `from`: keep it on the board here. */
	receive(from: string, letter: Letter): string {
		const had = this.board.entries.find((e) => e.nostr?.id === letter.event.id);
		if (had) return letterAnswer(had.seq);
		const entry = this.board.take(from, letter.event, [USER]);
		this.o.userPost(entry);
		return letterAnswer(entry.seq);
	}

	/** Send the user's post to those it is for, and say here when it did not arrive. */
	private async pass(e: BoardEntry): Promise<void> {
		const event = eventOf(e);
		const to = e.to.flatMap((id) => this.keys.get(id) ?? []);
		if (e.from !== USER || !event || !to.length) return;
		try {
			await this.o.send({ event, to, replyTo: this.addr });
		} catch (err) {
			const text = `#${e.seq} did not reach ${e.to.join(", ")}: ${plainReason(err)}`;
			const said = { kind: "system" as const, to: [USER], ref: e.seq, mentionsOnly: true, text };
			this.o.userPost(this.board.postSync("system", said));
		}
	}

	async close(): Promise<void> {
		await this.files.end();
		this.client?.close();
		await this.userServer.close();
		await this.server.close();
		rmSync(this.folder, { recursive: true, force: true });
	}
}
