// The question that only the user answers when an agent introduces one on a computer that they have not
// accepted (controller/introductions.ts keeps it until then): whether they accept that computer. It shows
// whose computer it is, by its key, and what accepting it means, in Pi's own dialogs, like the question
// about a new agent for the run (suggest.ts).
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Acceptance, ComputerAsk } from "../controller/introductions.ts";
import { shellPath } from "../paths.ts";
import { plainText } from "../suggestion.ts";

/** The most of the post that the question shows: it is there to say why, and the whole of it is on the board. */
const WORDS_MAX = 600;

/** Who introduces whom, in one line. */
const headline = ({ by, on, agent }: ComputerAsk) =>
	`@${by}${on ? `, on ${on},` : ""} introduces ${agent}, an agent on a computer that you have not accepted.`;

/** How the two computers would connect. */
const wayOf = ({ addr, listens }: ComputerAsk): string =>
	addr
		? "- this computer connects to that address, and stays connected while Pi is open;"
		: listens
			? "- that computer connects to this one, since it gives no address of its own;"
			: "- one of the two has to listen first: that one gives no address, and yours has no listen= in the file;";

/**
 * The question, the title of a dialog. What swarmfs knows comes first and the agent's words last, so that
 * nothing written in them can pass for the rest.
 */
export function computerText(ask: ComputerAsk, sys = ask.sys): string {
	const words = plainText(ask.text).trim();
	return [
		`${headline(ask)} Accept that computer?`,
		"",
		`Its key: ${ask.pubkey}`,
		`Its address: ${ask.addr ?? "it gives none"}`,
		`${ask.agent} signed both, so @${ask.by} cannot have changed them. If you are not sure whose computer it is, ask its user: their /swarm hosts shows the same key.`,
		"",
		`If you accept it, it is added to ${shellPath(ask.file)} as ${sys}, and:`,
		wayOf(ask),
		"- your agents, in every run, can write to the agents that it offers you, and be answered;",
		"- it can use nothing of yours: it is offered no agent of this computer.",
		"Its user has to accept this computer too, before anything connects.",
		"",
		`What @${ask.by} wrote:`,
		words.length > WORDS_MAX ? `${words.slice(0, WORDS_MAX)}…` : words,
	].join("\n");
}

type Answer = "accept" | "name" | "later" | "no" | "why" | "off";

/** What the user may answer, in the order shown: as in suggest.ts, neither Enter alone nor one key before it accepts. */
export function computerChoices(ask: ComputerAsk, sys = ask.sys): [Answer, string][] {
	return [
		["later", "Decide later  · /swarm suggestions shows this again"],
		["name", `Call it something other than ${sys}`],
		["accept", `Accept it, as ${sys}  · adds it to ${shellPath(ask.file)}`],
		["no", `No  · @${ask.by} is told`],
		["why", `No, and tell @${ask.by} why`],
		["off", "No, and take no more suggestions in this run"],
	];
}

/**
 * Ask the user, and let them give the computer another name. Undefined when they put it off, or when
 * `signal` took the question away because the run is ending.
 */
export async function askComputer(
	ui: Pick<ExtensionUIContext, "select" | "input" | "notify">,
	ask: ComputerAsk,
	signal: AbortSignal,
): Promise<Acceptance | undefined> {
	let { sys } = ask;
	for (;;) {
		const choices = computerChoices(ask, sys);
		const labels = choices.map(([, label]) => label);
		const chosen = await ui.select(computerText(ask, sys), labels, { signal, blockedKind: "permission" });
		const answer = signal.aborted ? undefined : choices.find(([, label]) => label === chosen)?.[0];
		if (answer === "accept") return { accept: true, sys };
		if (answer === "no") return { accept: false };
		if (answer === "off") return { accept: false, noMore: true };
		// Escape in either of these goes back to the question.
		if (answer === "name") {
			const name = (await ui.input("What do you call that computer?", sys, { signal }))?.trim();
			const wrong = name ? ask.wrong(name) : undefined;
			if (wrong) ui.notify(`Not ${JSON.stringify(name)}: ${wrong}.`, "warning");
			else if (name) sys = name;
		} else if (answer === "why") {
			const reason = await ui.input(`Why not? @${ask.by} reads it`, "I do not know whose computer that is", { signal });
			if (reason !== undefined) return { accept: false, reason: reason.trim() };
		} else return undefined;
	}
}

/** For a question that does not open by itself now, since the user is typing. */
export const computerLater = (ask: ComputerAsk): string =>
	`${headline(ask)} /swarm suggestions shows it, for you to decide.`;
