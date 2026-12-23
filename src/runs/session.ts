// /swarm runs in a Pi session: the screen (../ui/runs.ts), and what it reads (watch.ts, finished.ts),
// which is followed only while the screen is open. A Pi without a screen says the same list once.
import { writeSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { agentDir, Registry } from "../registry.ts";
import type { RenderKit } from "../ui/format.ts";
import { plainKit } from "../ui/plain.ts";
import { type RunsNow, RunsView, runsText } from "../ui/runs.ts";
import { type FinishedRun, FinishedRuns, type Leftover, leftover } from "./finished.ts";
import { RunsWatch, TIMING, type Timing } from "./watch.ts";

const ENTRY = "swarm-runs";

/** All that the screen shows, kept as it is now until `close`. */
export class RunsFeed {
	private readonly watch: RunsWatch;
	private readonly past: FinishedRuns;
	private readonly changed: () => void;
	private readonly every: number;
	/** The first look at the finished runs, and all the looks until `close`. */
	private readonly first: Promise<void>;
	private readonly looks: Promise<void>;
	private opened: string | undefined;
	/** What the finished run that is open left, and the run as it was then. */
	private left: { of: FinishedRun; has: Leftover } | undefined;
	private closed = false;
	private wake: () => void = () => {};

	/** `changed` is called after each change and each second, and never before the constructor returns. */
	constructor(registry: Registry, project: string, changed: () => void, timing: Partial<Timing> = {}) {
		this.changed = changed;
		this.every = timing.look ?? TIMING.look;
		this.watch = new RunsWatch(registry, changed, timing);
		this.past = new FinishedRuns(project);
		this.first = this.look();
		this.looks = this.keepLooking();
	}

	now(): RunsNow {
		const { list, older, problem } = this.past;
		return {
			now: Date.now(),
			runs: this.watch.runs,
			computers: this.watch.computers,
			finished: list,
			older,
			problem,
			leftover: this.left?.has,
		};
	}

	/** Read more of one run, and of no other: its latest posts, and its tasks' briefs while it is up. */
	open(id: string | undefined): void {
		this.opened = id;
		this.left = undefined;
		this.watch.open(id);
		void this.readLeft().then((news) => {
			if (news) this.changed();
		});
	}

	/** When everything that is there has been read once, or has run out of time. */
	async ready(): Promise<void> {
		await Promise.all([this.watch.tried(), this.first]);
	}

	/** Settles once no connection is open and nothing is left waiting. */
	async close(): Promise<void> {
		this.closed = true;
		this.wake();
		await Promise.all([this.watch.close(), this.looks]);
	}

	private async keepLooking(): Promise<void> {
		await this.first;
		while (!this.closed) {
			// With no news too: how long things have taken goes on.
			this.changed();
			await new Promise<void>((res) => {
				const timer = setTimeout(res, this.every);
				this.wake = () => {
					clearTimeout(timer);
					res();
				};
			});
			if (!this.closed) await this.look();
		}
	}

	private async look(): Promise<void> {
		const up = this.watch.runs.filter((r) => r.endedAt === undefined).map((r) => r.id);
		await this.past.look(new Set(up));
		await this.readLeft();
	}

	/** Read what the finished run that is open left, unless that has been read. Whether it has now. */
	private async readLeft(): Promise<boolean> {
		const run = this.past.list.find((r) => r.id === this.opened);
		if (!run || this.left?.of === run) return false;
		const has = await leftover(run.dir);
		if (this.opened !== run.id) return false;
		this.left = { of: run, has };
		return true;
	}
}

/** Write to standard output itself: Pi sends what an extension prints to standard error. */
async function print(text: string): Promise<void> {
	const bytes = Buffer.from(text);
	for (let at = 0; at < bytes.length; ) {
		try {
			at += writeSync(1, bytes, at);
		} catch (err) {
			const { code } = err as NodeJS.ErrnoException;
			// Its reader has what it wants and has left, as `head` does.
			if (code === "EPIPE") return;
			// A pipe that is full now.
			if (code !== "EAGAIN") throw err;
			await new Promise((r) => setTimeout(r, 10));
		}
	}
}

/** The part of the extension that shows every run. `kitFor` gives a screen's colours and Markdown. */
export function allRuns(
	pi: Pick<ExtensionAPI, "appendEntry" | "registerEntryRenderer">,
	kitFor: (theme: Theme) => RenderKit,
) {
	let screen: { closed: Promise<void>; leave(): Promise<void>; ask(): void } | undefined;

	pi.registerEntryRenderer<{ text: string }>(ENTRY, (entry, _options, theme) => ({
		render(width: number) {
			const lines = entry.data?.text.split("\n") ?? [];
			return [
				theme.fg("accent", theme.bold("runs")),
				...lines.flatMap((l) => (l ? wrapTextWithAnsi(l, Math.max(1, width)) : [""])),
			];
		},
		invalidate() {},
	}));

	const registry = () => Registry.forAgentDir(agentDir());

	const listOnce = async (ctx: ExtensionContext): Promise<string> => {
		const feed = new RunsFeed(registry(), ctx.cwd, () => {});
		await feed.ready();
		const text = runsText(plainKit, feed.now());
		await feed.close();
		return text;
	};

	const openScreen = (ctx: ExtensionContext): Promise<void> => {
		let leave = async () => {};
		let ask = () => {};
		const closed = ctx.ui.custom<void>(
			(tui, theme, _keys, done) => {
				const draw = () => {
					view.update(feed.now());
					tui.requestRender();
				};
				const feed = new RunsFeed(registry(), ctx.cwd, draw);
				const view = new RunsView(feed.now(), process.pid);
				leave = () => {
					done();
					return feed.close();
				};
				ask = () => {
					view.asked = true;
					draw();
				};
				return {
					render: (width: number) => view.render(kitFor(theme), width, tui.terminal.rows),
					handleInput(data: string) {
						const action = view.handleInput(data);
						if (action?.type === "close") return void leave();
						if (action) feed.open(action.type === "open" ? action.id : undefined);
						draw();
					},
					invalidate() {},
					// Pi calls this however the screen goes away: nothing of it stays open.
					dispose: () => void feed.close(),
				};
			},
			{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } },
		);
		const gone = closed.finally(() => {
			if (screen === open) screen = undefined;
		});
		const open = { closed: gone.catch(() => {}), leave: () => leave(), ask: () => ask() };
		screen = open;
		return gone;
	};

	return {
		/** /swarm runs. */
		async show(ctx: ExtensionContext): Promise<void> {
			if (ctx.mode === "rpc" || ctx.mode === "json") pi.appendEntry(ENTRY, { text: await listOnce(ctx) });
			else if (!ctx.hasUI) await print(`${await listOnce(ctx)}\n`);
			else await openScreen(ctx);
		},
		/** Settles once the screen is not open. Meanwhile it says that a question waits for the user. */
		async left(): Promise<void> {
			while (screen) {
				screen.ask();
				await screen.closed;
			}
		},
		/** Whether the screen is open. */
		get open(): boolean {
			return screen !== undefined;
		},
		/** The session ends: close the screen and its connections. */
		async close(): Promise<void> {
			await screen?.leave();
		},
	};
}
