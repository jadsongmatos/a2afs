// The user's side of the mailboxes, in a Pi session of theirs. What agents write to the user, on any
// board, is kept in the user's own mailbox (maildir.ts), so it is there when the run is over and in
// whichever session they open next. A session says in its footer how many messages are new; /swarm mail
// shows them. One that was shown here is no longer new once the user types something after it.
//
// It also draws what the user typed to an agent (typed.ts), which is in no model's context.
import { type FSWatcher, mkdirSync, watch, writeSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { mailboxOf } from "../home.ts";
import { shownText } from "../message.ts";
import { type BoardEntry, USER } from "../types.ts";
import { deliver, had, type Mail, take, waiting } from "./maildir.ts";

const STATUS = "swarm-mail";
const SHOWN = "swarm-mail";
const TYPED = "swarm-typed";
/** How many of the messages the user has seen /swarm mail shows when there is no new one. */
const LAST = 10;

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/**
 * Print an answer of the extension's own in Pi's print mode, where process.stdout goes to standard error:
 * only what the model says goes out there, and here no model runs.
 */
export async function print(text: string): Promise<void> {
	const bytes = Buffer.from(text);
	for (let at = 0; at < bytes.length; )
		try {
			at += writeSync(1, bytes, at);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EAGAIN") throw err;
			await new Promise((r) => setTimeout(r, 10));
		}
}

/** A message as the user reads it. */
function messageText({ message: m, bad, file }: Mail): string {
	if (!m) return `${basename(file)} is not shown, since ${bad}: it is in ${file}`;
	const when = new Date(m.ts).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
	return `@${m.from} [${m.kind}] · ${when}${m.folder ? ` · ${m.folder}` : ""}\n${shownText(m.text)}`;
}

export function userMail(pi: Pick<ExtensionAPI, "appendEntry" | "registerEntryRenderer">) {
	let ui: ExtensionContext["ui"] | undefined;
	let watcher: FSWatcher | undefined;
	/** The messages that this session showed and the user has typed nothing after. */
	const shown = new Set<string>();
	const fresh = () => waiting(USER).filter((m) => !shown.has(m.file));

	const draw = <T>(type: string, text: (d: T) => { title: string; body: string; note?: string }) =>
		pi.registerEntryRenderer<T>(type, (entry, _options, theme) => ({
			render(width: number) {
				if (!entry.data) return [];
				const { title, body, note } = text(entry.data);
				const wrap = (s: string) =>
					s.split("\n").flatMap((l) => (l ? wrapTextWithAnsi(l.replaceAll("\t", "    "), Math.max(1, width)) : [""]));
				return [
					...wrap(theme.fg("accent", theme.bold(title))),
					...wrap(body),
					...(note ? wrap(note).map((l) => theme.fg("muted", l)) : []),
				];
			},
			invalidate() {},
		}));
	draw<{ title: string; text: string }>(SHOWN, (d) => ({ title: d.title, body: d.text }));
	draw<{ to: string[]; text: string; note: string }>(TYPED, (d) => ({
		title: `you → ${d.to.map((id) => `@${id}`).join(", ")}`,
		body: d.text,
		note: d.note,
	}));

	const refresh = (): Mail[] => {
		const mail = fresh();
		ui?.setStatus(
			STATUS,
			mail.length ? ui.theme.fg("accent", `${count(mail.length, "new message")}: /swarm mail`) : undefined,
		);
		return mail;
	};
	const stop = () => {
		watcher?.close();
		watcher = undefined;
		ui = undefined;
		shown.clear();
	};

	return {
		/** The session has started: say what is new, and go on saying it. */
		start(ctx: ExtensionContext): void {
			stop();
			if (!ctx.hasUI) return;
			ui = ctx.ui;
			try {
				const box = join(mailboxOf(USER), "new");
				mkdirSync(box, { recursive: true, mode: 0o700 });
				watcher = watch(box, { persistent: false }, () => refresh());
				watcher.on("error", () => watcher?.close());
			} catch (err) {
				ui.notify(`Could not watch your mailbox: ${(err as Error).message}`, "warning");
			}
			const mail = refresh();
			if (!mail.length) return;
			const from = [...new Set(mail.flatMap((m) => (m.message ? [`@${m.message.from}`] : [])))];
			ui.notify(
				`${count(mail.length, "new message")} for you${from.length ? ` from ${from.join(", ")}` : ""}: /swarm mail shows ${mail.length === 1 ? "it" : "them"}.`,
				"info",
			);
		},
		stop,
		/** An agent has written to the user, and this session has shown it: keep it. */
		keep(entry: BoardEntry, folder?: string): void {
			if (["system", "monitor", USER].includes(entry.from)) return;
			try {
				shown.add(deliver(USER, { ...entry, ...(folder ? { folder } : {}) }));
			} catch (err) {
				ui?.notify(`A message from @${entry.from} is not in your mailbox: ${(err as Error).message}`, "warning");
			}
		},
		/** The user has typed something, so they have seen what this session showed them. */
		typed(): void {
			for (const file of shown) take({ file });
			shown.clear();
		},
		/** What the user typed to agents, and what became of it. */
		sent(to: string[], text: string, note: string): void {
			pi.appendEntry(TYPED, { to, text, note });
		},
		/** /swarm mail: the new messages, which are not new any more, or the last ones. */
		async show(ctx: ExtensionContext): Promise<void> {
			const mail = waiting(USER);
			const list = mail.length ? mail : had(USER, LAST);
			const title = mail.length
				? count(mail.length, "new message")
				: list.length
					? "No new message. The last ones"
					: "";
			const text = list.map(messageText).join("\n\n");
			if (ctx.mode === "print") await print(title ? `${title}:\n\n${text}\n` : "No messages.\n");
			else if (title) pi.appendEntry(SHOWN, { title, text });
			else ctx.ui.notify("No messages. What agents write to @user is kept here.", "info");
			for (const m of mail) take(m);
			shown.clear();
			refresh();
		},
	};
}
