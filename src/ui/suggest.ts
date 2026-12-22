// The question only the user answers: whether an agent joins the run that is going
// (controller/suggestions.ts keeps it until then). It shows who suggests the agent, why, and all of the
// brief it would get, in Pi's own dialogs, so it is the same in a terminal and over RPC.
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { AgentAsk, Decision, Suggestion } from "../suggestion.ts";
import { workspaceLabel } from "./plan.ts";

/** The agent that suggests it, or undefined when the user asks for it themselves. */
const suggester = (ask: AgentAsk) => (ask.by === "user" ? undefined : ask.by);

/** Who suggests whom, in one line. */
const headline = (ask: AgentAsk) =>
	`@${suggester(ask)} suggests a new agent for this run, @${ask.member.id} (${ask.member.role}).`;

/**
 * The question, the title of a dialog. What swarmfs knows comes first and the agent's words last, so
 * that nothing written in a reason or a brief can pass for the rest.
 */
export function askText(ask: AgentAsk, brief = ask.member.brief): string {
	const { id, role } = ask.member;
	return [
		suggester(ask) ? `${headline(ask)} Add it?` : `Add @${id} (${role}) to this run?`,
		"",
		ask.known
			? `This host knows @${id}: it keeps its SOUL.md and memory.md from earlier runs.`
			: `@${id} is a new agent on this host.`,
		`Workspace: ${workspaceLabel(ask.member)}`,
		...(ask.minutesLeft === undefined ? [] : [`About ${ask.minutesLeft} minutes of the run are left.`]),
		"",
		...(ask.why ? [`Why: ${ask.why}`, ""] : []),
		brief === ask.member.brief ? "Its brief:" : "Its brief, as you edited it:",
		brief,
	].join("\n");
}

type Answer = "add" | "edit" | "later" | "no" | "why" | "off";

/** What the user may answer, in the order shown. Pi has the first one selected. */
export function askChoices(ask: AgentAsk): [Answer, string][] {
	const { id, workspace } = ask.member;
	const place = { worktree: "a worktree", readonly: "a checkout", folder: "a folder" }[workspace.kind as string];
	const add: [Answer, string] = [
		"add",
		`Add @${id}  · starts a Pi member (pi --mode rpc)${place ? `, creates ${place}` : ""}${ask.known ? "" : ", makes a new agent"}`,
	];
	const edit: [Answer, string] = ["edit", "Edit its brief"];
	if (!ask.by) return [add, edit, ["later", "Cancel"]];
	const by = suggester(ask);
	// This question opens by itself, perhaps just as the user starts to type, and in Pi's lists j and k
	// move and Enter picks: so neither Enter alone nor one key before it adds an agent.
	return [
		["later", "Decide later  · /swarm suggestions shows this again"],
		edit,
		add,
		["no", "No"],
		...(by
			? ([
					["why", `No, and tell @${by} why`],
					["off", "No, and take no more suggestions in this run"],
				] as [Answer, string][])
			: []),
	];
}

/**
 * Ask the user, and let them edit the brief as often as they like. Undefined when they put it off, or
 * when `signal` took the question away because the run is ending.
 */
export async function askUser(
	ui: Pick<ExtensionUIContext, "select" | "input" | "editor">,
	ask: AgentAsk,
	signal: AbortSignal,
): Promise<Decision | undefined> {
	const choices = askChoices(ask);
	let brief = ask.member.brief;
	for (;;) {
		const labels = choices.map(([, label]) => label);
		const chosen = await ui.select(askText(ask, brief), labels, { signal, blockedKind: "permission" });
		const answer = signal.aborted ? undefined : choices.find(([, label]) => label === chosen)?.[0];
		if (answer === "add") return { add: true, ...(brief === ask.member.brief ? {} : { brief }) };
		if (answer === "no") return { add: false };
		if (answer === "off") return { add: false, noMore: true };
		if (answer === "edit") {
			brief = (await ui.editor(`Brief for @${ask.member.id}`, brief))?.trim() || brief;
		} else if (answer === "why") {
			const reason = await ui.input(`Why not? @${ask.by} reads it`, "the README says enough", { signal });
			// Escape goes back to the question.
			if (reason !== undefined) return { add: false, reason: reason.trim() };
		} else return undefined;
	}
}

/** For a question that does not open by itself now, since the user is typing. */
export const askLater = (ask: AgentAsk): string => `${headline(ask)} /swarm suggestions shows it, for you to decide.`;

export const ADD_USAGE =
	"Usage: /swarm add-agent <id> <worker|verifier> <brief>, such as /swarm add-agent docs worker Write README.md. You see it once more, and can edit the brief, before it starts.";

/** What /swarm add-agent was given, or undefined when something is missing. */
export function addArgs(text: string): Suggestion | undefined {
	const m = /^@?(\S+)\s+(worker|verifier)\s+(\S[\s\S]*)$/.exec(text.trim());
	return m ? { id: m[1]!, role: m[2] as Suggestion["role"], brief: m[3]!, why: "" } : undefined;
}

/** Whether the run's agents may suggest new ones, for /swarm suggestions. */
export function suggestionsText(s: { on: boolean; most: number; left: number }): string {
	const own = "/swarm add-agent adds one yourself.";
	if (!s.most) return `The agents of this run may not suggest new ones: the setting suggestAgents is 0. ${own}`;
	if (!s.on) return `The agents of this run may not suggest new ones. /swarm suggestions on lets them, and ${own}`;
	return `No new agent is suggested now. The agents of this run may suggest ${s.left} more, and each joins only if you say yes. /swarm suggestions off stops that, and ${own}`;
}
