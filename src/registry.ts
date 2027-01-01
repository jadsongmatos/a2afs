// The host's registry: which agents this host knows and where the running ones answer, kept in ndb
// the way Plan 9 keeps its network database. Three files, in <Pi's agent folder>/ndb:
//
//	agents     the root; it only lists the other two: database= file=presence file=local
//	presence   who is up: the cards of running swarms' members, each with its run's address
//	           (addr=, and tenant= for the attach name), the run (run=), the folder that the run's
//	           Pi is open in (folder=) and the process that serves it (pid=). An agent that is in the
//	           runs of several projects has an entry for each. A run adds its own entries when it
//	           starts and takes them out when it ends; entries whose process is gone are skipped, and
//	           pruned at the next change.
//	           An agent of another computer (../docs/files.md, remote/) is here too, with an address
//	           on this one that passes requests on, and the other computer's name (sys=). One whose
//	           key the user has revoked (keys/revoked.ts) is skipped and pruned in the same way.
//	local      persistent identities: one AgentCard per agent that keeps its name across runs,
//	           written by hand. A member whose id is here gets this card in its runs. It can also
//	           say what a computer or a network has (ndbinfo.ts), such as its entry agent (a2a=).
//
// Presence comes first, so a lookup by name finds the agent where it answers if it is up. Any
// program can ask: `ndbquery -f ~/.pi/agent/ndb/agents inputmode text/csv` lists the agents that
// take CSV, and resolve() answers `a2a!<agent>` the way Plan 9's cs answers `net!host!service`.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type AgentCard, type AgentId, checkAgentId } from "./a2a.ts";
import { cardFromNdb, cardToNdb } from "./card.ts";
import { RevokedKeys } from "./keys/revoked.ts";
import { LOCK_TRIES, LOCK_WAIT_MS, lockOf, tryLock, unlock } from "./lock.ts";
import { attrValue, canHold, type Entry, formatNdb, type Match, Ndb, NdbFile, type Pair, parseNdb } from "./ndb.ts";
import { inherited, type Machine, thisMachine } from "./ndbinfo.ts";

/** Pi's agent folder: $PI_CODING_AGENT_DIR, or ~/.pi/agent. */
export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR || join(env.HOME || homedir(), ".pi", "agent");
}

/** Whether a process is running (one we may not signal still counts). */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An entry of a running process, or one with no pid=. */
function live(entry: Entry): boolean {
	const pid = Number(attrValue(entry, "pid"));
	return !pid || alive(pid);
}

export class Registry {
	readonly root: string;
	readonly presence: string;
	readonly local: string;
	/** The keys that the user has revoked on this host: their agents are not listed. */
	readonly revoked: RevokedKeys;

	constructor(
		readonly dir: string,
		/** This computer, for what `local` says of it. */
		private machine: () => Machine = thisMachine,
	) {
		this.root = join(dir, "agents");
		this.presence = join(dir, "presence");
		this.local = join(dir, "local");
		this.revoked = RevokedKeys.at(join(dir, "revoked"));
	}

	/** The registry of Pi's agent folder. */
	static forAgentDir(dir: string): Registry {
		return new Registry(join(dir, "ndb"));
	}

	/**
	 * Create the folder and files that are missing. libndb drops a listed file that does not exist
	 * when a program opens the database, so all three exist before anything else is written.
	 */
	ensure(): void {
		mkdirSync(this.dir, { recursive: true });
		if (!existsSync(this.root)) writeFileSync(this.root, "database=\n\tfile=presence\n\tfile=local\n");
		for (const f of [this.presence, this.local]) if (!existsSync(f)) writeFileSync(f, "");
	}

	/** Whether an entry counts: its process runs, and the user has not revoked its key. */
	private counts(e: Entry): boolean {
		const pubkey = attrValue(e, "pubkey");
		return live(e) && !(pubkey && this.revoked.why(pubkey));
	}

	/** Entries with attr=val, presence first, without those of processes that are gone and of revoked keys. */
	search(attr: string, val: string): Match[] {
		return new Ndb(this.root).search(attr, val).filter((m) => this.counts(m.entry));
	}

	/** Every live agent's entry, presence first. */
	entries(): Entry[] {
		return new Ndb(this.root).entries().filter((e) => attrValue(e, "agent") !== undefined && this.counts(e));
	}

	/** The persistent card of `id`, from local. */
	identity(id: AgentId): AgentCard | undefined {
		const entry = new NdbFile(this.local).entries().find((e) => attrValue(e, "agent") === id);
		return entry && cardFromNdb(entry).card;
	}

	/** Change presence under its lock (lock.ts). */
	private async change(edit: (entries: Entry[]) => Entry[]): Promise<void> {
		this.ensure();
		for (let i = 0; !tryLock(this.presence); i++) {
			if (i >= LOCK_TRIES)
				throw new Error(`The registry is locked: remove ${lockOf(this.presence)} if no swarm is starting or ending`);
			await sleep(LOCK_WAIT_MS);
		}
		try {
			const old = parseNdb(readFileSync(this.presence, "utf8")).filter(live);
			const next = edit(old);
			if (next === old) return;
			// Any program may read the file, without asking which keys are revoked: none of theirs is in it.
			const kept = next.filter((e) => this.counts(e));
			// A whole new file, then a rename: a reader sees the old one or the new one, never half.
			const tmp = `${this.presence}.${process.pid}`;
			writeFileSync(tmp, kept.length ? formatNdb(kept) : "");
			renameSync(tmp, this.presence);
		} finally {
			unlock(this.presence);
		}
	}

	/**
	 * Put a run's agents in presence: each card, with the run, the folder that its Pi is open in and this
	 * process. An agent of another computer that has the name of one of them loses it now: a name is this
	 * host's own first, and remote/names.ts gives the other a new one.
	 */
	async register(
		run: string,
		cards: { id: AgentId; card: AgentCard; session?: boolean }[],
		folder?: string,
	): Promise<void> {
		const ids = new Set(cards.map((c) => c.id));
		const entries = cards.map(({ id, card, session }) => {
			const e = cardToNdb(id, card);
			e[0]!.push(
				{ attr: "run", val: run },
				...(folder && canHold(folder) ? [{ attr: "folder", val: folder }] : []),
				{ attr: "pid", val: String(process.pid) },
				...(session ? [{ attr: "session", val: "yes" }] : []),
			);
			return e;
		});
		const clashes = (e: Entry) => attrValue(e, "sys") !== undefined && ids.has(attrValue(e, "agent") ?? "");
		await this.change((old) => [...old.filter((e) => attrValue(e, "run") !== run && !clashes(e)), ...entries]);
	}

	/** Take a run's agents out of presence. */
	async unregister(run: string): Promise<void> {
		await this.change((old) => old.filter((e) => attrValue(e, "run") !== run));
	}

	/**
	 * The agents of the computer `sys` in presence are these: each card, whose address is on this
	 * host, with `sys=` and this process. None takes them out.
	 */
	async publish(sys: string, cards: { id: AgentId; card: AgentCard }[]): Promise<void> {
		const entries = cards.map(({ id, card }) => {
			const e = cardToNdb(id, card);
			e[0]!.push({ attr: "sys", val: sys }, { attr: "pid", val: String(process.pid) });
			return e;
		});
		await this.change((old) => {
			const kept = old.filter((e) => attrValue(e, "sys") !== sys || attrValue(e, "agent") === undefined);
			// A run of this host that started just now may have taken one of the names.
			const taken = new Set(kept.map((e) => attrValue(e, "agent")));
			const next = [...kept, ...entries.filter((e) => !taken.has(attrValue(e, "agent")))];
			return formatNdb(next) === formatNdb(old) ? old : next;
		});
	}

	/**
	 * Take on `what` for this host, as one process of it does at a time: an entry in presence,
	 * `<what>=yes pid=<pid>`. The answer is the process that has it: this one, or another that runs.
	 */
	async claim(what: string): Promise<number> {
		let holder = process.pid;
		const has = (e: Entry) => attrValue(e, "agent") === undefined && attrValue(e, what) !== undefined;
		await this.change((old) => {
			const held = old.find(has);
			if (held) {
				holder = Number(attrValue(held, "pid"));
				return old;
			}
			const own: Pair[] = [
				{ attr: what, val: "yes" },
				{ attr: "pid", val: String(process.pid) },
			];
			return [...old, [own]];
		});
		return holder;
	}

	/** The process that has claimed `what`, if it runs. */
	holder(what: string): number | undefined {
		const e = this.search(what, "yes").find((m) => attrValue(m.entry, "agent") === undefined);
		return e && Number(attrValue(e.entry, "pid"));
	}

	/** Give up what this process claimed. */
	async release(what: string): Promise<void> {
		const mine = (e: Entry) =>
			attrValue(e, "agent") === undefined &&
			attrValue(e, what) !== undefined &&
			attrValue(e, "pid") === String(process.pid);
		await this.change((old) => old.filter((e) => !mine(e)));
	}

	/** What `local` says this computer's `attr` is, its own or its network's (ndbinfo.ts). */
	here(attr: string): string | undefined {
		return inherited(new Ndb(this.root).entries(), this.machine(), attr);
	}

	/**
	 * Answer a name the way Plan 9's cs does, one answer per line:
	 *
	 *	a2a!<agent>        "<addr> <tenant>" for each place the agent answers now
	 *	a2a!$<attr>        the same, for the agent that local names in <attr>= for this computer, or
	 *	                   for a network it is in: a2a!$a2a is the entry agent here
	 *	!<attr>=<value>    "agent=<id> addr=<addr> tenant=<tenant>" for each agent that has the pair
	 *
	 * An agent that is not up has no address, so `a2a!` finds nothing for it.
	 */
	resolve(query: string): string[] {
		const q = query.trim();
		const meta = /^a2a!\$([^!=\s]+)$/.exec(q);
		if (meta) {
			const agent = this.here(meta[1]!);
			if (agent === undefined)
				throw new Error(
					`no $${meta[1]} here: say ${meta[1]}=<agent> in this computer's entry, or in its network's, in ${this.local}`,
				);
			return this.resolve(`a2a!${checkAgentId(agent)}`);
		}
		const generic = /^!([^=\s]+)=(\S*)$/.exec(q);
		if (generic) {
			const agents = this.search(generic[1]!, generic[2]!).filter((m) => attrValue(m.entry, "agent") !== undefined);
			const out = agents.map((m) => {
				const id = attrValue(m.entry, "agent");
				const addr = attrValue(m.entry, "addr");
				const tenant = attrValue(m.entry, "tenant");
				return [`agent=${id}`, ...(addr ? [`addr=${addr}`] : []), ...(tenant ? [`tenant=${tenant}`] : [])].join(" ");
			});
			if (!out.length) throw new Error(`no agent has ${generic[1]}=${generic[2]}`);
			return out;
		}
		const name = /^a2a!([^!\s]+)$/.exec(q);
		if (!name) throw new Error(`cannot resolve ${JSON.stringify(q)}: ask a2a!<agent>, a2a!$<attr> or !<attr>=<value>`);
		const id = checkAgentId(name[1]!);
		const out = this.search("agent", id).flatMap((m) =>
			m.entry
				.filter((l) => l.some((p) => p.attr === "addr") && !l.some((p) => p.attr === "skill"))
				.map((l) => {
					const addr = l.find((p) => p.attr === "addr")!.val;
					const tenant = l.find((p) => p.attr === "tenant")?.val ?? id;
					return `${addr} ${tenant}`;
				}),
		);
		if (!out.length) throw new Error(`${id}: no such agent is up`);
		return [...new Set(out)];
	}
}
