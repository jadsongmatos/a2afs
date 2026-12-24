// The connections to the computers this user accepts, kept by one of the user's Pi sessions at a time:
// the first with swarmfs open takes them on (`remote=yes` in the registry's presence file), and
// another takes over when it ends. The agents of those computers are then in this host's registry,
// for every session and run here.
//
// All of it follows the hosts file (hosts.ts), which has only what the user accepts. Without one nothing here
// happens at all: no timer, no key, no connection. A change to it is followed within two looks, also
// on the connections that are open: a computer taken out is cut off, and an agent no longer offered
// is off the list the other end has. So is a key that the user revokes (../keys/revoked.ts): that of a
// computer cuts it off, that of an agent takes the agent off, and this computer's own ends them all. With
// a new key of its own, every connection begins again, and the other computers have to accept that one.
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { agentsDir } from "../home.ts";
import { makeKey, publicKeyOf, type Signer, signerOf } from "../identity.ts";
import { YOU } from "../keys/revoked.ts";
import { attrValue } from "../ndb.ts";
import { shellPath } from "../paths.ts";
import { agentDir, Registry } from "../registry.ts";
import { type BoardEntry, USER } from "../types.ts";
import { type Listener, linkProblem, listenTls } from "./channel.ts";
import { type Host, type Hosts, hostsPath, readHosts } from "./hosts.ts";
import { Names } from "./names.ts";
import { Peer, TIMES, type Times } from "./peer.ts";
import { type Lookup, nodeLookup } from "./resolve.ts";

/** What the process that has the connections claims in the registry. */
const CLAIM = "remote";
/** The connections taken at once, from anyone: those that have proved nothing yet are cut after a while. */
const CONNECTIONS = 32;

export interface RemoteOpts {
	env?: NodeJS.ProcessEnv;
	/** Tell the user of a change: a computer that answers or stops, or something wrong in the hosts file. */
	notify?(text: string, level: "info" | "warning"): void;
	/** Show the user a post to them that came to the address of another computer's agents (import.ts). */
	userPost?(entry: BoardEntry): void;
	/** The DNS; tests give their own. */
	lookup?: Lookup;
	times?: Partial<Times>;
}

/** What tells one state of a file from another; "" when it does not exist. */
function stampOf(path: string): string {
	try {
		const s = statSync(path);
		return `${s.ino} ${s.size} ${s.mtimeMs}`;
	} catch {
		return "";
	}
}

export class Remote {
	/** The hosts file. */
	readonly path: string;
	private env: NodeJS.ProcessEnv;
	private registry: Registry;
	private times: Times;
	private keys: { user: Signer; system: Signer } | undefined;
	private names: Names | undefined;
	/** What the hosts file says; and the stamp of all that it depends on, when it was read and at the last look. */
	private hosts: Hosts | undefined;
	private read = "";
	private seen = "";
	private listener: Listener | undefined;
	private listens: string | undefined;
	/** What keeps this computer from listening or connecting. */
	private trouble: string | undefined;
	private peers = new Map<string, Peer>();
	private claimed = false;
	private presence = "";
	private timer: NodeJS.Timeout | undefined;
	private looking: Promise<void> | undefined;
	private told = new Set<string>();

	constructor(private o: RemoteOpts = {}) {
		this.env = o.env ?? process.env;
		this.path = hostsPath(agentDir(this.env));
		this.registry = Registry.forAgentDir(agentDir(this.env));
		this.times = { ...TIMES, ...o.times };
	}

	/** Begin, if there is a hosts file. Resolves once the connections that can be made at once are under way. */
	async start(): Promise<void> {
		if (this.timer || !existsSync(this.path)) return;
		this.timer = setInterval(() => void this.look(), this.times.tickMs);
		this.timer.unref();
		// The file as it is now: nobody has just begun to change it.
		this.seen = this.stamp();
		await this.look();
	}

	/** Close every connection: this host is as if there were no other computer. */
	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.looking;
		await this.forget();
	}

	private async forget(): Promise<void> {
		await this.drop();
		this.hosts = undefined;
		this.read = "";
	}

	/** Where this computer listens now, with the port it got. */
	get listening(): string | undefined {
		return this.listener?.dial;
	}

	private tell(text: string, level: "info" | "warning"): void {
		this.o.notify?.(text, level);
	}

	/** Say something that is wrong, once for as long as it stays the same. */
	private warn(texts: string[]): void {
		for (const t of texts) if (!this.told.has(t)) this.tell(t, "warning");
		this.told = new Set(texts);
	}

	/** Look at the hosts file, the registry and each computer; one look at a time. */
	private look(): Promise<void> {
		this.looking ??= this.once()
			.catch((err) => {
				this.trouble = (err as Error).message;
			})
			.finally(() => {
				this.looking = undefined;
			});
		return this.looking;
	}

	private stamp(): string {
		return [this.path, this.registry.revoked.path].map(stampOf).join("\n");
	}

	/** Whether this computer's user or system has another key by now than the one in use here (/swarm new-key). */
	private rekeyed(): boolean {
		const own = Object.entries(this.keys ?? {}) as [string, Signer][];
		return own.some(([id, { pubkey }]) => (publicKeyOf(id, this.env) ?? pubkey) !== pubkey);
	}

	private async once(): Promise<void> {
		// What is open proved a key that this computer has no more: all of it begins again.
		if (this.hosts && this.rekeyed()) await this.forget();
		// An editor may be half way through writing the file: it is read once a look finds it unchanged.
		const stamp = this.stamp();
		const changed = stamp !== this.read && stamp === this.seen;
		this.seen = stamp;
		if (changed) {
			this.read = stamp;
			this.load();
		}
		if (!this.hosts) return this.drop();
		let mine = changed;
		if (!this.claimed) {
			if (this.registry.holder(CLAIM) !== undefined) return;
			this.claimed = (await this.registry.claim(CLAIM)) === process.pid;
			if (!this.claimed) return;
			this.names = Names.forHost(this.registry, this.env);
			mine = true;
		}
		if (mine) await this.apply(this.hosts);
		if (this.hosts.listen && !this.listener) await this.listen(this.hosts.listen);
		this.warn([...this.hosts.problems.map((p) => `${this.path}: ${p}`), ...(this.trouble ? [this.trouble] : [])]);
		// An agent of this host's own may have taken the name of another computer's, or its key be revoked.
		const presence = stampOf(this.registry.presence);
		if (presence !== this.presence || changed) {
			this.presence = presence;
			for (const p of this.peers.values()) await p.renamed();
		}
		for (const p of this.peers.values()) p.tick();
	}

	private load(): void {
		if (!existsSync(this.path)) {
			this.hosts = undefined;
			return;
		}
		makeKey(USER, this.env);
		makeKey("system", this.env);
		this.keys = { user: signerOf(USER, this.env), system: signerOf("system", this.env) };
		this.hosts = readHosts(this.path, this.keys.user.pubkey);
		this.trouble = linkProblem();
	}

	/** Bring the connections in line with the hosts file. */
	private async apply({ hosts, listen }: Hosts): Promise<void> {
		for (const [key, p] of this.peers) {
			const host = hosts.find((h) => h.pubkey === key);
			if (host?.sys === p.sys) p.update(host);
			else {
				this.peers.delete(key);
				await p.close();
			}
		}
		if (this.listener && listen !== this.listens) {
			await this.listener.close();
			this.listener = undefined;
		}
		if (this.trouble) return;
		for (const host of hosts) if (!this.peers.has(host.pubkey)) this.peers.set(host.pubkey, this.peer(host));
	}

	private peer(host: Host): Peer {
		return new Peer({
			...this.keys!,
			host,
			registry: this.registry,
			names: this.names!,
			lookup: this.o.lookup ?? nodeLookup,
			times: this.times,
			entries: () => this.hosts?.entries ?? [],
			otherwise: (pubkey) => this.otherwise(host, pubkey),
			userPost: (entry) => this.o.userPost?.(entry),
			changed: (p) =>
				p.down === undefined
					? this.tell(
							`${p.sys} is connected${p.agents.length ? `: ${p.agents.map((a) => `@${a}`).join(", ")}` : ""}`,
							"info",
						)
					: this.tell(`${p.sys} does not answer any more: ${p.down}`, "warning"),
		});
	}

	/**
	 * Whose the key of an agent on `host`'s list is, when it is not that computer's to list: one of this
	 * computer's own, or one that came from another computer first. A computer says itself which agents
	 * it has, and with this it cannot have the posts for someone else's.
	 */
	private otherwise(host: Host, pubkey: string): string | undefined {
		const dir = agentsDir(this.env);
		const own = existsSync(dir) ? readdirSync(dir) : [];
		const mine = own.find((id) => {
			try {
				return publicKeyOf(id, this.env) === pubkey;
			} catch {
				return false;
			}
		});
		if (mine) return `that of this computer's own ${mine}`;
		const others = this.hosts?.hosts.filter((h) => h.sys !== host.sys) ?? [];
		const user = others.find((h) => h.pubkey === pubkey);
		if (user) return `that of ${user.sys}'s user`;
		const kept = this.names?.of(pubkey);
		if (kept && others.some((h) => h.sys === kept.sys))
			return `that of ${kept.name}, an agent of ${kept.sys} (${this.names!.file})`;
		return undefined;
	}

	private async listen(at: string): Promise<void> {
		if (linkProblem()) return;
		try {
			this.listener = await listenTls(at, {
				signer: this.keys!.user,
				accepted: (pubkey) => this.accepts(pubkey),
				connected: (sock, pubkey, way) => {
					const p = this.peers.get(pubkey);
					// The end that dialed asks: this one serves; and the other way round.
					if (p) p.use(sock, way === "ask");
					else sock.destroy();
				},
				connections: CONNECTIONS,
				handshakeMs: this.times.answerMs,
			});
			this.listens = at;
			this.trouble = undefined;
		} catch (err) {
			this.trouble = `cannot listen at ${at}: ${(err as Error).message}`;
		}
	}

	/** Whether a computer may connect, by its user's key: neither that nor this one's own has just been revoked. */
	private accepts(pubkey: string): boolean {
		const { why } = this.registry.revoked;
		return this.peers.has(pubkey) && !why(pubkey) && !why(this.keys!.user.pubkey);
	}

	private async drop(): Promise<void> {
		const peers = [...this.peers.values()];
		this.peers.clear();
		await Promise.all(peers.map((p) => p.close()));
		await this.listener?.close();
		this.listener = undefined;
		if (this.claimed) await this.registry.release(CLAIM).catch(() => {});
		this.claimed = false;
		this.presence = "";
	}

	/** What /swarm hosts shows: this computer's key, how it stands with each computer, and how to accept one. */
	text(): string {
		// The user needs a key to give, and a folder for the file, before there is either.
		const key = makeKey(USER, this.env);
		this.registry.ensure();
		const file = shellPath(this.path, this.env.HOME || homedir());
		const now = this.hosts ?? readHosts(this.path, key);
		const listens = this.listening ?? now?.listen;
		const revoked = this.registry.revoked.why(key, YOU);
		const out = [
			`This computer's key: ${key}${revoked ? `. It is not believed any more: ${revoked}. /swarm new-key ${USER} makes a new one.` : ""}`,
		];
		if (!now) out.push(`No other computer is accepted, and nothing listens: there is no ${file}.`);
		else {
			const holder = this.claimed ? undefined : this.registry.holder(CLAIM);
			if (holder !== undefined) out.push(`Another Pi session (process ${holder}) keeps the connections.`);
			out.push(
				!listens
					? "It does not listen (no listen=): it dials the computers that have an addr=, and none dials it."
					: this.listening || holder !== undefined
						? `It listens at ${listens}.`
						: `It does not listen yet at ${listens}.`,
				...now.hosts.map((h) => this.hostText(h, holder !== undefined)),
			);
		}
		const trouble = this.trouble ?? linkProblem();
		const wrong = [...(now?.problems ?? []), ...(trouble ? [trouble] : [])];
		for (const p of this.peers.values()) wrong.push(...p.problems.map((x) => `${p.sys}: ${x}`));
		if (wrong.length) out.push(["To put right:", ...wrong.map((w) => `- ${w}`)].join("\n"));
		// Nobody should accept this computer by a key that it is about to lose.
		if (revoked) return out.join("\n\n");
		out.push(
			`To accept a computer, write its entry in ${file}, with the key that its own /swarm hosts shows. Its user accepts this one with this entry, in their file:`,
			// One attribute per line: a line that the screen breaks in two is another entry when it is pasted.
			["sys=<a name for this computer>", `pubkey=${key}`, ...(listens ? [`addr=${listens}`] : []), "offer=*"].join(
				"\n\t",
			),
			"offer=* lets this computer's agents write to every agent there but the one of its user's own Pi session (the coordinator, in most runs); offer=worker-1, to that one alone.",
		);
		return out.join("\n\n");
	}

	private hostText(h: Host, elsewhere: boolean): string {
		const p = this.peers.get(h.pubkey);
		const agents = this.registry
			.entries()
			.filter((e) => attrValue(e, "sys") === h.sys)
			.map((e) => `@${attrValue(e, "agent")}`);
		const has = agents.length ? `its agents here are ${agents.join(", ")}` : "it offers no agent that is up";
		const state = elsewhere
			? agents.length
				? has
				: "no agent of it is here now"
			: !p
				? "not connected"
				: p.down === undefined
					? `connected, and ${has}`
					: `does not answer: ${p.down}`;
		const offer = h.offer.includes("*") ? "every agent but your own session's" : h.offer.map((o) => `@${o}`).join(", ");
		return `${h.sys} (key ${h.pubkey.slice(0, 8)}…): ${state}. It may use ${offer || "no agent of this computer"}.`;
	}
}
