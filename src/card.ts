// An AgentCard as an ndb entry, the form the swarm's files and the host's registry keep it in.
//
//	agent=graficos name=graficos version=0.1 pubkey=3bf0c63f…
//		description="Draws bar charts from CSV tables"
//		inputmode=text/csv inputmode=text/plain outputmode=image/png streaming=yes
//		addr=unix!/tmp/swarmfs-x/swarm tenant=graficos binding=9P2000 protocol=1.0
//		skill=bars name="Bar chart" description="..." tag=csv example="..." inputmode=text/csv outputmode=image/png
//
// One entry per agent, keyed by `agent=` (its AgentId). Lines with `addr=` are its interfaces and
// lines with `skill=` its skills, one line each: ndb answers a query by the line that matched
// (closer binding), so `ndbquery skill bars outputmode` gives that skill's output and
// `ndbquery inputmode text/csv agent` names every agent that takes CSV. Lists are repeated pairs
// (inputmode=a inputmode=b), which ndb can search, never a quoted list. A2A's name, which may
// differ from the id, is `name=` on the agent's line, with `pubkey=`, the key it signs its posts with
// (not an A2A field); the other lines carry the agent's own fields.
// In memory an interface's url is a URL, as A2A JSON has it; the ndb entry keeps the dial string.
import {
	A2A_VERSION,
	type AgentCard,
	type AgentId,
	type AgentInterface,
	type AgentSkill,
	checkAgentId,
	dialToUrl,
	urlToDial,
} from "./a2a.ts";
import { cleanText } from "./identity.ts";
import { type Entry, formatEntry, type Pair } from "./ndb.ts";

/** The binding of the swarm's own interface: 9P2000 to the agent's tree. */
export const NINEP_BINDING = "9P2000";

const p = (attr: string, val: string): Pair => ({ attr, val });
const many = (attr: string, vals: readonly string[] | undefined) => (vals ?? []).map((v) => p(attr, v));
const yes = (b: boolean | undefined) => (b ? "yes" : "no");

/** Text made fit for an ndb value: one line, double quotes turned into single ones. */
export function ndbText(s: string): string {
	return s.replace(/\s+/g, " ").replace(/"/g, "'").trim();
}

/** The card as an ndb entry. Values must already fit ndb (see ndbText): formatEntry refuses the rest. */
export function cardToNdb(id: AgentId, card: AgentCard): Entry {
	const caps = card.capabilities;
	const entry: Entry = [
		[
			p("agent", checkAgentId(id)),
			p("name", card.name),
			p("version", card.version),
			...(card.pubkey ? [p("pubkey", card.pubkey)] : []),
		],
		[p("description", card.description)],
		[
			...many("inputmode", card.defaultInputModes),
			...many("outputmode", card.defaultOutputModes),
			p("streaming", yes(caps.streaming)),
			...(caps.pushNotifications !== undefined ? [p("pushnotifications", yes(caps.pushNotifications))] : []),
			...(caps.extendedAgentCard !== undefined ? [p("extendedcard", yes(caps.extendedAgentCard))] : []),
		],
	];
	if (card.provider) entry.push([p("provider", card.provider.organization), p("providerurl", card.provider.url)]);
	const links = [
		...(card.documentationUrl ? [p("documentation", card.documentationUrl)] : []),
		...(card.iconUrl ? [p("icon", card.iconUrl)] : []),
	];
	if (links.length) entry.push(links);
	for (const i of card.supportedInterfaces)
		entry.push([
			p("addr", urlToDial(i.url)),
			...(i.tenant ? [p("tenant", i.tenant)] : []),
			p("binding", i.protocolBinding),
			p("protocol", i.protocolVersion),
		]);
	for (const s of card.skills)
		entry.push([
			p("skill", s.id),
			p("name", s.name),
			p("description", s.description),
			...many("tag", s.tags),
			...many("example", s.examples),
			...many("inputmode", s.inputModes),
			...many("outputmode", s.outputModes),
		]);
	return entry;
}

/** The card as the text of a `card` file. */
export const cardText = (id: AgentId, card: AgentCard): string => formatEntry(cardToNdb(id, card));

const lineValue = (line: Pair[], attr: string) => line.find((q) => q.attr === attr)?.val;
const lineValues = (line: Pair[], attr: string) => line.filter((q) => q.attr === attr).map((q) => q.val);
const flag = (v: string | undefined) => (v === undefined ? undefined : v === "yes" || v === "true");

/** The card an ndb entry holds, as cardToNdb writes it. An entry without `agent=` is refused. */
export function cardFromNdb(entry: Entry): { id: AgentId; card: AgentCard } {
	const own = entry.filter((l) => !l.some((q) => q.attr === "skill" || q.attr === "addr"));
	const pairs = own.flat();
	const one = (attr: string) => pairs.find((q) => q.attr === attr)?.val;
	const all = (attr: string) => pairs.filter((q) => q.attr === attr).map((q) => q.val);
	const agent = one("agent");
	if (agent === undefined) throw new Error("An agent's ndb entry needs agent=");
	const id = checkAgentId(agent);
	const supportedInterfaces: AgentInterface[] = entry
		.filter((l) => l.some((q) => q.attr === "addr") && !l.some((q) => q.attr === "skill"))
		.map((l) => {
			const tenant = lineValue(l, "tenant");
			return {
				url: dialToUrl(lineValue(l, "addr") ?? ""),
				protocolBinding: lineValue(l, "binding") ?? NINEP_BINDING,
				protocolVersion: lineValue(l, "protocol") ?? A2A_VERSION,
				...(tenant ? { tenant } : {}),
			};
		});
	const skills: AgentSkill[] = entry
		.filter((l) => l.some((q) => q.attr === "skill"))
		.map((l) => {
			const skill: AgentSkill = {
				id: lineValue(l, "skill") ?? "",
				name: lineValue(l, "name") ?? lineValue(l, "skill") ?? "",
				description: lineValue(l, "description") ?? "",
				tags: lineValues(l, "tag"),
			};
			const examples = lineValues(l, "example");
			const inputModes = lineValues(l, "inputmode");
			const outputModes = lineValues(l, "outputmode");
			if (examples.length) skill.examples = examples;
			if (inputModes.length) skill.inputModes = inputModes;
			if (outputModes.length) skill.outputModes = outputModes;
			return skill;
		});
	const provider = one("provider");
	const documentationUrl = one("documentation");
	const iconUrl = one("icon");
	const pubkey = one("pubkey");
	const capabilities: AgentCard["capabilities"] = { streaming: flag(one("streaming")) ?? false };
	const push = flag(one("pushnotifications"));
	const extended = flag(one("extendedcard"));
	if (push !== undefined) capabilities.pushNotifications = push;
	if (extended !== undefined) capabilities.extendedAgentCard = extended;
	const card: AgentCard = {
		name: one("name") ?? id,
		description: one("description") ?? "",
		supportedInterfaces,
		version: one("version") ?? "",
		capabilities,
		defaultInputModes: all("inputmode"),
		defaultOutputModes: all("outputmode"),
		skills,
		...(provider ? { provider: { organization: provider, url: one("providerurl") ?? "" } } : {}),
		...(documentationUrl ? { documentationUrl } : {}),
		...(iconUrl ? { iconUrl } : {}),
		...(pubkey ? { pubkey } : {}),
	};
	return { id, card };
}

/** Text from someone else, fit for one value here: one line, no control characters, at most `max` characters. */
const oneLine = (text: string, max: number): string => cleanText(ndbText(cleanText(text)).slice(0, max));

/**
 * A card's entry as it goes from one computer to another: with no more text than a card needs, each value
 * on one clean line, and without the addresses it has where it comes from.
 */
export const travelling = (entry: Entry): Entry =>
	entry
		.filter((l) => l.some((q) => q.attr === "skill") || !l.some((q) => q.attr === "addr"))
		.slice(0, 40)
		.map((l) => l.slice(0, 40).map(({ attr, val }) => ({ attr, val: oneLine(val, 500) })));

/** Text cut to `max` characters for a card, on one line. */
const clip = (s: string, max: number) => {
	const t = ndbText(s);
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * The skill of writing the team's specs: a member refuses a badly specified request and recommends
 * that whoever asked have an agent with this skill adjust it. A capability on a card, not a rank: the
 * coordinator's card has it because the coordinator writes the briefs, and a persistent card in the
 * registry can give it to another agent or leave it out.
 */
export const SPEC_SKILL = "spec";

const specSkill: AgentSkill = {
	id: SPEC_SKILL,
	name: SPEC_SKILL,
	description:
		"Writes the team's specs: turns a request into one a member can do without guessing (the goal, the inputs, what must hold, and how to tell it is done), and adjusts a request a member refused.",
	tags: ["swarmfs", SPEC_SKILL],
	inputModes: ["text/plain"],
	outputModes: ["text/plain"],
};

/** Whether a card lists the skill of writing specs. */
export const writesSpecs = (card: AgentCard | undefined): boolean =>
	Boolean(card?.skills.some((s) => s.id === SPEC_SKILL));

/** What the card says the agent is, by its role. */
const whatIs = (role: string): string =>
	role === "session" ? "The agent of the user's own Pi session" : `The ${role} of a swarmfs team`;

/**
 * The card of a swarm member: its role as a skill, described by its brief, and for the coordinator
 * the skill of writing specs too. `addr` is the dial string of the swarm's 9P server; the member's
 * own tree is reached with its id as attach name.
 */
export function memberCard(
	m: { id: AgentId; role: string; brief: string },
	opts: { version: string; addr?: string },
): AgentCard {
	const brief = clip(m.brief, 500);
	return {
		name: m.id,
		description: clip(`${whatIs(m.role)}: ${m.brief}`, 500),
		supportedInterfaces: opts.addr
			? [{ url: dialToUrl(opts.addr), protocolBinding: NINEP_BINDING, protocolVersion: A2A_VERSION, tenant: m.id }]
			: [],
		version: opts.version,
		capabilities: { streaming: false },
		defaultInputModes: ["text/plain"],
		defaultOutputModes: ["text/plain"],
		skills: [
			{
				id: m.role,
				name: m.role,
				description: brief,
				tags: ["swarmfs", m.role],
				inputModes: ["text/plain"],
				outputModes: ["text/plain"],
			},
			...(m.role === "coordinator" ? [specSkill] : []),
		],
	};
}
