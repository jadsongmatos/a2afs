// Each agent's own folder on the host, <Pi's agent folder>/agents/<id>/, with these files:
//
//	SOUL.md    who the agent is: its duty in any team and any project. Without one, the agent has
//	           its role's default (src/souls/<role>.md).
//	memory.md  notes the agent kept in earlier runs, one per line, added with the remember tool.
//	key        its secret key, and pubkey its public key (identity.ts): every post it makes is signed.
//
// The default agent, which answers the user in their own Pi session, has its files in the folder where
// Pi was opened instead (default-agent.ts).
//
// Only the agent reads and changes them, and no tool reads its key, the agent's own included. Its
// own process loads them when it starts; the controller only makes the folder and the key, once the
// user has started a plan that names the agent, or said yes to it for a run that is going; and the
// guards refuse other agents' tool calls that name them. The user and the system have a folder with
// a key too (agents/user, agents/system), and the monitor (agents/monitor). The agents run as the
// same user, so this is a guardrail against model mistakes, not a sandbox.
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isAgentId } from "./a2a.ts";
import { changesPath, revokedPath } from "./keys/revoked.ts";
import { foldersOf } from "./mount.ts";
import { inside, landsAt, shownPath } from "./paths.ts";
import { AUTHORS } from "./plan.ts";
import { agentDir } from "./registry.ts";
import { hostsPath, namesPath } from "./remote/hosts.ts";
import { type MemberId, type MemberRole, USER } from "./types.ts";

export const SOUL_FILE = "SOUL.md";
export const MEMORY_FILE = "memory.md";
/** The secret key, 64 hex digits: only the agent's own process reads it (identity.ts). */
export const KEY_FILE = "key";
/** The public key, 64 hex digits: the system's copy and the cards'. */
export const PUBKEY_FILE = "pubkey";
/** The default souls, one per role. */
export const BUNDLED_SOULS = join(dirname(fileURLToPath(import.meta.url)), "souls");
/** The most of memory.md that goes in the system prompt: its newest notes. Older ones stay in the file. */
export const MEMORY_MAX = 16 * 1024;
/** The longest note remember takes. */
export const NOTE_MAX = 1000;

/** The folder that holds every agent's own folder. */
export const agentsDir = (env: NodeJS.ProcessEnv = process.env): string => join(agentDir(env), "agents");

/** An agent's own folder. Member ids are slugs (plan.ts), so an id is one path segment. */
export function homeOf(id: MemberId, env: NodeJS.ProcessEnv = process.env): string {
	if (!id || id.includes("/") || id.includes("\\") || id === "." || id === "..")
		throw new Error(`Not an agent id: ${JSON.stringify(id)}`);
	return join(agentsDir(env), id);
}

/** The own folder of the default agent of the folder `dir` (default-agent.ts). */
export const defaultHome = (dir: string): string => join(dir, ".pi", "agents", "default");
/** That folder, of whichever folder's default agent, or a path in it. */
const DEFAULT_HOME = /\/\.pi\/agents\/default(\/|$)/;

/** The folder that holds every mailbox: the agents', and the user's (mail/maildir.ts). */
export const mailDir = (env: NodeJS.ProcessEnv = process.env): string => join(agentDir(env), "mail");

/** An agent's mailbox, or the user's. It is not in the agent's own folder: others put messages in it. */
export const mailboxOf = (id: MemberId, env: NodeJS.ProcessEnv = process.env): string =>
	join(mailDir(env), basename(homeOf(id, env)));

/** Whether the agent exists on this host: it has its own folder. */
export const hasHome = (id: MemberId, env: NodeJS.ProcessEnv = process.env): boolean => existsSync(homeOf(id, env));

/** The names that have a folder here: the agents, and the other authors that each have a key. */
export function homesHere(env: NodeJS.ProcessEnv = process.env): string[] {
	try {
		return readdirSync(agentsDir(env)).sort();
	} catch {
		return [];
	}
}

/** Make the agent's folder and an empty memory.md, keeping what is there. Only its owner may enter it. */
export function makeHome(id: MemberId, env: NodeJS.ProcessEnv = process.env): string {
	const home = homeOf(id, env);
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const memory = join(home, MEMORY_FILE);
	// Another process may make it now too, for a run of another project, and have a note in it: this adds nothing.
	if (!existsSync(memory)) writeFileSync(memory, "", { mode: 0o600, flag: "a" });
	return home;
}

/**
 * Take away the folder just made for an agent that did not come to be after all: an empty memory.md and
 * its key. A folder with anything more in it is an agent's own, and stays.
 */
export function unmakeHome(id: MemberId, env: NodeJS.ProcessEnv = process.env): void {
	const home = homeOf(id, env);
	const made: readonly string[] = [MEMORY_FILE, KEY_FILE, PUBKEY_FILE];
	if (!existsSync(home) || readdirSync(home).some((f) => !made.includes(f))) return;
	if (statSync(join(home, MEMORY_FILE), { throwIfNoEntry: false })?.size) return;
	rmSync(home, { recursive: true });
}

/** The role's default soul. */
export function defaultSoul(role: MemberRole): string {
	return readFileSync(join(BUNDLED_SOULS, `${role}.md`), "utf8").trim();
}

export interface Soul {
	text: string;
	/** Where the agent's own SOUL.md is, or would be. */
	path: string;
	/** Whether the text is the agent's own SOUL.md rather than its role's default. */
	own: boolean;
}

/** The agent's SOUL.md, or its role's default when it has none (or an empty one). */
export function loadSoul(id: MemberId, role: MemberRole, env: NodeJS.ProcessEnv = process.env): Soul {
	const path = join(homeOf(id, env), SOUL_FILE);
	const own = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
	return own ? { text: own, path, own: true } : { text: defaultSoul(role), path, own: false };
}

export interface Memory {
	/** The notes that go in the system prompt: all of them, or the newest that fit in MEMORY_MAX. */
	text: string;
	path: string;
	/** Whether older notes were left out. */
	cut: boolean;
}

/** The agent's memory.md, its newest notes first cut to MEMORY_MAX; undefined without a folder. */
export const loadMemory = (id: MemberId, env: NodeJS.ProcessEnv = process.env): Memory | undefined =>
	memoryIn(homeOf(id, env));

/** The memory.md in an agent's own folder `home`, as loadMemory gives it. */
export function memoryIn(home: string): Memory | undefined {
	if (!existsSync(home)) return undefined;
	const path = join(home, MEMORY_FILE);
	const all = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
	if (Buffer.byteLength(all) <= MEMORY_MAX) return { text: all, path, cut: false };
	// Keep whole lines from the end, as many as fit.
	const kept: string[] = [];
	let size = 0;
	for (const line of all.split("\n").reverse()) {
		size += Buffer.byteLength(line) + 1;
		if (size > MEMORY_MAX) break;
		kept.push(line);
	}
	return { text: kept.reverse().join("\n").trim(), path, cut: true };
}

/**
 * Add a note to the agent's memory.md, as `- <date> in <project>: <note>` on one line: its notes go with
 * it to every project it works in, and what one says may hold in its own alone. Throws when the agent has
 * no folder, which is made only once the user starts a plan that names it.
 */
export const remember = (
	id: MemberId,
	note: string,
	project?: string,
	env: NodeJS.ProcessEnv = process.env,
	now = new Date(),
): string => rememberIn(homeOf(id, env), note, project, now);

/** Add a note to the memory.md in an agent's own folder `home`, as remember does. One in a project itself needs no `project`. */
export function rememberIn(home: string, note: string, project?: string, now = new Date()): string {
	const one = note.replace(/\s+/g, " ").trim();
	if (!one) throw new Error("remember needs a note");
	if (one.length > NOTE_MAX)
		throw new Error(
			`The note is ${one.length} characters; keep it to ${NOTE_MAX} at most, and say only what will help later.`,
		);
	if (!existsSync(home)) throw new Error(`You have no folder at ${home} yet, so there is nowhere to keep the note.`);
	const file = join(home, MEMORY_FILE);
	const said = `${project ? ` in ${shownPath(project)}` : ""}: ${one}`.replace(/\s+/g, " ");
	// Models at times keep the same note again: it is there once of a project, with its first date.
	const kept = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
	const same = kept.find((l) => [said, `: ${one}`].includes(l.replace(/^- \d{4}-\d\d-\d\d/, "")));
	if (same) return same;
	const line = `- ${now.toISOString().slice(0, 10)}${said}`;
	appendFileSync(file, `${line}\n`, { mode: 0o600 });
	return line;
}

/** The soul as the system prompt's `soul` section. */
export function soulSection(soul: Soul): string {
	const whose = soul.own
		? `This is your SOUL.md, at ${soul.path}`
		: `This is your role's default SOUL.md: you have none of your own at ${soul.path}`;
	return `${whose}. It says who you are and what your duty is, in any team and any project, and it is yours alone: no other agent reads it.\n\n${soul.text}`;
}

/** The memory as the system prompt's `memory` section. `from`: what the notes in it were kept in. */
export function memorySection(memory: Memory, from = "runs"): string {
	const places = /^- \d{4}-\d\d-\d\d in /m.test(memory.text)
		? " Each says in which project you kept it: what it says of that one may not hold in another."
		: "";
	const head = `This is your memory.md, at ${memory.path}: notes you kept in earlier ${from}, oldest first.${places} It is yours alone: no other agent reads it. To keep a note for later, use the remember tool.`;
	if (!memory.text) return `${head}\n\nNo notes yet.`;
	return `${head}${memory.cut ? " Older notes are left out here; read the file for them." : ""}\n\n${memory.text}`;
}

export interface OthersOpts {
	env?: NodeJS.ProcessEnv;
	/**
	 * The run's sessions folder, and this agent's own session folder in it. Pi keeps each member's
	 * system prompt, its soul and memory included, in its session, so a teammate's is private too.
	 */
	sessions?: { root: string; own?: string };
	/** Also Pi's own sessions folder, where the coordinator's session is (for a member). */
	piSessions?: boolean;
	/**
	 * The user's socket for the shell (board/files.ts USER_SOCKET): what comes through it, or through
	 * the folder it is mounted in (mount.ts), is the user's.
	 */
	userSocket?: string;
	/** Its folder as the default agent of the folder that Pi is open in (defaultHome), if it is that one. */
	defaultHome?: string;
}

const real = (p: string) => landsAt(p) ?? p;

/** The user's socket (board/files.ts USER_SOCKET) of any run, or of another computer's agents (remote/import.ts). */
const USERS_SOCKET = /\/swarmfs-[^/]+\/user$/;

/**
 * Why a path is the user's alone, whichever agent asks, or undefined when it is not:
 *
 *	- the files that say which other computers the user accepts, and what name each of their agents
 *	  has here (remote/), and the folder they are in, where a file can be put without naming it;
 *	- the files that say which keys the user has revoked, and which are new (keys/);
 *	- the socket of any run through which the user posts.
 *
 * Like the rest here, this keeps an agent from a mistake, or from doing what a text it read told it
 * to. It is no wall: an agent's programs run as the user.
 */
export function usersFiles(env: NodeJS.ProcessEnv = process.env): (abs: string) => string | undefined {
	const dir = agentDir(env);
	const files = [hostsPath(dir), namesPath(dir)].map(real);
	const folder = real(dirname(hostsPath(dir)));
	const keys = [revokedPath(dir), changesPath(dir)].map(real);
	return (abs) => {
		const p = real(abs);
		if (keys.some((f) => inside(f, p)))
			return `${abs} says which keys the user does not believe any more, and which are new: only the user reads or changes it, with /swarm revoke and /swarm new-key.`;
		if (files.some((f) => inside(f, p)))
			return `${abs} says which other computers the user accepts, and their agents' names here: only the user reads or changes it. To them, /swarm hosts explains it.`;
		if (p === folder)
			return `${abs} has the file that says which other computers the user accepts, so no agent uses the folder itself. Name the file you need in it: \`agents\` is the registry that ndbquery reads.`;
		if (USERS_SOCKET.test(p))
			return `${abs} is a socket of the user's for the shell: what comes through it is posted as @user, so only the user uses it.`;
		return undefined;
	};
}

/**
 * For agent `self`, by its name, or its names if it has more than one (the user's session is the
 * coordinator as well): why a path is another agent's alone, or the user's, or undefined when it is
 * neither. That is another agent's own folder (or the folder of them all), another's mailbox, a teammate's
 * session in the run, for a member, Pi's own sessions folder, and the user's files (usersFiles). Symbolic links are
 * followed, so a link does not hide one.
 */
export function othersFiles(
	self: MemberId | readonly MemberId[],
	opts: OthersOpts = {},
): (abs: string) => string | undefined {
	const env = opts.env ?? process.env;
	const users = usersFiles(env);
	const agents = real(agentsDir(env));
	const names = typeof self === "string" ? [self] : self;
	const own = names.map((id) => real(homeOf(id, env)));
	const sessions = opts.sessions && {
		root: real(opts.sessions.root),
		own: opts.sessions.own && real(opts.sessions.own),
	};
	const pi = opts.piSessions ? real(join(agentDir(env), "sessions")) : undefined;
	const userSocket = opts.userSocket && real(opts.userSocket);
	const ownDefault = opts.defaultHome && real(opts.defaultHome);
	const keys = own.map((dir) => join(dir, KEY_FILE));
	const mail = real(mailDir(env));
	// The agent of the user's own session, as which it is the coordinator, is shown what is written to the user.
	const boxes = [...new Set(names.map((id) => (AUTHORS.has(id) ? USER : id)))].map((id) => join(mail, id));
	const ownFolders = [...(opts.defaultHome ? [opts.defaultHome] : []), ...own].join(" and ");
	const mounted = (p: string) => opts.userSocket && foldersOf(opts.userSocket).some((f) => inside(f, p));
	const usersFolder = (abs: string) =>
		`${abs} is in the folder where the user reads and posts, as @user, to this swarm: only the user uses it. You have read_board and post_message.`;
	return (abs) => {
		// Before anything asks the folder itself: for the coordinator, whose process serves the files in
		// it, that would be a wait without an end (mount.ts).
		if (mounted(abs)) return usersFolder(abs);
		const p = real(abs);
		if (mounted(p)) return usersFolder(abs);
		if (inside(agents, p) && !own.some((dir) => inside(dir, p))) {
			const who = relative(agents, p).split(sep)[0]!;
			if (!who) return `${abs} holds every agent's own folder: each agent reads only its own. Yours is ${ownFolders}.`;
			// What no agent can be called is no agent's: other extensions keep files of theirs there.
			if (isAgentId(who))
				return `${abs} is @${who}'s own: only @${who} reads or changes its SOUL.md and memory.md, and only its process uses its key.`;
		}
		if (!(ownDefault && inside(ownDefault, p))) {
			if (DEFAULT_HOME.test(p))
				return `${abs} is a default agent's own, the one that answers the user in Pi: only that agent reads or changes its SOUL.md and memory.md.`;
			// Its folder would be read with the one it is in.
			if (p.endsWith("/.pi/agents") && existsSync(join(p, "default")) && !(ownDefault && inside(p, ownDefault)))
				return `${abs} holds a default agent's own folder, which only that agent reads. Name the file you need in it.`;
		}
		if (inside(mail, p) && !boxes.some((box) => inside(box, p)))
			return `${abs} is not your mailbox, which is ${boxes.join(" or ")}: only its owner reads it. To write to an agent, post to it on the board of a run.`;
		if (keys.some((key) => p === key || p === `${key}.new`))
			return `${abs} is your secret key: your process signs your posts with it, and no tool reads or changes it.`;
		if (sessions && inside(sessions.root, p) && !(sessions.own && inside(sessions.own, p)))
			return `${abs} is in the run's sessions, where each member's session holds its SOUL.md and memory.md: only that member reads it.`;
		if (userSocket && p === userSocket)
			return `${abs} is the user's socket for the shell: what comes through it is posted as @user, so only the user uses it.`;
		if (pi && inside(pi, p))
			return `${abs} holds the user's Pi sessions, the coordinator's among them, with its SOUL.md and memory.md: only the coordinator reads it.`;
		return users(abs);
	};
}
