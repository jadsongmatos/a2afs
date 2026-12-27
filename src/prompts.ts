// The SWARM.md prompt layer, the run's script: templated sections that make up each member's
// prompt, the wakes, keep-going, time-warning and final messages, and the board tools' descriptions.
// What each role is for is not here but in the agent's SOUL.md (home.ts).
// Format and lookup order: docs/swarm-md.md.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BUNDLED_SWARM_MD = join(dirname(fileURLToPath(import.meta.url)), "prompts", "SWARM.md");
/**
 * SWARM.md files that win over the project's, separated by the path delimiter and laid over each
 * other in order (e.g. to compare prompt variants, or prompts plus a tool-description file).
 */
export const SWARM_MD_ENV = "SWARMFS_MD";

export const SECTIONS = [
	"team",
	"no coordinator",
	"session",
	"board",
	"wake",
	"wake: coordinator",
	"wake: session",
	"keep-going",
	"time-warning",
	"final",
] as const;
export type Section = (typeof SECTIONS)[number];
/**
 * A section's variant for a folder that is not in a git repository, where members work in
 * subfolders of their own and there is no team branch: `## team (no git)` replaces `## team` there.
 */
export const NO_GIT = " (no git)";
export const TOOLS = ["post_message", "read_board", "swarm_wait", "whois"] as const;
export type BoardTool = (typeof TOOLS)[number];

/** Placeholders a section may use. Anything else in `{{…}}` is an error, so typos fail early. */
export const PLACEHOLDERS = [
	"id",
	"role",
	"n",
	"others",
	"goal",
	"request",
	"brief",
	"workspace",
	"branch",
	"own_branch",
	"example",
	"coordinator",
	"session",
	"verifier",
	"workers",
	"minutes",
	"finish",
	"finish_now",
	"specs",
] as const;
export type Vars = Partial<Record<(typeof PLACEHOLDERS)[number], string | number>>;

export interface ToolText {
	description: string;
	snippet?: string;
	guidelines?: string[];
}

export interface SwarmPrompts {
	sections: Partial<Record<Section | `${Section}${typeof NO_GIT}`, string>>;
	tools: Partial<Record<BoardTool, ToolText>>;
	/** Files merged over the bundled default, in order. */
	sources: string[];
	/** Short hash of the merged prompts, to label results. */
	hash: string;
}

/** Split a SWARM.md into `## name` sections; tool sections may hold `### snippet` and `### guidelines`. */
export function parseSwarmMd(text: string, source = "SWARM.md"): Pick<SwarmPrompts, "sections" | "tools"> {
	const sections: SwarmPrompts["sections"] = {};
	const tools: SwarmPrompts["tools"] = {};
	const parts = text.replace(/\r\n/g, "\n").split(/^## +/m).slice(1);
	for (const part of parts) {
		const nl = part.indexOf("\n");
		const name = (nl < 0 ? part : part.slice(0, nl)).trim().toLowerCase();
		const body = (nl < 0 ? "" : part.slice(nl + 1)).trim();
		if (name.startsWith("tool:")) {
			const tool = name.slice(5).trim() as BoardTool;
			if (!TOOLS.includes(tool))
				throw new Error(`${source}: unknown tool section "${name}" (tools: ${TOOLS.join(", ")})`);
			const [description = "", ...subs] = body.split(/^### +/m);
			const t: ToolText = { description: description.trim() };
			for (const sub of subs) {
				const i = sub.indexOf("\n");
				const key = (i < 0 ? sub : sub.slice(0, i)).trim().toLowerCase();
				const value = (i < 0 ? "" : sub.slice(i + 1)).trim();
				if (key === "snippet") t.snippet = value;
				else if (key === "guidelines")
					t.guidelines = value
						.split("\n")
						.map((l) => l.replace(/^\s*[-*]\s*/, "").trim())
						.filter(Boolean);
				else throw new Error(`${source}: unknown subsection "### ${key}" in ${name} (snippet, guidelines)`);
			}
			if (!t.description) throw new Error(`${source}: ${name} needs a description`);
			tools[tool] = t;
		} else if ((SECTIONS as readonly string[]).includes(name.replace(NO_GIT, ""))) {
			sections[name as Section] = body;
		} else if (name.startsWith("role:")) {
			throw new Error(
				`${source}: "## ${name}" is no longer a SWARM.md section. What a role is for is now its default SOUL.md (src/souls/<role>.md), and an agent's own SOUL.md, in ~/.pi/agent/agents/<id>/, replaces it. Move the duty there, and what the run needs from that role into ## team.`,
			);
		} else {
			throw new Error(`${source}: unknown section "## ${name}" (sections: ${SECTIONS.join(", ")}, tool: <name>)`);
		}
	}
	for (const [name, body] of Object.entries(sections)) checkPlaceholders(body ?? "", `${source} ## ${name}`);
	return { sections, tools };
}

function checkPlaceholders(body: string, where: string): void {
	for (const m of body.matchAll(/\{\{\s*([\w-]+)\s*\}\}/g)) {
		if (!(PLACEHOLDERS as readonly string[]).includes(m[1]!))
			throw new Error(`${where}: unknown placeholder {{${m[1]}}} (known: ${PLACEHOLDERS.join(", ")})`);
	}
}

/** The repository root above `cwd` (the nearest directory with `.git`), or `cwd` outside git. */
export function projectRoot(cwd: string): string {
	for (let d = resolve(cwd); ; d = dirname(d)) {
		if (existsSync(join(d, ".git"))) return d;
		if (dirname(d) === d) return resolve(cwd);
	}
}

/**
 * The SWARM.md files laid over the bundled one: $SWARMFS_MD, else the repository root's
 * .pi/SWARM.md, else its SWARM.md. Outside git, the same files in `cwd`.
 */
export function projectSwarmMd(cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const fromEnv = env[SWARM_MD_ENV];
	if (fromEnv) return fromEnv.split(delimiter).filter(Boolean);
	const root = projectRoot(cwd);
	const found = [join(root, ".pi", "SWARM.md"), join(root, "SWARM.md")].find((f) => existsSync(f));
	return found ? [found] : [];
}

/**
 * The bundled sections with a project's sections laid over them. A section the project leaves out
 * keeps the default; a section it leaves empty is switched off.
 */
export function loadPrompts(cwd: string, env: NodeJS.ProcessEnv = process.env): SwarmPrompts {
	const files = [BUNDLED_SWARM_MD, ...projectSwarmMd(cwd, env)];
	const out: SwarmPrompts = { sections: {}, tools: {}, sources: [], hash: "" };
	const hash = createHash("sha256");
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		const parsed = parseSwarmMd(text, file);
		Object.assign(out.sections, parsed.sections);
		for (const [k, v] of Object.entries(parsed.tools))
			out.tools[k as BoardTool] = { ...out.tools[k as BoardTool], ...v };
		out.sources.push(file);
		hash.update(text);
	}
	out.hash = hash.digest("hex").slice(0, 8);
	return out;
}

/** A template with its values. A placeholder that is a paragraph by itself leaves none when its value is empty. */
export function render(template: string, vars: Vars): string {
	const said = template.replace(/^\{\{\s*([\w-]+)\s*\}\}\n\n/gm, (all, k: keyof Vars) => (vars[k] === "" ? "" : all));
	return said.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (_, k: keyof Vars) => {
		const v = vars[k];
		if (v === undefined) throw new Error(`SWARM.md: no value for {{${k}}} here`);
		return String(v);
	});
}

/** The prompts for a folder without git: each `(no git)` variant replaces its section. */
export function withoutGit(p: SwarmPrompts): SwarmPrompts {
	const sections = { ...p.sections };
	for (const name of SECTIONS) {
		const variant = p.sections[`${name}${NO_GIT}`];
		if (variant !== undefined) sections[name] = variant;
	}
	return { ...p, sections };
}

/** A rendered section, or undefined when it is switched off. */
export function section(p: SwarmPrompts, name: Section, vars: Vars): string | undefined {
	const body = p.sections[name];
	return body ? render(body, vars) : undefined;
}

/**
 * A member's appended system prompt: the team and board sections and, in a run that has none, the one
 * about the coordinator. Its soul comes in a section of its own.
 */
export function memberSystemPrompt(p: SwarmPrompts, vars: Vars, noCoordinator = false): string {
	const names: Section[] = ["team", ...(noCoordinator ? (["no coordinator"] as const) : []), "board"];
	return names.flatMap((name) => section(p, name, vars) || []).join("\n\n");
}
