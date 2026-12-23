// The default agent of a folder: the one that answers what the user types in Pi without naming an
// agent. It is the model of the user's own session, and like any agent it has a SOUL.md and a memory.md.
// The others are the host's (home.ts), and it is the folder's: what it notes in a project stays there.
//
// Opening Pi in a folder copies the template of that agent into it, so there is something to change:
//
//	AGENTS.md                     what every agent that works in the folder should know
//	.pi/agents/default/SOUL.md    who the default agent is, and what its duty is
//	.pi/agents/default/memory.md  its notes for later sessions here, added with the remember tool
//
// Only what is missing is copied, and a file that is there is never changed. The template is a folder
// as well, with those three files: src/template, or one of the user's own at <Pi's agent folder>/template.
// The user's takes its place whole: what is not in it is not copied, so an empty one copies nothing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	defaultHome,
	MEMORY_FILE,
	type Memory,
	memoryIn,
	memorySection,
	remember,
	rememberIn,
	SOUL_FILE,
	type Soul,
	soulSection,
} from "./home.ts";
import { inside, landsAt } from "./paths.ts";
import { agentDir } from "./registry.ts";

export const BUNDLED_TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), "template");
const AGENTS_FILE = "AGENTS.md";
/** Where Pi finds a folder's instructions for agents: in the first of these that is there. */
const INSTRUCTIONS = ["AGENTS.override.md", AGENTS_FILE, "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

const real = (p: string) => landsAt(p) ?? p;

/** The template that is copied: the user's own, or else the one that comes with swarmfs. */
export function templateDir(env: NodeJS.ProcessEnv = process.env): string {
	const own = join(agentDir(env), "template");
	return existsSync(own) ? own : BUNDLED_TEMPLATE;
}

/**
 * Whether a folder gets a default agent. Not the home folder or one above it, whose AGENTS.md would
 * hold for every project below, and not a folder of Pi's own, such as a member's workspace.
 */
function takesAgent(cwd: string, env: NodeJS.ProcessEnv): boolean {
	const at = real(cwd);
	return !inside(at, real(env.HOME ?? homedir())) && !inside(real(agentDir(env)), at) && !at.split(sep).includes(".pi");
}

/**
 * Whether agents have instructions here already: the folder's own, or in a repository, those of a
 * folder above it. Pi reads one file of a folder, so a new AGENTS.md would also hide a CLAUDE.md.
 */
function instructed(cwd: string): boolean {
	const has = (dir: string) => INSTRUCTIONS.some((f) => existsSync(join(dir, f)));
	const project: string[] = [];
	for (let dir = cwd; ; dir = dirname(dir)) {
		project.push(dir);
		if (existsSync(join(dir, ".git"))) return project.some(has);
		if (dirname(dir) === dir) return has(cwd);
	}
}

/** Copy into `cwd` what it lacks of the template, and say which files those were, by their paths in it. */
export function copyTemplate(cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
	if (!takesAgent(cwd, env)) return [];
	const template = templateDir(env);
	const made: string[] = [];
	const copy = (name: string, to: string, mode?: number) => {
		const from = join(template, name);
		if (!existsSync(from) || existsSync(to)) return;
		writeFileSync(to, readFileSync(from), { flag: "wx", ...(mode === undefined ? {} : { mode }) });
		made.push(relative(cwd, to));
	};
	if (!instructed(cwd)) copy(AGENTS_FILE, join(cwd, AGENTS_FILE));
	const own = [SOUL_FILE, MEMORY_FILE];
	if (!own.some((f) => existsSync(join(template, f)))) return made;
	const home = defaultHome(cwd);
	keptHere(cwd, home);
	if (!existsSync(home)) {
		mkdirSync(dirname(home), { recursive: true });
		mkdirSync(home, { mode: 0o700 });
		// What an agent notes is its own: it goes in no commit, unless the user takes this file away.
		writeFileSync(join(home, ".gitignore"), "*\n");
	}
	for (const f of own) copy(f, join(home, f), 0o600);
	return made;
}

/** A project may come from anyone, and a link in it could have the agent read, or add to, a file of the user's elsewhere. */
function keptHere(cwd: string, path: string): void {
	const at = landsAt(path);
	if (at === undefined || !inside(real(cwd), at)) throw new Error(`${path} is a link to outside this folder`);
}

export interface DefaultAgent {
	/** Its own folder. */
	home: string;
	/** Its SOUL.md, unless there is none or it is empty. */
	soul?: string;
	/** Its memory.md, unless there is none: then it keeps no notes. */
	memory?: Memory;
}

/** The default agent of `cwd`, from its files; undefined when the folder has none. */
export function defaultAgent(cwd: string): DefaultAgent | undefined {
	const home = defaultHome(cwd);
	if (!existsSync(home)) return undefined;
	const [soulPath, memoryPath] = [join(home, SOUL_FILE), join(home, MEMORY_FILE)];
	for (const p of [soulPath, memoryPath]) keptHere(cwd, p);
	const soul = existsSync(soulPath) ? readFileSync(soulPath, "utf8").trim() : "";
	const memory = existsSync(memoryPath) ? memoryIn(home) : undefined;
	return { home, ...(soul ? { soul } : {}), ...(memory ? { memory } : {}) };
}

/**
 * What the session's agent has in its system prompt: what it is as the folder's default agent and,
 * while it coordinates a swarm, what it is as that swarm's @coordinator.
 */
export function selfSections(
	self: DefaultAgent | undefined,
	coordinator?: { soul?: Soul; memory?: Memory },
): { soul?: string; memory?: string } {
	const souls: string[] = [];
	if (self?.soul)
		souls.push(
			`This is your SOUL.md, at ${join(self.home, SOUL_FILE)}. You are the default agent of this folder: what the user types without naming an agent is for you. This file is yours alone: no other agent reads it.\n\n${self.soul}`,
		);
	if (coordinator?.soul) {
		if (souls.length)
			souls.push("A swarm runs now, and you are its @coordinator as well. While it runs, this comes first.");
		souls.push(soulSection(coordinator.soul));
	}
	const memories: string[] = [];
	if (self?.memory) memories.push(memorySection(self.memory, "sessions in this folder"));
	if (coordinator?.memory && (coordinator.memory.text || !memories.length)) {
		if (memories.length) memories.push("You have notes from coordinating swarms, in any project, as well.");
		memories.push(memorySection(coordinator.memory));
	}
	return {
		...(souls.length ? { soul: souls.join("\n\n") } : {}),
		...(memories.length ? { memory: memories.join("\n\n") } : {}),
	};
}

/** The default agent in a session of the user's. */
export function folderAgent(pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">) {
	let self: DefaultAgent | undefined;
	return {
		/** The user has opened Pi in a folder: copy what it lacks, and read who its default agent is. */
		start(ctx: ExtensionContext): void {
			self = undefined;
			// What a folder tells its agents counts only where the user trusts it, as with Pi's own settings in it.
			if (!ctx.isProjectTrusted()) return;
			const warn = (what: string, err: unknown) =>
				ctx.hasUI && ctx.ui.notify(`${what}: ${(err as Error).message}`, "warning");
			try {
				// `pi -p` runs in a folder and is not opened in it: a script leaves no files behind.
				const made = ctx.hasUI ? copyTemplate(ctx.cwd) : [];
				if (made.length)
					ctx.ui.notify(`Copied the default agent's template to this folder: ${made.join(", ")}`, "info");
			} catch (err) {
				warn("Could not copy the default agent's template to this folder", err);
			}
			try {
				self = defaultAgent(ctx.cwd);
			} catch (err) {
				warn("This folder's default agent has no SOUL.md and memory.md in this session", err);
			}
			if (self?.memory) pi.setActiveTools([...new Set([...pi.getActiveTools(), "remember"])]);
		},
		/** Its own folder, if it has one. */
		home: (): string | undefined => self?.home,
		sections: (coordinator?: { soul?: Soul; memory?: Memory }) => selfSections(self, coordinator),
		/** Keep a note: in the folder's memory.md or, where there is none, in the coordinator's. */
		remember: (note: string): string => (self?.memory ? rememberIn(self.home, note) : remember("coordinator", note)),
	};
}
