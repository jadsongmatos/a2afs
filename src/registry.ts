// The host's registry: which agents this host knows and where the running ones answer, kept in ndb
// the way Plan 9 keeps its network database. Three files, in <Pi's agent folder>/ndb:
//
//	agents     the root; it only lists the other two: database= file=presence file=local
//	presence   who is up: the cards of running swarms' members, each with its run's address
//	           (addr=, and tenant= for the attach name), the run (run=) and the process that
//	           serves it (pid=). A run adds its own entries when it starts and takes them out when
//	           it ends; entries whose process is gone are skipped, and pruned at the next change.
//	local      persistent identities: one AgentCard per agent that keeps its name across runs,
//	           written by hand. A member whose id is here gets this card in its runs.
//
// Presence comes first, so a lookup by name finds the agent where it answers if it is up. Any
// program can ask: `ndbquery -f ~/.pi/agent/ndb/agents inputmode text/csv` lists the agents that
// take CSV, and resolve() answers `a2a!<agent>` the way Plan 9's cs answers `net!host!service`.
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type AgentCard, type AgentId, checkAgentId } from "./a2a.ts";
import { cardFromNdb, cardToNdb } from "./card.ts";
import { attrValue, type Entry, formatNdb, type Match, Ndb, NdbFile, parseNdb } from "./ndb.ts";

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

	constructor(readonly dir: string) {
		this.root = join(dir, "agents");
		this.presence = join(dir, "presence");
		this.local = join(dir, "local");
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

	/** Entries with attr=val, presence first, without those of processes that are gone. */
	search(attr: string, val: string): Match[] {
		return new Ndb(this.root).search(attr, val).filter((m) => live(m.entry));
	}

	/** Every live agent's entry, presence first. */
	entries(): Entry[] {
		return new Ndb(this.root).entries().filter((e) => attrValue(e, "agent") !== undefined && live(e));
	}

	/** The persistent card of `id`, from local. */
	identity(id: AgentId): AgentCard | undefined {
		const entry = new NdbFile(this.local).entries().find((e) => attrValue(e, "agent") === id);
		return entry && cardFromNdb(entry).card;
	}

	/** Change presence under its lock: a folder that mkdir makes only once. */
	private async change(edit: (entries: Entry[]) => Entry[]): Promise<void> {
		this.ensure();
		const lock = `${this.presence}.lock`;
		for (let i = 0; ; i++) {
			try {
				mkdirSync(lock);
				break;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				// A lock left by a process that died while it held it.
				const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
				if (age > 10_000) rmdirSync(lock);
				else if (i > 200) throw new Error(`The registry is locked: remove ${lock} if no swarm is starting or ending`);
				else await sleep(10);
			}
		}
		try {
			const kept = edit(parseNdb(readFileSync(this.presence, "utf8")).filter(live));
			// A whole new file, then a rename: a reader sees the old one or the new one, never half.
			const tmp = `${this.presence}.${process.pid}`;
			writeFileSync(tmp, kept.length ? formatNdb(kept) : "");
			renameSync(tmp, this.presence);
		} finally {
			rmdirSync(lock);
		}
	}

	/** Put a run's agents in presence: each card, with the run and this process. */
	async register(run: string, cards: { id: AgentId; card: AgentCard }[]): Promise<void> {
		const entries = cards.map(({ id, card }) => {
			const e = cardToNdb(id, card);
			e[0]!.push({ attr: "run", val: run }, { attr: "pid", val: String(process.pid) });
			return e;
		});
		await this.change((old) => [...old.filter((e) => attrValue(e, "run") !== run), ...entries]);
	}

	/** Take a run's agents out of presence. */
	async unregister(run: string): Promise<void> {
		await this.change((old) => old.filter((e) => attrValue(e, "run") !== run));
	}

	/**
	 * Answer a name the way Plan 9's cs does, one answer per line:
	 *
	 *	a2a!<agent>        "<addr> <tenant>" for each place the agent answers now
	 *	!<attr>=<value>    "agent=<id> addr=<addr> tenant=<tenant>" for each agent that has the pair
	 *
	 * An agent that is not up has no address, so `a2a!` finds nothing for it.
	 */
	resolve(query: string): string[] {
		const q = query.trim();
		const generic = /^!([^=\s]+)=(\S*)$/.exec(q);
		if (generic) {
			const out = this.search(generic[1]!, generic[2]!).map((m) => {
				const id = attrValue(m.entry, "agent") ?? "";
				const addr = attrValue(m.entry, "addr");
				const tenant = attrValue(m.entry, "tenant");
				return [`agent=${id}`, ...(addr ? [`addr=${addr}`] : []), ...(tenant ? [`tenant=${tenant}`] : [])].join(" ");
			});
			if (!out.length) throw new Error(`no agent has ${generic[1]}=${generic[2]}`);
			return out;
		}
		const name = /^a2a!([^!\s]+)$/.exec(q);
		if (!name) throw new Error(`cannot resolve ${JSON.stringify(q)}: ask a2a!<agent> or !<attr>=<value>`);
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
