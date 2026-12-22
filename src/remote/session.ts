// What a Pi session of the user's does about other computers (service.ts): it keeps the connections
// while it is open, tells the user when one comes or goes, and answers /swarm hosts. A member's
// session has none of this, nor has Pi without a screen (`pi -p`).
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { BoardEntry } from "../types.ts";
import { Remote } from "./service.ts";

const ENTRY = "swarm-hosts";

/** The part of the extension that is about other computers. `userPost` shows the user a post to them. */
export function otherComputers(
	pi: Pick<ExtensionAPI, "appendEntry" | "registerEntryRenderer">,
	userPost: (entry: BoardEntry) => void,
) {
	let remote: Remote | undefined;
	let ui: ExtensionContext["ui"] | undefined;
	pi.registerEntryRenderer<{ path: string; text: string }>(ENTRY, (entry, _options, theme) => ({
		render(width: number) {
			const d = entry.data;
			if (!d) return [];
			const lines = d.text.replaceAll("\t", "    ").split("\n");
			return [
				theme.fg("accent", theme.bold(`other computers · ${d.path}`)),
				...lines.flatMap((l) => (l ? wrapTextWithAnsi(l, Math.max(1, width)) : [""])),
			];
		},
		invalidate() {},
	}));
	const start = async (ctx: ExtensionContext): Promise<void> => {
		if (!ctx.hasUI) return;
		ui = ctx.ui;
		remote ??= new Remote({ notify: (text, level) => ui?.notify(`swarm hosts: ${text}`, level), userPost });
		await remote.start();
	};
	return {
		/** The session has started: take on the connections, if the user accepts any computer. */
		start,
		/** It ends: close them. */
		async stop(): Promise<void> {
			const r = remote;
			remote = undefined;
			ui = undefined;
			await r?.stop();
		},
		/** /swarm hosts. A hosts file written since the session started is followed from here on. */
		async show(ctx: ExtensionContext): Promise<void> {
			try {
				await start(ctx);
				const r = remote ?? new Remote();
				pi.appendEntry(ENTRY, { path: r.path, text: r.text() });
			} catch (err) {
				ctx.ui.notify(`Could not tell how this computer stands with others: ${(err as Error).message}`, "warning");
			}
		},
	};
}
