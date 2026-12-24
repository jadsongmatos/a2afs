// An agent that a post introduces (../introduction.ts), on a computer that the user has not accepted.
// Nothing here can reach it, and only the user can change that. So they are asked, as they are about a
// new agent for the run, and within the same limits (suggestions.ts). A yes adds the computer to their
// hosts file (../remote/hosts.ts) without offer=, so it may use nothing here, and the connections follow
// that file. Before the yes nothing is dialed, looked up or written; after a no nothing has changed.
//
// Only a post from outside the run can bring one (../board/outside.ts): an agent here introduces those
// that this host knows. Its post is on the board at once, like any other. That it introduces someone is
// said after the yes, by the run itself, and from then on those it was for have it in their contacts.
//
// Agents see names. What the board says of all this speaks of an agent and of the user, and only the
// user, who accepts computers, is shown a key and an address.
import type { Met } from "../board/outside.ts";
import { agentsUp } from "../board/outside.ts";
import type { BoardDraft } from "../board/store.ts";
import { publicKeyOf } from "../identity.ts";
import type { SignedCard } from "../introduction.ts";
import { latestKey } from "../keys/changes.ts";
import { agentDir, type Registry } from "../registry.ts";
import { acceptHost, hostsPath, readHosts, sysProblem } from "../remote/hosts.ts";
import { Names } from "../remote/names.ts";
import { type BoardEntry, type MemberId, USER } from "../types.ts";
import { type AlsoAsked, named, quoted, type Suggestions } from "./suggestions.ts";

/** What the user is asked: whether they accept a computer. */
export interface ComputerAsk {
	/** Who introduces the agent, by its name here, and the user's name for that one's computer, if it is on another. */
	by: MemberId;
	on?: string;
	/** The agent's name on its own computer. */
	agent: string;
	/** Its computer: its user's public key, and where it listens, if its card says so. */
	pubkey: string;
	addr?: string;
	/** Whether this computer listens, so that the other could connect to it. */
	listens: boolean;
	/** The name that computer would have here, and what is wrong with another that the user gives it, if anything. */
	sys: string;
	wrong(sys: string): string | undefined;
	/** The hosts file, which a yes adds it to. */
	file: string;
	/** The post that introduces the agent. */
	text: string;
}

/** What the user says: yes, and the computer's name here, or no, perhaps with why, or with no more questions. */
export type Acceptance = { accept: true; sys: string } | { accept: false; reason?: string; noMore?: boolean };

/** What the introductions need of the run they come to. */
export interface IntroductionsHost {
	/** The run's other questions to the user, whose limits hold for these too. */
	readonly suggestions: Suggestions;
	readonly registry: Registry;
	readonly env: NodeJS.ProcessEnv;
	/** Asks the user; undefined when they put it off. Not there without a screen to ask on. */
	readonly ask?: (ask: ComputerAsk, signal: AbortSignal) => Promise<Acceptance | undefined>;
	/** A post by the run itself, or by the user, whose answer it is. Each change here comes with one, which the screen follows. */
	post(author: "system" | typeof USER, draft: BoardDraft): BoardEntry;
	/** Something the user must know. */
	notice(text: string): void;
	/** How often to look whether an agent that the user has accepted is up, in milliseconds. */
	readonly lookMs?: number;
}

/** An introduction that the user is asked about, or has said yes to. */
interface Open {
	readonly who: SignedCard;
	readonly by: MemberId;
	/** The post that introduces the agent. */
	readonly about: BoardEntry;
	/** Takes the question off the screen, when the run ends. */
	readonly stop: AbortController;
	/** The question is on the user's screen. */
	shown: boolean;
}

export class Introductions implements AlsoAsked {
	/** The one that waits for the user's answer. */
	private open: Open | undefined;
	/** The computers that the user refused in this run, by key. */
	private refused = new Set<string>();
	/** The agents that the user has accepted and that are not up yet, by key. */
	private accepted = new Map<string, Open>();
	private timer: NodeJS.Timeout | undefined;

	constructor(private host: IntroductionsHost) {
		host.suggestions.also = this;
	}

	get waiting(): string | undefined {
		return this.open && `accept the computer of ${this.open.who.agent}?`;
	}

	private get path(): string {
		return hostsPath(agentDir(this.host.env));
	}

	/** This computer's own key. */
	private get self(): string | undefined {
		return publicKeyOf(USER, this.host.env);
	}

	/**
	 * What to make of an introduction, by the agent called `by`, of one that this host has no agent up for
	 * (../board/outside.ts). Throws why the run does not take it: the post is then refused, and whoever
	 * wrote it is told. Otherwise the user is asked once the post is on the board.
	 */
	met(who: SignedCard, by: MemberId): Met {
		const name = this.nameOf(who);
		if (name) return { name };
		const { suggestions, ask } = this.host;
		const why = this.refused.has(who.computer.pubkey)
			? "they have said no already"
			: (suggestions.barred ?? (ask ? undefined : "there is no screen to ask them on, so the answer is no"));
		if (why) throw new Error(`the user there has not accepted ${who.agent}, and ${why}`);
		return { posted: (about) => this.took(who, by, about) };
	}

	/** The name here of an agent of this computer, or of one that the user accepts, though it is not up, or is not offered here. */
	private nameOf(who: SignedCard): string | undefined {
		const { env } = this.host;
		const { pubkey } = who.computer;
		if (pubkey === this.self) {
			if (publicKeyOf(who.agent, env) === latestKey(who.pubkey, env)) return who.agent;
			throw new Error(`${who.agent} is no agent of that computer, though its card says so`);
		}
		const sys = this.sysOf(pubkey);
		return sys && this.nameOn(sys, who);
	}

	/** The name that the user has for the computer with this key, if they accept it. */
	private sysOf(pubkey: string): string | undefined {
		return readHosts(this.path, this.self)?.hosts.find((h) => h.pubkey === pubkey)?.sys;
	}

	/** The name that an agent of the computer `sys` has here, or will get when it is up. */
	private nameOn(sys: string, who: SignedCard): string {
		return Names.forHost(this.host.registry, this.host.env).would(sys, who.agent, who.pubkey);
	}

	/** The post is on the board: ask the user. */
	private took(who: SignedCard, by: MemberId, about: BoardEntry): void {
		const o: Open = { who, by, about, stop: new AbortController(), shown: false };
		this.open = o;
		this.host.suggestions.count();
		const { agent } = who;
		this.say(
			o,
			`${named(by)} introduces ${agent}, whom the user has not accepted here. The user decides, and until then no one here can write to ${agent}.`,
		);
		void this.show(o).catch((err: Error) => this.host.notice(`${agent} was introduced, and then: ${err.message}`));
	}

	/** Say something of an introduction on the board, to no one in particular. */
	private say(o: Open, text: string): void {
		this.host.post("system", {
			kind: "system",
			to: [],
			wake: [],
			ref: o.about.seq,
			text: text.replace(/^the /, "The "),
		});
	}

	/** Introduce an agent that the user has accepted, called `name` here, to those the post was for. */
	private introduce(o: Open, name: string, wake: MemberId[], text: string): void {
		const card = o.about.nostr?.tags.find((t) => t[0] === "card")?.[1];
		const { to, seq: ref } = o.about;
		this.host.post("system", { kind: "system", to, wake, ref, introduces: name, ...(card ? { card } : {}), text });
	}

	private askOf({ who, by, about }: Open): ComputerAsk {
		const now = readHosts(this.path, this.self);
		const on = agentsUp(this.host.registry).find((a) => a.id === by)?.sys;
		return {
			by,
			...(on ? { on } : {}),
			agent: who.agent,
			...who.computer,
			listens: now?.listen !== undefined,
			// The key says nothing that whoever introduces it could choose.
			sys: `pc-${who.computer.pubkey.slice(0, 6)}`,
			wrong: (sys) => sysProblem(sys, readHosts(this.path, this.self)?.hosts),
			file: this.path,
			text: about.text,
		};
	}

	async review(): Promise<void> {
		if (this.open) await this.show(this.open);
	}

	private async show(o: Open): Promise<void> {
		if (o.shown || this.open !== o) return;
		o.shown = true;
		let a: Acceptance | undefined;
		try {
			// They may have written the entry themselves by now.
			const has = this.sysOf(o.who.computer.pubkey);
			a = has ? { accept: true, sys: has } : await this.host.ask!(this.askOf(o), o.stop.signal);
		} finally {
			o.shown = false;
		}
		// The run may have ended, or suggestions been turned off, with the question on the screen.
		if (this.open !== o) return;
		if (a?.accept) this.accept(o, a.sys);
		else if (a?.noMore) this.host.suggestions.set(false);
		else if (a) this.refuse(a.reason ?? "");
	}

	private accept(o: Open, sys: string): void {
		const { agent, pubkey, computer } = o.who;
		const { seq } = o.about;
		let as: string;
		try {
			const day = new Date(o.about.ts).toISOString().slice(0, 10);
			as = acceptHost(
				this.path,
				{ sys, ...computer },
				`${o.by} introduced ${agent}, an agent on it, on ${day}`,
				this.self,
			);
		} catch (err) {
			this.host.notice(
				`${agent}'s computer is not accepted yet: ${(err as Error).message}. /swarm suggestions asks you again.`,
			);
			return;
		}
		this.open = undefined;
		this.introduce(
			o,
			this.nameOn(as, o.who),
			[],
			`The user has accepted ${agent}, whom ${named(o.by)} introduced in #${seq}. It can be written to as soon as it is up here.`,
		);
		this.host.notice(
			`${as} is in your hosts file now, and ${agent} can be written to once that computer answers. Its user has to accept this one too: /swarm hosts shows the entry for their file.`,
		);
		this.accepted.set(pubkey, o);
		this.timer ??= setInterval(() => this.look(), this.host.lookMs ?? 1000);
		this.timer.unref();
	}

	/** Look for the agents that the user has accepted. One that is up now is said to those it was introduced to, whom that wakes. */
	private look(): void {
		const up = this.accepted.size ? agentsUp(this.host.registry) : [];
		for (const [key, o] of this.accepted) {
			const name = up.find((a) => a.pubkey === latestKey(key, this.host.env))?.id;
			if (!name) continue;
			this.accepted.delete(key);
			const wake = o.about.to.filter((id) => id !== USER);
			this.introduce(
				o,
				name,
				wake,
				`${name} is up: write to it as to any other agent, by its name. ${named(o.by)} introduced it in #${o.about.seq}.`,
			);
		}
		if (!this.accepted.size) this.rest();
	}

	private rest(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	/** The user says no. Whoever introduced the agent has it as a post of theirs: a notice of the run's own does not leave its board. */
	refuse(reason: string): void {
		const o = this.open;
		if (!o) return;
		this.open = undefined;
		// The question may still be on the screen, when it is /swarm suggestions off that answers it.
		o.stop.abort(new Error("answered"));
		const why = quoted(reason.trim());
		this.refused.add(o.who.computer.pubkey);
		this.host.post(USER, {
			to: [o.by],
			ref: o.about.seq,
			mentionsOnly: true,
			text: `No: ${o.who.agent} is not accepted here, so no one in this run can write to it${why && `: ${why}`}.`,
		});
	}

	end(why: string): void {
		this.rest();
		this.accepted.clear();
		const o = this.open;
		if (!o) return;
		this.open = undefined;
		o.stop.abort(new Error(why));
		this.say(o, `${o.who.agent} is not accepted here: ${why}.`);
	}
}
