// What a member's commands printed, against what it says of them. A command that prints nothing and ends
// well tells a model nothing, and small ones fill that in: one called the program's functions by itself,
// saw the right answers, and signed off that the command had printed them, almost every time that it was
// asked to check that program. So a result that names a command which printed nothing when its author last
// ran it is refused, with that. Only once for each command, since to print nothing may be right.
import { verdictOf } from "./board/review.ts";
import { parseBash } from "./guard.ts";

/** What Pi says of a call that printed nothing, and at the end of one that failed. */
const NO_OUTPUT = "(no output)";
const FAILED = /\s*Command exited with code \d+$/;

/** Commands that never print when they work. */
const MUTE = new Set("cd chmod cp export ln mkdir mv rm rmdir set sleep source touch true unset".split(" "));

/** Programs, and what scripts are called, that say only what is wrong or what they found: silence is good. */
const NEWS =
	/^(?:\[|--check|build|check|cmp|compile|diff|eslint|find|fmt|gcc|git|grep|javac|lint|ls|py_compile|rg|rustc|sed|shellcheck|test|tsc|typecheck|vet)$/;

/** What may come before a command: variables, and programs that run another. */
const BEFORE = /^(?:(?:\w+=\S*|env|nohup|time|timeout(?: -\S+| \d\S*)+) )+/;

/** A command, or a line of text, however it is quoted and spaced. */
const plain = (text: string): string =>
	text
		.replace(/["'`]+/g, "")
		.replace(/[^\S\n]+/g, " ")
		.trim();

/**
 * The commands of a bash call that can print, each with whether to hear nothing from it says something, and
 * how the lines begin that the call's own `echo`s print.
 */
function read(call: string): { commands: { command: string; tells: boolean }[]; echoes: string[] } {
	const commands: { command: string; tells: boolean }[] = [];
	const echoes: string[] = [];
	for (const { words, writes, shell } of parseBash(call)) {
		const all = words.map((w) => w.text);
		if (all[0] === "echo") echoes.push(all.slice(1).join(" ").split("$")[0]!);
		else if (all.length && !MUTE.has(all[0]!)) {
			// In a pipe or a subshell, or into a file, what it prints may go elsewhere.
			const shown = !shell.length && !writes.length && !words.some((w) => w.dynamic);
			commands.push({
				command: plain(all.join(" ")).replace(BEFORE, ""),
				tells: shown && !all.some((w) => NEWS.test(w)),
			});
		}
	}
	return { commands, echoes };
}

/** Whether a call printed anything but what its own `echo`s did, such as "exit code: 0". */
function printedMore(output: string, echoes: string[]): boolean {
	const lines = output.split("\n");
	for (const said of echoes) {
		const at = said.trim() ? lines.findIndex((l) => l.startsWith(said)) : -1;
		if (at >= 0) lines.splice(at, 1);
	}
	return lines.some((l) => l.trim());
}

/** Follows what the commands of a member print, for the results that it posts. A verifier has made none of the work. */
export function commandsPrinted(verifier = false) {
	/** Of each command that ran: that it printed nothing the last time, or that its author was told so, or neither. */
	const last = new Map<string, "silent" | "told" | "fine">();
	return {
		/** A bash call ended, with this output. */
		ended(call: string, output: string): void {
			const { commands, echoes } = read(call);
			const own = output.trim().replace(FAILED, "");
			const more = own !== NO_OUTPUT && printedMore(own, echoes);
			// When one of several failed, nobody can tell whether the others ran.
			if (!more && commands.length > 1 && FAILED.test(output.trim())) return;
			// Nor which of several printed something.
			for (const { command, tells } of commands)
				if (more) last.set(command, "fine");
				else if (tells && last.get(command) !== "told") last.set(command, "silent");
		},
		/** Throws for a result that names commands which printed nothing, unless its author was told so of each. */
		check({ kind, review, text }: { kind?: string; review?: string; text: string }): void {
			if (kind !== "result" || verdictOf(review)?.good === false || !last.size) return;
			// Of two that begin alike, the text means the longer one, and one with more to it is another command.
			// One word alone is too common to be meant.
			const known = [...last.keys()].filter((c) => c.includes(" ")).sort((a, b) => b.length - a.length);
			const any = known.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
			const named = plain(text).matchAll(new RegExp(`(?<![\\w./-])(?:${any})(?!\\w|[./-]\\w| [-./\\d])`, "g"));
			const silent = [...new Set([...named].map(([c]) => c))].filter((c) => last.get(c) === "silent");
			if (!silent.length) return;
			for (const c of silent) last.set(c, "told");
			const [it, has] = silent.length === 1 ? ["it", "it has"] : ["them", "they have"];
			// Told only to report it, a small model still went on to fix it.
			const tell = "post a result with review fault to whoever made it, with the command and what it has to print";
			const what = verifier ? `${tell}, and leave the fix to them` : `if it is yours, fix it, and otherwise ${tell}`;
			throw new Error(
				`Post not sent: ${silent.map((c) => `\`${c}\``).join(" and ")} printed nothing when you last ran ${it}. If ${has} to print something, the work fails there, whatever a check of your own printed: ${what}. If it is right that nothing is printed, post this again.`,
			);
		},
	};
}
