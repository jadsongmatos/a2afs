// /swarm runs: the runs that are up on this host, by project, the agents of other computers and the
// finished runs of this project in one list, and one run up close. It is for reading: none of its
// keys acts on a run, and the line above the keys says where one can.
import { matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isTaskState, isTerminal } from "../a2a.ts";
import { shownPath } from "../paths.ts";
import { type FinishedMember, type FinishedRun, isUsers, type Leftover, type Outcome } from "../runs/finished.ts";
import { type Agent, type Computer, LATEST, type Run, type Standing, type Task } from "../runs/watch.ts";
import { type BoardEntry, DEFAULT_AGENT, type MemberState } from "../types.ts";
import {
	ago,
	cell,
	clip,
	clipPath,
	defaultClock,
	dot,
	duration,
	hints,
	lpad,
	oneLine,
	type RenderKit,
	readers,
	route,
	spread,
	stateText,
	type Th,
	type ThemeColor,
	tokens,
	usd,
} from "./format.ts";

/** What there is to show, as the last looks found it. */
export interface RunsNow {
	now: number;
	/** The folder that this Pi is open in, which is this project, as Run.folder has those of the runs. */
	project: string;
	/** Up on this host, and those that ended a moment ago. */
	runs: readonly Run[];
	computers: readonly Computer[];
	/** This project's, the newest first. */
	finished: readonly FinishedRun[];
	/** How many older ones there are besides. */
	older: number;
	/** Why the finished runs cannot be read. */
	problem?: string | undefined;
	/** What the finished run that is open left, once that is read. */
	leftover?: Leftover | undefined;
}

export type RunsAction = { type: "close" } | { type: "open"; id: string } | { type: "back" };

/** What a drawing goes by. */
interface Look {
	kit: RenderKit;
	t: Th;
	W: number;
	narrow: boolean;
	now: number;
	clock(ts: number, seconds?: boolean): string;
}

const look = (kit: RenderKit, W: number, now: number): Look => ({
	kit,
	t: kit.theme,
	W,
	narrow: W < 120,
	now,
	clock: kit.clock ?? defaultClock,
});

/** A run's id without the time and the four digits of chance at its end: the name of its plan. */
const nameOf = (id: string): string => id.replace(/-\d{8}-\d{6}-[0-9a-f]{4}$/, "");

const many = (n: number, thing: string): string => `${n || "no"} ${thing}${n === 1 ? "" : "s"}`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A time of today as the clock has it, and any other with its day. */
function when(ts: number, { now, clock }: Look): string {
	const [d, today] = [new Date(ts), new Date(now)];
	if (d.toDateString() === today.toDateString()) return clock(ts);
	const day = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
	return `${day} ${d.getFullYear() === today.getFullYear() ? clock(ts) : d.getFullYear()}`;
}

const isOpen = (t: Task): boolean => !isTaskState(t.state) || !isTerminal(t.state);

/** What an agent is doing. A coordinator's says that it is the session it is in, which is not this one. */
const doing = (s: Standing): string => s.activity.replace(/^this session · /, "");

const costOf = (agents: readonly Agent[]): number => agents.reduce((sum, a) => sum + (a.standing?.cost ?? 0), 0);

/** How the members stand: "2 working · 1 waiting". */
function standings(agents: readonly Agent[]): string {
	const count = new Map([
		["working", 0],
		["waiting", 0],
	]);
	for (const { standing, down } of agents) {
		const word = down || !standing ? "not answering" : standing.state === "tool" ? "working" : standing.state;
		count.set(word, (count.get(word) ?? 0) + 1);
	}
	const parts = [...count].filter(([, n]) => n).map(([word, n]) => `${n} ${word}`);
	return parts.join(" · ") || "no members";
}

/** The sign of an agent, by its state. */
const agentDot = (t: Th, a: Agent): string =>
	dot(t, a.down ? "killed" : ((a.standing?.state ?? "starting") as MemberState));

/** The sign of a whole run: the one of a member that works, waits, is starting, was killed or has stopped. */
function runDot(t: Th, { endedAt, down, read, agents }: Run): string {
	const busy = agents.some((a) => a.standing?.state === "working" || a.standing?.state === "tool");
	return dot(
		t,
		endedAt !== undefined ? "stopped" : down ? "killed" : !read ? "starting" : busy ? "working" : "waiting",
	);
}

/** A task's sign, by its state, which is a word of another run: it may be any. */
const TASKS = new Map<string, [ThemeColor, string]>([
	["submitted", ["muted", "○"]],
	["working", ["success", "●"]],
	["input-required", ["warning", "◐"]],
	["auth-required", ["warning", "◐"]],
	["completed", ["success", "✓"]],
	["canceled", ["muted", "■"]],
	["failed", ["error", "✕"]],
	["rejected", ["error", "✕"]],
]);

const OUTCOMES: Record<Outcome, [ThemeColor, string]> = {
	done: ["success", "✓"],
	"finished early": ["warning", "✓"],
	stopped: ["muted", "■"],
	failed: ["error", "✕"],
	"cut off": ["warning", "✕"],
};

/** What the cursor of the list stops at. */
type Entry =
	| { key: string; run: Run }
	| { key: string; computer: Computer; agent: Agent }
	| { key: string; finished: FinishedRun };

interface Section {
	title: string;
	/** The folder that the title ends with. */
	folder?: string;
	facts: string;
	/** The facts are a trouble. */
	bad?: boolean;
	entries: Entry[];
	/** A last line. */
	more?: string;
}

const stillUp = (runs: readonly Run[]): number => runs.filter((r) => r.endedAt === undefined).length;

/** The runs up, by project: first those of this one, then the others', each in the place of its newest run. */
function projects(runs: readonly Run[], here: string): Section[] {
	if (!runs.length) return [{ title: "Up on this host", facts: "none now: /swarm <goal> plans one", entries: [] }];
	const folders = [...new Set(runs.map((r) => r.folder))].sort((a, b) => Number(b === here) - Number(a === here));
	return folders.map((folder) => {
		const own = runs.filter((r) => r.folder === folder);
		return {
			...(folder === here
				? { title: "Up in this project" }
				: folder
					? { title: "Up in", folder: shownPath(folder) }
					: { title: "Up on this host, project not known" }),
			facts: stillUp(own) ? many(stillUp(own), "run") : "none now",
			entries: own.map((run) => ({ key: `run ${run.id}`, run })),
		};
	});
}

/** The runs up, then the agents of each other computer, then the finished runs. */
function sections({ runs, project, computers, finished, older, problem }: RunsNow): Section[] {
	// A run that has just ended stays among the runs up until its results are there.
	const over = new Set(finished.map((f) => f.id));
	const total = finished.length + older;
	return [
		...projects(
			runs.filter((r) => !over.has(r.id)),
			project,
		),
		...computers.map((computer) => ({
			title: `On ${computer.name}`,
			facts: computer.down ? `not answering: ${computer.down}` : many(computer.agents.length, "agent"),
			bad: Boolean(computer.down),
			entries: computer.agents.map((agent) => ({ key: `agent ${computer.name} ${agent.id}`, computer, agent })),
		})),
		{
			title: "Finished in this project",
			facts: problem ? `not known: ${problem}` : total ? many(total, "run") : "none yet",
			bad: Boolean(problem),
			entries: finished.map((f) => ({ key: `run ${f.id}`, finished: f })),
			...(older ? { more: `and ${older} older, in .pi/swarms/` } : {}),
		},
	];
}

/** An entry: its sign, its facts with the widths of their columns (0 is the rest of the line), and what it is for. */
interface Row {
	sign: string;
	facts: [text: string, width: number][];
	about: string;
}

function rowOf(l: Look, e: Entry): Row {
	const { t, narrow, now } = l;
	const nameW = narrow ? 18 : 26;
	if ("agent" in e) {
		const { id, role, about, standing, down } = e.agent;
		const stands: Row["facts"] = down
			? [[t.fg("error", `no status: ${down}`), 0]]
			: standing
				? [
						[stateText(t, standing.state as MemberState, 9), 10],
						[doing(standing), 0],
					]
				: [[t.fg("muted", "asking how it stands"), 0]];
		return { sign: agentDot(t, e.agent), facts: [[id, nameW], [role, 13], ...stands], about };
	}
	if ("finished" in e) {
		const { id, outcome, why, startedAt, endedAt, cost, goal } = e.finished;
		const [color, sign] = OUTCOMES[outcome];
		const took = endedAt !== undefined && outcome !== "cut off" ? duration(endedAt - startedAt) : "";
		return {
			sign: t.fg(color, sign),
			facts: [
				[id, nameW],
				[t.fg("muted", when(endedAt ?? startedAt, l)), 14],
				[t.fg("muted", took), 8],
				[lpad(cost === undefined ? "" : usd(cost), 7), 9],
				[t.fg(color, outcome) + (why ? t.fg("muted", `: ${why}`) : ""), 0],
			],
			about: oneLine(goal),
		};
	}
	const { id, startedAt, endedAt, down, read, agents, tasks, goal } = e.run;
	const time = startedAt === undefined ? "" : duration((endedAt ?? now) - startedAt);
	const alone = (text: string): Row["facts"] => [[text, 0]];
	const stands: Row["facts"] =
		endedAt !== undefined
			? alone(t.fg("muted", `ended ${ago(now - endedAt)}`))
			: down
				? alone(t.fg("error", `not answering: ${down}`))
				: !read
					? alone(t.fg("muted", "reading its files"))
					: [
							[standings(agents), narrow ? 24 : 30],
							[`${many(tasks.filter(isOpen).length, "task")} open`, 14],
							[lpad(usd(costOf(agents)), 7), 0],
						];
	return { sign: runDot(t, e.run), facts: [[id, nameW], [t.fg("muted", time), 8], ...stands], about: oneLine(goal) };
}

/** An entry on the screen, without the cursor: its facts in columns, and what it is for beside them or below. */
function entryLines(l: Look, e: Entry): string[] {
	const { sign, facts, about } = rowOf(l, e);
	const columns = facts.map(([text, w], i) => {
		// The name comes first. A run goes by its plan's here, and the line above the keys has its id.
		const s = i ? text : nameOf(text);
		return w ? `${cell(s, w - 1)} ` : s;
	});
	const head = `${sign} ${columns.join("")}`;
	if (!about) return [head];
	const purpose = l.t.fg("muted", about);
	return l.W < 140 ? [head, `  ${purpose}`] : [`${cell(head, 88)}  ${purpose}`];
}

/** The whole list once, as text, for a Pi without a screen: the runs by their whole ids, and nothing cut. */
export function runsText(kit: RenderKit, all: RunsNow): string {
	const l = look(kit, 80, all.now);
	const entry = (e: Entry): string[] => {
		const { sign, facts, about } = rowOf(l, e);
		const said = facts.map(([text]) => text.trim()).filter(Boolean);
		return [`  ${sign} ${said.join(" · ")}`, ...(about ? [`    ${about}`] : [])];
	};
	return sections(all)
		.map(({ title, folder, facts, entries, more }) =>
			[
				`${title}${folder ? ` ${folder}` : ""} · ${facts}`,
				...entries.flatMap(entry),
				...(more ? [`  ${more}`] : []),
			].join("\n"),
		)
		.join("\n\n");
}

/** Where a run can be acted on, which is not here. */
function whereToAct(run: Run, pid: number): string {
	if (run.endedAt !== undefined) return "it has ended";
	if (run.pid === pid) return "this Pi's run: act in it with /swarm board (alt+s)";
	return `act in it from its own Pi${run.pid ? `, process ${run.pid}` : ""}`;
}

/** The same on the screen of one run alone, which says the project when that is another one, and the id where there is room. */
function whereItIs({ W }: Look, run: Run, pid: number, here: string): string {
	const act = whereToAct(run, pid);
	if (!run.folder || run.folder === here) return `${run.id} · ${act}`;
	const folder = shownPath(run.folder);
	const all = `${folder} · ${act} · ${run.id}`;
	if (visibleWidth(all) < W) return all;
	return [clipPath(folder, W - visibleWidth(act) - 4), act].filter(Boolean).join(" · ");
}

/** The other runs that an agent of `run` is up in too, by their projects. Every run has an agent of the user's session. */
function elsewhere(id: string, run: Run, { runs, project }: RunsNow): string[] {
	if (isUsers(id)) return [];
	return runs
		.filter((r) => r.id !== run.id && r.endedAt === undefined && r.agents.some((a) => a.id === id))
		.map(({ id, folder }) => {
			const at = folder === project ? "this project, in " : folder ? `${shownPath(folder)}, in ` : "";
			return `Also up in ${at}the run ${nameOf(id)}`;
		});
}

const itsFiles = (id: string): string => `Its files are in .pi/swarms/${id}/`;

function whereTo(e: Entry | undefined, pid: number): string {
	if (!e) return "Nothing to read yet";
	if ("run" in e) return `${e.run.id} · ${whereToAct(e.run, pid)}`;
	if ("finished" in e) return itsFiles(e.finished.id);
	const { id } = e.agent;
	return `${id} at ${e.computer.name} · members of a run here can write to @${id} · see /swarm hosts`;
}

type PaneName = "ending" | "members" | "tasks" | "posts";

/** A part of the screen of one run, with a cursor of its own. */
interface Pane {
	name: PaneName;
	title: string;
	facts: string;
	keys: string[];
	row(l: Look, i: number): string;
	/** One of its rows in full, for the lower part of the screen. */
	full(l: Look, i: number): Full;
}

interface Full {
	title: string;
	facts: string[];
	body: string[];
}

/**
 * Share `room` lines among parts that want so many each: one line at a time, in turn, and two in each
 * turn for the part at `first`. No part gets more than it wants.
 */
function share(room: number, wants: readonly number[], first: number): number[] {
	const got = wants.map(() => 0);
	for (let left = room, gave = true; left > 0 && gave; ) {
		gave = false;
		for (const i of [first, ...wants.keys()]) {
			if (left <= 0 || got[i]! >= wants[i]!) continue;
			got[i]!++;
			left--;
			gave = true;
		}
	}
	return got;
}

const rule = ({ t, W }: Look): string => t.fg("borderMuted", "─".repeat(W));

/** `body` cut or filled up to the screen's height, over the footer. */
function fill(body: string[], footer: string[], rows: number): string[] {
	const room = Math.max(0, rows - footer.length);
	return [...body.slice(0, room), ...Array<string>(Math.max(0, room - body.length)).fill(""), ...footer];
}

export class RunsView {
	/** The id of the run that is open; none in the list. */
	opened: string | undefined;
	/** On, the cursor is on the newest post, and stays there as posts come. */
	follow = true;
	/** One row in full, alone on the screen. */
	expanded = false;
	/** A question waits for the user, and is asked once they leave this screen. */
	asked = false;
	pane: PaneName = "posts";
	private all: RunsNow;
	/** This process, to know its own run by. */
	private readonly pid: number;
	/** The run that is open, as it was last: once it has ended, it leaves the runs that are up. */
	private run: Run | undefined;
	/** The cursor of the list: the key of its entry, and its place for when that entry is gone. */
	private key = "";
	private place = 0;
	/** The first line of the list on the screen. */
	private top = 0;
	/** The cursor of each part of a run's screen. */
	private readonly cursors = new Map<PaneName, string>();
	private scroll = 0;

	constructor(all: RunsNow, pid: number) {
		this.all = all;
		this.pid = pid;
	}

	update(all: RunsNow): void {
		this.all = all;
		if (this.opened) this.run = all.runs.find((r) => r.id === this.opened) ?? this.run;
	}

	handleInput(data: string): RunsAction | undefined {
		const step = matchesKey(data, "up") || data === "k" ? -1 : matchesKey(data, "down") || data === "j" ? 1 : 0;
		const leave = matchesKey(data, "escape") || data === "q";
		return this.opened ? this.inRun(data, step, leave) : this.inList(data, step, leave);
	}

	render(kit: RenderKit, width: number, rows: number): string[] {
		const l = look(kit, width, this.all.now);
		const lines = this.opened ? this.runScreen(l, this.opened, rows) : this.listScreen(l, rows);
		return lines.map((line) => clip(line, width));
	}

	/** The place of the list's cursor. An entry that is gone leaves it to the one that took its place. */
	private at(entries: readonly Entry[]): number {
		const i = entries.findIndex((e) => e.key === this.key);
		this.place = Math.max(0, Math.min(i < 0 ? this.place : i, entries.length - 1));
		this.key = entries[this.place]?.key ?? "";
		return this.place;
	}

	private inList(data: string, step: number, leave: boolean): RunsAction | undefined {
		if (leave) return { type: "close" };
		const entries = sections(this.all).flatMap((s) => s.entries);
		const at = this.at(entries);
		if (step) this.key = entries[Math.max(0, Math.min(at + step, entries.length - 1))]?.key ?? "";
		const e = entries[at];
		if (!matchesKey(data, "enter") || !e || "agent" in e) return undefined;
		this.run = "run" in e ? e.run : undefined;
		this.opened = "run" in e ? e.run.id : e.finished.id;
		this.pane = this.run ? "posts" : "ending";
		this.cursors.clear();
		this.follow = true;
		this.scroll = 0;
		return { type: "open", id: this.opened };
	}

	private inRun(data: string, step: number, leave: boolean): RunsAction | undefined {
		const panes = this.panes();
		const pane = this.active(panes);
		const at = this.cursor(pane);
		if (leave && !this.expanded) {
			this.opened = undefined;
			this.run = undefined;
			return { type: "back" };
		}
		if (leave || matchesKey(data, "enter")) {
			// What is read alone stays, whatever posts come meanwhile.
			this.cursors.set(pane.name, pane.keys[at] ?? "");
			this.expanded = !this.expanded && pane.keys.length > 0;
			this.scroll = 0;
		} else if (step && this.expanded) {
			this.scroll = Math.max(0, this.scroll + step);
		} else if (step) {
			const to = Math.max(0, Math.min(at + step, pane.keys.length - 1));
			if (pane.name === "posts" && to < at) this.follow = false;
			this.cursors.set(pane.name, pane.keys[to] ?? "");
			this.scroll = 0;
		} else if (matchesKey(data, "tab") && !this.expanded) {
			this.pane = panes[(panes.indexOf(pane) + 1) % panes.length]!.name;
			this.scroll = 0;
		} else if (data === "f" && this.mayGrow()) {
			// Off, the cursor stays on the post it is on.
			const posts = panes.find((p) => p.name === "posts")!;
			this.cursors.set("posts", posts.keys[this.cursor(posts)] ?? "");
			this.follow = !this.follow;
		}
		return undefined;
	}

	/** Whether posts may still come to the run that is open. */
	private mayGrow(): boolean {
		return !this.ended() && this.run?.endedAt === undefined;
	}

	/** How the run that is open ended, once its results are there. */
	private ended(): FinishedRun | undefined {
		return this.all.finished.find((f) => f.id === this.opened);
	}

	private active(panes: readonly Pane[]): Pane {
		return panes.find((p) => p.name === this.pane) ?? panes.at(-1)!;
	}

	/** The place of a part's cursor; -1 in an empty one. */
	private cursor({ name, keys }: Pane): number {
		const last = keys.length - 1;
		const i = keys.indexOf(this.cursors.get(name) ?? "");
		if (name !== "posts") return Math.min(Math.max(i, 0), last);
		return i < 0 || (this.follow && !this.expanded) ? last : i;
	}

	/** The latest posts: of a finished run, those in its folder, once they are read. */
	private posts(): BoardEntry[] {
		const { run } = this;
		if (this.ended() && this.all.leftover) return this.all.leftover.posts;
		if (!run) return [];
		return [...run.texts.values()].filter((p) => p.seq > run.posts - LATEST).sort((a, b) => a.seq - b.seq);
	}

	private panes(): Pane[] {
		const { run } = this;
		const ended = this.ended();
		const left = ended && this.all.leftover;
		return [
			...(ended ? [endingPane(ended)] : []),
			...(ended ? [finishedMembersPane(ended.members, left)] : run ? [membersPane(run, this.all)] : []),
			// Of a finished run that kept no tasks, there are those it had if it was open when it ended.
			...(left?.tasks
				? [tasksPane(left.tasks, left.briefs, ended?.outcome)]
				: run
					? [tasksPane(run.tasks, run.texts, ended?.outcome)]
					: []),
			postsPane(this.posts(), ended?.posts ?? run?.posts, Boolean(left)),
		];
	}

	private listScreen(l: Look, rows: number): string[] {
		const { t, W } = l;
		const parts = sections(this.all);
		const entries = parts.flatMap((s) => s.entries);
		const at = this.at(entries);
		const { runs, computers, finished, older } = this.all;
		const agents = computers.reduce((n, c) => n + c.agents.length, 0);
		const facts = [
			`${stillUp(runs) || "none"} up`,
			...(agents ? [`${many(agents, "agent")} on other computers`] : []),
			`${finished.length + older || "none"} finished`,
		];
		const title = t.fg("accent", t.bold("Swarm runs"));
		const head = [spread(` ${title}${t.fg("muted", ` · ${facts.join(" · ")}`)}`, this.corner(l, true), W), rule(l)];
		const e = entries[at];
		const keys: [string, string][] = [
			["esc", "back"],
			["↑↓", "select"],
			...(e && !("agent" in e) ? [["enter", "open"] as [string, string]] : []),
		];
		const footer = [rule(l), ` ${t.fg("muted", whereTo(e, this.pid))}`, ` ${hints(t, keys)}`];

		const lines: string[] = [];
		// The lines of the entry at the cursor, and of its section's title when it is the first there.
		let from = 0;
		let to = 0;
		for (const s of parts) {
			if (lines.length) lines.push("");
			const start = lines.length;
			const facts = ` · ${s.facts}`;
			const folder = s.folder && ` ${clipPath(s.folder, W - 2 - visibleWidth(s.title + facts))}`;
			lines.push(` ${t.bold(s.title + (folder ?? ""))}${t.fg(s.bad ? "error" : "muted", facts)}`);
			for (const x of s.entries) {
				const selected = x === e;
				if (selected) from = x === s.entries[0] ? start : lines.length;
				const [first, ...rest] = entryLines(l, x);
				const line = clip(` ${selected ? t.fg("accent", ">") : " "} ${first}`, W);
				lines.push(selected ? t.bold(line) : line, ...rest.map((r) => `   ${r}`));
				if (selected) to = lines.length;
			}
			if (s.more) lines.push(t.fg("muted", `     ${s.more}`));
		}
		const room = Math.max(0, rows - head.length - footer.length);
		// Move the list no more than it takes to have that entry on the screen.
		this.top = Math.max(0, Math.min(Math.max(this.top, to - room), from, lines.length - room));
		return fill([...head, ...lines.slice(this.top, this.top + room)], footer, rows);
	}

	private runTitle(l: Look, id: string): string {
		const { t, W, narrow, now } = l;
		const { run } = this;
		const ended = this.ended();
		const start = ended?.startedAt ?? run?.startedAt;
		const end = ended ? ended.endedAt : (run?.endedAt ?? now);
		const posts = ended?.posts ?? run?.posts;
		const cost = ended ? ended.cost : run?.read ? costOf(run.agents) : undefined;
		const facts = [
			// First what is not as usual, so that it is not what a narrow screen cuts.
			ended
				? t.fg(OUTCOMES[ended.outcome][0], ended.outcome)
				: run?.endedAt !== undefined
					? t.fg("muted", "ended")
					: run?.down && t.fg("error", `not answering: ${run.down}`),
			start !== undefined && end !== undefined && t.fg("muted", duration(end - start)),
			posts !== undefined && t.fg("muted", many(posts, "post")),
			cost !== undefined && t.fg("muted", usd(cost)),
			this.mayGrow() && (this.follow ? t.fg("success", "[follow: on]") : t.fg("muted", "[follow: off]")),
		].filter(Boolean);
		const title = t.fg("accent", t.bold("Swarm run ")) + t.bold(nameOf(id));
		return spread(` ${[title, ...facts].join(t.fg("muted", " · "))}`, this.corner(l, !narrow), W);
	}

	/** The end of the title's line. */
	private corner({ t }: Look, room: boolean): string {
		if (this.asked) return t.fg("warning", "a question waits for you: esc ");
		return room ? t.fg("muted", "read only ") : "";
	}

	private runScreen(l: Look, id: string, rows: number): string[] {
		const { t, W } = l;
		const { run } = this;
		const ended = this.ended();
		const panes = this.panes();
		const pane = this.active(panes);
		const roomy = rows >= 36;
		const head = [this.runTitle(l, id), rule(l)];
		const where = ended || !run ? itsFiles(id) : whereItIs(l, run, this.pid, this.all.project);
		const footer = [rule(l), ` ${t.fg("muted", where)}`, ` ${hints(t, this.keys(panes, pane))}`];

		const at = this.cursor(pane);
		const full = at < 0 ? undefined : pane.full(l, at);
		/** The selected row in full, in `n` lines under its title. */
		const lower = ({ title, facts, body }: Full, n: number): string[] => {
			this.scroll = Math.max(0, Math.min(this.scroll, body.length - n));
			const shown = body.slice(this.scroll, this.scroll + n);
			const last = this.scroll + shown.length;
			const cut = shown.length && body.length > n ? [`lines ${this.scroll + 1}–${last} of ${body.length}`] : [];
			return [` ${t.bold(title)}${t.fg("muted", [...facts, ...cut].map((f) => ` · ${f}`).join(""))}`, ...shown];
		};
		if (this.expanded && full)
			return fill([...head, ...lower(full, Math.max(0, rows - head.length - footer.length - 1))], footer, rows);

		const goal = wrapTextWithAnsi((ended?.goal || run?.goal || "").replace(/`/g, ""), Math.max(10, W - 3));
		const top = goal.slice(0, roomy ? 4 : 1).map((line) => ` ${line}`);
		if (goal.length > top.length) top.push(`${top.pop()}…`);
		const out = [...head, ...top];
		// Each part has a title; on a tall screen, a rule sets it off too.
		const taken = out.length + panes.length * (roomy ? 2 : 1) + (full ? 2 : 0) + footer.length;
		const wants = [...panes.map((p) => p.keys.length), full?.body.length ?? 0];
		const sizes = share(rows - taken, wants, panes.indexOf(pane));
		for (const [i, p] of panes.entries()) {
			if (roomy) out.push(rule(l));
			const title = p === pane ? t.fg("accent", t.bold(p.title)) : t.bold(p.title);
			out.push(` ${title}${p.facts ? t.fg("muted", ` · ${p.facts}`) : ""}`);
			const [n, cursor] = [sizes[i]!, this.cursor(p)];
			const first = Math.max(0, Math.min(cursor - Math.floor(n / 2), p.keys.length - n));
			for (let k = first; k < first + n; k++) {
				const selected = p === pane && k === cursor;
				const line = clip(` ${selected ? t.fg("accent", ">") : " "} ${p.row(l, k)}`, W);
				out.push(selected ? t.bold(line) : line);
			}
		}
		if (full) out.push(rule(l), ...lower(full, sizes.at(-1)!));
		return fill(out, footer, rows);
	}

	private keys(panes: readonly Pane[], pane: Pane): [string, string][] {
		if (this.expanded)
			return [
				["↑↓", "scroll"],
				["enter", "collapse"],
				["esc", "back"],
			];
		const keys: [string, string][] = [
			["esc", "back"],
			["tab", panes[(panes.indexOf(pane) + 1) % panes.length]!.title.toLowerCase()],
			["↑↓", "select"],
		];
		if (pane.keys.length) keys.push(["enter", "expand"]);
		if (this.mayGrow()) keys.push(["f", "follow"]);
		return keys;
	}
}

const wrapped = (text: string, W: number): string[] =>
	text ? wrapTextWithAnsi(text, Math.max(10, W - 6)).map((line) => `   ${line}`) : [];

function membersPane(run: Run, now: RunsNow): Pane {
	const { agents: all, endedAt } = run;
	// The run's end is the end of its members, whatever they were doing when their files last said.
	const agents = all.map((a): Agent => {
		if (endedAt === undefined || !a.standing) return a;
		return { ...a, standing: { ...a.standing, state: "stopped", activity: "" } };
	});
	return {
		name: "members",
		title: "Members",
		facts: standings(agents),
		keys: agents.map((a) => a.id),
		row({ t, narrow }, i) {
			const { id, standing: s, down } = agents[i]!;
			const head = `${agentDot(t, agents[i]!)} ${cell(id, narrow ? 13 : 20)} `;
			if (down) return head + t.fg("error", `no status: ${down}`);
			if (!s) return head + t.fg("muted", "asking how it stands");
			const facts = `${stateText(t, s.state as MemberState, 9)}${lpad(tokens(s.tokens), 5)}  ${lpad(usd(s.cost), 7)}`;
			return `${head}${facts}  ${t.fg("muted", doing(s))}`;
		},
		full({ W }, i) {
			const { id, role, about, standing: s, down } = agents[i]!;
			return {
				title: id,
				facts: [
					role,
					...(s ? [s.state, `${tokens(s.tokens)} tokens in its context`, usd(s.cost)] : []),
					...(s?.lastPost ? [`last post #${s.lastPost}`] : []),
				],
				body: [
					...wrapped(down ? `no status: ${down}` : s ? doing(s) : "", W),
					...elsewhere(id, run, now).flatMap((text) => wrapped(text, W)),
					...(about ? ["", ...wrapped(about, W)] : []),
				],
			};
		},
	};
}

function finishedMembersPane(members: readonly FinishedMember[], leftover: Leftover | undefined): Pane {
	const known = new Map([
		["coordinator", "coordinator"],
		[DEFAULT_AGENT, "session"],
	]);
	const roleOf = (id: string) => leftover?.roles.get(id) ?? known.get(id) ?? "";
	const said = ({ cost, posts }: FinishedMember) => [
		...(cost === undefined ? [] : [usd(cost)]),
		...(posts === undefined ? [] : [many(posts, "post")]),
	];
	return {
		name: "members",
		title: "Members",
		facts: `${members.length || "not known"}`,
		keys: members.map((m) => m.id),
		row({ t, narrow }, i) {
			const { id, cost, posts } = members[i]!;
			const facts = `${lpad(cost === undefined ? "" : usd(cost), 7)}  ${posts === undefined ? "" : many(posts, "post")}`;
			return `${dot(t, "stopped")} ${cell(id, narrow ? 13 : 20)} ${cell(roleOf(id), 12)} ${t.fg("muted", facts)}`;
		},
		full: (_, i) => ({
			title: members[i]!.id,
			facts: [roleOf(members[i]!.id), ...said(members[i]!)].filter(Boolean),
			body: [],
		}),
	};
}

/** `briefs` has the posts that asked for the tasks, by number. */
function tasksPane(tasks: readonly Task[], briefs: ReadonlyMap<number, BoardEntry>, ended?: Outcome): Pane {
	const open = `${tasks.filter(isOpen).length || "none"} open${ended === "cut off" ? " when it was cut off" : ""}`;
	return {
		name: "tasks",
		title: "Tasks",
		facts: tasks.length ? `${tasks.length} · ${open}` : ended ? "none" : "none yet",
		keys: tasks.map((t) => `${t.n}`),
		row({ t, narrow }, i) {
			const { n, state, agents, subject, why } = tasks[i]!;
			const [color, sign] = TASKS.get(state) ?? ["muted", "○"];
			const head = `${t.fg(color, sign)} ${lpad(`#${n}`, 4)}  ${t.fg(color, cell(state, 14))} `;
			return `${head}${cell(agents.join(", "), narrow ? 14 : 24)} ${subject}${why ? t.fg("muted", ` · ${why}`) : ""}`;
		},
		full(l, i) {
			const { n, state, since, from, agents, subject, why } = tasks[i]!;
			// Its number is its brief's, which is a post.
			const brief = l.kit.markdown(briefs.get(n)?.text ?? subject, l.W, 3);
			return {
				title: `Task #${n}`,
				facts: [since === undefined ? state : `${state} since ${when(since, l)}`, route(from, agents)],
				body: why ? [...wrapped(why, l.W), "", ...brief] : brief,
			};
		},
	};
}

/** `count` is how many posts there are; only the latest are here. `read` says that no more will come. */
function postsPane(posts: readonly BoardEntry[], count = posts.length, read = false): Pane {
	const some = count > posts.length ? ` · the last ${posts.length}` : "";
	const here = posts.length ? some : read ? " · not in its folder" : " · reading them";
	return {
		name: "posts",
		title: "Posts",
		facts: count ? `${count}${here}` : "none yet",
		keys: posts.map((p) => `${p.seq}`),
		row({ t, narrow, clock }, i) {
			const { seq, ts, from, kind, text } = posts[i]!;
			const to = readers(posts[i]!);
			const w = narrow ? 22 : 25;
			const who =
				from === "system"
					? t.fg("dim", cell("system", w))
					: cell(`${from} ${t.fg("dim", "→")} ${to.length ? to.join(", ") : "all"}`, w);
			const line = oneLine(text);
			const body = kind === "system" ? t.fg("dim", line) : kind === "alert" ? t.fg("warning", line) : line;
			return `${lpad(`#${seq}`, 4)}  ${t.fg("dim", clock(ts))}  ${who} ${body}`;
		},
		full(l, i) {
			const { seq, ts, from, ref, text } = posts[i]!;
			return {
				title: "Message",
				facts: [`#${seq} ${route(from, readers(posts[i]!))}`, l.clock(ts, true), ...(ref ? [`ref #${ref}`] : [])],
				body: l.kit.markdown(text, l.W, 3),
			};
		},
	};
}

function endingPane({ outcome, why, summary, endedAt, startedAt, members }: FinishedRun): Pane {
	const [color, sign] = OUTCOMES[outcome];
	return {
		name: "ending",
		title: "How it ended",
		facts: "",
		keys: ["ending"],
		row: ({ t }) => t.fg(color, `${sign} ${outcome}`) + (why ? t.fg("muted", `: ${why}`) : ""),
		full(l) {
			const facts = [when(endedAt ?? startedAt, l)];
			const title = members.some((m) => m.id === "coordinator") ? "What the coordinator said" : "What came of it";
			if (summary) return { title, facts, body: l.kit.markdown(summary, l.W, 3) };
			return { title: "Why", facts, body: wrapped(why ?? "Nobody said.", l.W) };
		},
	};
}
