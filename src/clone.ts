// An agent made as another one is, with /swarm clone <agent> [<new name>], which is the user's. An agent is the same
// one in every project (home.ts). For one that works in a single project, the user clones it, and puts the clone in
// that project's runs and in no others: nothing but the user keeps it there.
//
// The clone starts with copies of the other's SOUL.md and memory.md, and a note that says whose they were. It is
// another agent from then on: it has a key of its own, nobody knows it yet, and its mailbox is empty.
import { copyFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isAgentId } from "./a2a.ts";
import { hasHome, homeOf, homesHere, MEMORY_FILE, makeHome, rememberIn, SOUL_FILE } from "./home.ts";
import { makeKey } from "./identity.ts";
import { isAgent } from "./mail/maildir.ts";
import { shellPath } from "./paths.ts";
import { RESERVED, slug } from "./plan.ts";
import { agentDir, Registry } from "./registry.ts";
import { Names } from "./remote/names.ts";
import { DEFAULT_AGENT, type MemberId } from "./types.ts";

const USAGE =
	"Usage: /swarm clone <agent> [<new name>] makes an agent as that one is, with copies of its SOUL.md and memory.md and a key of its own. For an agent that works in one project only, put the clone in that project's runs, and in no others.";

/** The name of a clone that the user gives none: the agent's, and that of the folder where it is to work. */
export const cloneName = (id: MemberId, folder: string): MemberId => slug(`${id}-${basename(folder)}`);

const holder = (id: MemberId, env: NodeJS.ProcessEnv) =>
	Names.forHost(Registry.forAgentDir(agentDir(env)), env).holder(id);

/** Why there is no agent `id` here to clone, or undefined when there is. */
function notToClone(id: MemberId, env: NodeJS.ProcessEnv): string | undefined {
	if (isAgent(id, env)) return undefined;
	if (id === DEFAULT_AGENT)
		return "each folder has a default agent of its own already, and this one's is in .pi/agents/default/";
	const far = isAgentId(id) ? holder(id, env) : undefined;
	if (far) return `@${id} is an agent of another computer, ${far.sys}, and its SOUL.md and notes are there`;
	const here = homesHere(env)
		.filter((x) => isAgent(x, env))
		.map((x) => `@${x}`)
		.join(", ");
	return `there is no agent @${id} on this computer${here ? `, which has ${here}` : ""}`;
}

/** Why no new agent can be called `name`, or undefined when one can. */
function notToCall(name: string, env: NodeJS.ProcessEnv): string | undefined {
	if (!isAgentId(name))
		return `${JSON.stringify(name)} is no agent's name, which has only lowercase letters, digits and inner hyphens, 32 at most`;
	if (RESERVED.has(name)) return `@${name} is a name that swarmfs uses itself`;
	if (hasHome(name, env)) return `there is an agent @${name} on this computer already`;
	const far = holder(name, env);
	return far && `@${name} is an agent of another computer, ${far.sys}`;
}

export interface Cloned {
	/** Its own folder. */
	home: string;
	/** Which files of the other agent's folder it has a copy of: not one that the other lacks, or has empty. */
	copies: string[];
}

const withCopies = (copies: readonly string[]): string => {
	const what = copies.map((file) => (file === MEMORY_FILE ? "its notes" : `its ${file}`));
	return what.length ? `, with a copy of ${what.join(" and ")}` : "";
};

/**
 * Make the agent `name` as `id` is now, for the project in `folder`. Throws why not, and nothing is left of it
 * then.
 */
export function cloneAgent(
	id: MemberId,
	name: MemberId,
	folder: string,
	env: NodeJS.ProcessEnv = process.env,
	now = new Date(),
): Cloned {
	const why = notToClone(id, env) ?? notToCall(name, env);
	if (why) throw new Error(why);
	const [from, to] = [homeOf(id, env), homeOf(name, env)];
	// Another Pi may make it now too, for a plan that names it: whoever makes the folder has it.
	mkdirSync(to, { mode: 0o700 });
	try {
		const copies = [SOUL_FILE, MEMORY_FILE].filter(
			(file) => statSync(join(from, file), { throwIfNoEntry: false })?.size,
		);
		for (const file of copies) copyFileSync(join(from, file), join(to, file));
		makeHome(name, env);
		makeKey(name, env);
		const theirs = copies.includes(MEMORY_FILE) ? ` The notes above are @${id}'s: that work was not yours.` : "";
		rememberIn(
			to,
			`You were made here as a clone of @${id}${withCopies(copies)}.${theirs} You are another agent, with a name and a key of your own.`,
			folder,
			now,
		);
		return { home: to, copies };
	} catch (err) {
		rmSync(to, { recursive: true, force: true });
		throw err;
	}
}

/** What /swarm clone says to `words`, what the user typed after it, with Pi open in `folder`. */
export function cloneText(
	words: readonly string[],
	folder: string,
	env: NodeJS.ProcessEnv = process.env,
): { text: string; type: "info" | "warning" } {
	const [id, given] = words.map((w) => w.replace(/^@/, "").toLowerCase());
	if (!id) return { text: USAGE, type: "info" };
	const name = given || cloneName(id, folder);
	try {
		const { home, copies } = cloneAgent(id, name, folder, env);
		const soul = shellPath(join(home, SOUL_FILE));
		const edit = copies.includes(SOUL_FILE)
			? `If its SOUL.md has the other's name in it, put this one's there: ${soul}`
			: `Like @${id}, it has no SOUL.md of its own. To say who it is, write one: ${soul}`;
		return {
			text: `Made @${name}, a clone of @${id}${withCopies(copies)}. It is another agent from now on. ${edit}\n\nFor an agent that works in this project only, name @${name} in what you ask for here, or in this folder's AGENTS.md for every run here, and name it in no other project.`,
			type: "info",
		};
	} catch (err) {
		const hint = given || !hasHome(name, env) ? "" : `. Give the clone a name: /swarm clone ${id} <new name>`;
		return { text: `No clone was made: ${(err as Error).message}${hint}.`, type: "warning" };
	}
}
