// The names other computers' agents have on this host. Two computers can each have a worker-1: they are
// told apart by key, and a name on this host is one key's. The rule:
//
//	- this host's own agents keep their names: every agent with a folder here (home.ts), every card in
//	  the registry's local file, and user, system, monitor and coordinator, which every host has;
//	- another computer's agent has its own name here while no one has it, and else <name>-<sys>, with
//	  the name its user gave that computer (hosts.ts), and then <name>-<sys>-2, and so on, the name cut
//	  where the 32 characters of an agent's name end;
//	- a key keeps the name it was given, also when it is away, so no name comes to mean another agent.
//	  It changes only when this host makes an agent of its own with that name. An agent that changed its
//	  key (../keys/changes.ts) keeps its name with the new one.
//
// They are kept in <Pi's agent folder>/ndb/names, one ndb line per key, like the petnames of a Nostr
// contact list. One process writes it: the one that has the connections (service.ts).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isAgentId } from "../a2a.ts";
import { hasHome } from "../home.ts";
import { KeyChanges } from "../keys/changes.ts";
import { attrValue, formatNdb, parseNdb } from "../ndb.ts";
import { agentDir, type Registry } from "../registry.ts";
import { namesPath } from "./hosts.ts";

/** The authors every host has of its own. */
const EVERYWHERE = ["user", "system", "monitor", "coordinator"];
const NAME_MAX = 32;
/** The most names one computer's agents may take here. */
export const NAMES_PER_HOST = 512;

export interface Named {
	/** The name here. */
	name: string;
	/** The name on its own computer, and that computer's, here. */
	agent: string;
	sys: string;
	pubkey: string;
}

/** Whether `name` is this host's own: an agent of its own has it, or every host has one. */
export function ownName(name: string, registry: Registry, env: NodeJS.ProcessEnv): boolean {
	if (EVERYWHERE.includes(name) || hasHome(name, env)) return true;
	try {
		return registry.identity(name) !== undefined;
	} catch {
		return false;
	}
}

export class Names {
	private byKey = new Map<string, Named>();
	private changes: KeyChanges;

	constructor(
		readonly file: string,
		private own: (name: string) => boolean,
	) {
		this.changes = KeyChanges.beside(file);
		if (!existsSync(file)) return;
		for (const e of parseNdb(readFileSync(file, "utf8"))) {
			const [name, agent, sys, pubkey] = ["name", "agent", "sys", "pubkey"].map((a) => attrValue(e, a));
			if (name && agent && sys && pubkey && isAgentId(name) && !this.holder(name))
				this.byKey.set(pubkey, { name, agent, sys, pubkey });
		}
	}

	static forHost(registry: Registry, env: NodeJS.ProcessEnv): Names {
		return new Names(namesPath(agentDir(env)), (name) => ownName(name, registry, env));
	}

	/** What is kept of the agent that has a name here. */
	holder(name: string): Named | undefined {
		return [...this.byKey.values()].find((n) => n.name === name);
	}

	/** What is kept of a key, if it has had a name here. */
	of(pubkey: string): Named | undefined {
		return this.byKey.get(pubkey);
	}

	/** What is kept of the agent with this key, on the computer `sys` if that is by a key it had before. */
	private had(sys: string, pubkey: string): Named | undefined {
		const before = () => this.changes.to(pubkey).map((c) => this.byKey.get(c.was));
		return this.byKey.get(pubkey) ?? before().find((n) => n?.sys === sys);
	}

	/** The name here of the agent `agent` of the computer `sys`, whose key is `pubkey`. */
	nameOf(sys: string, agent: string, pubkey: string): string {
		if (!isAgentId(agent)) throw new Error(`${JSON.stringify(agent)} is not an agent's name`);
		const had = this.had(sys, pubkey);
		if (!had && [...this.byKey.values()].filter((n) => n.sys === sys).length >= NAMES_PER_HOST)
			throw new Error(`the agents of ${sys} have ${NAMES_PER_HOST} names here already: see ${this.file}`);
		const name = this.would(sys, agent, pubkey);
		if (had?.name !== name || had.sys !== sys || had.agent !== agent || had.pubkey !== pubkey) {
			if (had) this.byKey.delete(had.pubkey);
			this.keep({ name, agent, sys, pubkey });
		}
		return name;
	}

	/** The name that nameOf would give now, for a process that does not write the names. */
	would(sys: string, agent: string, pubkey: string): string {
		const had = this.had(sys, pubkey);
		if (had && !this.own(had.name)) return had.name;
		for (let i = 0; ; i++) {
			const end = i === 0 ? "" : i === 1 ? `-${sys}` : `-${sys}-${i}`;
			const name = `${agent.slice(0, NAME_MAX - end.length).replace(/-+$/, "")}${end}`;
			if (!this.own(name) && (!this.holder(name) || this.holder(name) === had)) return name;
		}
	}

	private keep(n: Named): void {
		this.byKey.set(n.pubkey, n);
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.${process.pid}`;
		writeFileSync(
			tmp,
			formatNdb(
				[...this.byKey.values()].map((x) => [
					[
						{ attr: "name", val: x.name },
						{ attr: "agent", val: x.agent },
						{ attr: "sys", val: x.sys },
						{ attr: "pubkey", val: x.pubkey },
					],
				]),
			),
		);
		renameSync(tmp, this.file);
	}
}
