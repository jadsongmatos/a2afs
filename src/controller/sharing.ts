// What the agents of a run open to each other of their work (../ns.ts): the copies that they send, and
// the spaces that they agree to share. All of it is said with posts, so that it is signed and everyone
// can see who opened what to whom. By default nothing is open.
//
// A post opens its copy to the agents it is to. In git that is a commit, which is there already. Without
// git it is the files of its author's folder as they were, which the run keeps in <run>/copies: a copy
// does not change when its author works on. A file that an earlier copy of the same author has as it is
// takes no room twice, as in the dump of a Plan 9 file server.
//
// A space is a folder, <run>/shared/<name>. The first post with its name offers it to the agents that the
// post is to, and each of them agrees with a post that has the name too. Those that have agreed, and no
// others, read and write there.
//
// This is a monitor in Hoare's style: whatever a post opens is there, for the agents' guards too, before
// anyone is woken by the post and before its author has the answer.
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BoardDraft, LocalBoard } from "../board/store.ts";
import { type Copy, copyPath, type Namespace, nsFile, nsText, shortWhat, spacePath } from "../ns.ts";
import { type BoardEntry, type MemberId, USER } from "../types.ts";
import { names } from "./ending.ts";
import { filesState, folderFiles } from "./folders.ts";
import { git } from "./git.ts";

export interface SharingHost {
	runDir: string;
	board: LocalBoard;
	/** Where a member's own work is: the worktree that it commits in, or its folder. Undefined for one that has none of its own. */
	workOf(id: MemberId): { worktree: string } | { folder: string } | undefined;
	/** The members that were up, and do not run any more. */
	gone(): MemberId[];
}

/** A space: whom it was offered to, its founder included, and the post with which each of them agreed. */
interface SharedSpace {
	of: MemberId[];
	agreed: Map<MemberId, number>;
}

const no = (why: string) => new Error(`Post not sent: ${why}`);

export class Sharing {
	/** The agents that have a namespace: the members and the session's agent. */
	private readonly agents = new Set<MemberId>();
	/** Every copy, the oldest first, and whom it was sent to. */
	private readonly copies: (Copy & { to: MemberId[] })[] = [];
	private readonly spaces = new Map<string, SharedSpace>();
	/** The latest files that each author has sent, by path with their fingerprints, and where they are. */
	private readonly latest = new Map<MemberId, { dir: string; files: Map<string, string> }>();
	/** What the file of each agent's namespace has now. */
	private readonly written = new Map<MemberId, string>();
	/** Who was gone when these were last looked at. */
	private goneThen = "";

	constructor(private readonly host: SharingHost) {}

	/** An agent of the run gets its namespace, before its process starts. */
	meet(id: MemberId): void {
		this.agents.add(id);
		this.update();
	}

	/** It did not come to join after all. */
	forget(id: MemberId): void {
		this.agents.delete(id);
		this.written.delete(id);
		rmSync(nsFile(this.host.runDir, id), { force: true });
	}

	// ── A post that opens something ──────────────────────────────────────────

	/** Before a post: whether it sends its author's own work, and shares a space that it may. Throws what to do instead. */
	async check(author: MemberId, draft: BoardDraft): Promise<void> {
		if (draft.copy) await this.checkCopy(author, draft.copy);
		if (draft.share) this.checkSpace(author, draft, draft.share);
	}

	private async checkCopy(author: MemberId, copy: string): Promise<void> {
		const work = this.host.workOf(author);
		if (!work) throw no("you have no work of your own here that you could send a copy of. Leave copy out.");
		const [kind, id = ""] = copy.split(" ");
		if ("folder" in work) {
			if (kind !== "files") throw no("this run has no git, so a copy is of the files of your folder.");
			return this.keep(author, work.folder, id);
		}
		if (kind !== "commit") throw no("a copy here is of a commit: commit your work first.");
		// It sends no one else's work, but for what it has built its own on.
		const its = await git(work.worktree, "merge-base", "--is-ancestor", id, "HEAD").then(
			() => true,
			() => false,
		);
		if (!its) throw no(`${shortWhat(copy)} is not in your own branch, so it is not yours to send. Post again.`);
	}

	/** Keep an author's files as they are now, which are the ones whose hash its post says. */
	private keep(author: MemberId, folder: string, hash: string): void {
		const dir = join(this.host.runDir, copyPath(author, hash));
		const files = folderFiles(folder);
		const aside = `${dir}.new`;
		if (!existsSync(dir)) {
			const before = this.latest.get(author);
			rmSync(aside, { recursive: true, force: true });
			for (const [path, print] of files) {
				const to = join(aside, path);
				mkdirSync(dirname(to), { recursive: true });
				if (before?.files.get(path) === print) linkSync(join(before.dir, path), to);
				else copyFileSync(join(folder, path), to, constants.COPYFILE_FICLONE);
			}
			if (filesState(aside) !== hash) {
				rmSync(aside, { recursive: true, force: true });
				throw no("your files changed while you were posting. Post again once they are as you want to send them.");
			}
			renameSync(aside, dir);
		}
		this.latest.set(author, { dir, files });
	}

	private checkSpace(author: MemberId, draft: BoardDraft, name: string): void {
		const { board } = this.host;
		const { to, named } = board.addressed(author, draft);
		const text = board.wordsOf(author, draft);
		const { kind = "message", introduces } = draft;
		const all = board.recipients({ from: author, to, text, kind, ...(introduces ? { introduces } : {}) }, named);
		const others = all.filter((id) => this.agents.has(id));
		const space = this.spaces.get(name);
		if (!space) {
			if (!others.length)
				throw no(
					`there is no space ${name} yet, and this post offers it to no agent of the run. Name in to those you want to share it with, and post again.`,
				);
			return;
		}
		if (!space.of.includes(author))
			throw no(
				`the space ${name} is one that ${names(space.of)} agreed on. Offer one with another name, or ask one of them for a copy of what you need.`,
			);
		const more = others.filter((id) => !space.of.includes(id));
		if (more.length)
			throw no(
				`the space ${name} was offered to ${names(space.of)}, not to ${names(more)}. Leave share out of this post, or offer all of them one with another name.`,
			);
	}

	/** A post is on the board: what it opens is there from now on. */
	onPost(e: BoardEntry): void {
		if (!e.copy && !e.share) return;
		const to = e.to.filter((id) => this.agents.has(id));
		if (e.copy) this.copies.push({ by: e.from, what: e.copy, post: e.seq, to });
		if (e.share) {
			const space = this.spaces.get(e.share) ?? { of: [e.from, ...to], agreed: new Map<MemberId, number>() };
			if (!this.spaces.has(e.share)) mkdirSync(join(this.host.runDir, spacePath(e.share)), { recursive: true });
			this.spaces.set(e.share, space);
			if (!space.agreed.has(e.from)) space.agreed.set(e.from, e.seq);
		}
		this.update();
	}

	/** What the author of a post is to know of what it opened. */
	note(e: BoardEntry): string | undefined {
		const said: string[] = [];
		const sent = this.copies.find((c) => c.post === e.seq);
		const beyond = e.copy || e.share ? e.to.filter((id) => id !== USER && !this.agents.has(id)) : [];
		if (beyond.length)
			said.push(
				`${names(beyond)} cannot get it, since copies and spaces stay in this run: put what ${beyond.length > 1 ? "they need" : "it needs"} in the text of a post.`,
			);
		else if (sent && !sent.to.length)
			said.push("No agent of this run got your copy, since the post is to none. Name in to who is to have it.");
		const space = e.share ? this.spaces.get(e.share) : undefined;
		if (space) {
			const [yes, open] = [true, false].map((x) =>
				space.of.filter((id) => id !== e.from && space.agreed.has(id) === x),
			);
			const waits = open?.length
				? ` ${names(open)} can use it once ${open.length > 1 ? "they agree" : "it agrees"}, with a post that has share ${e.share}.`
				: "";
			said.push(
				`The space ${e.share} is the folder ${join(this.host.runDir, spacePath(e.share!))}${yes?.length ? `, which you share with ${names(yes)}` : ""}.${waits}`,
			);
		}
		return said.join(" ") || undefined;
	}

	// ── What an agent sees ───────────────────────────────────────────────────

	/** Whether an agent has opened its work to another: with a copy, or in a space of both. The work of one that is gone is open. */
	opened(owner: MemberId, reader: MemberId): boolean {
		if (owner === reader || this.host.gone().includes(owner)) return true;
		if (this.copies.some((c) => c.by === owner && c.to.includes(reader))) return true;
		return [...this.spaces.values()].some(({ agreed }) => agreed.has(owner) && agreed.has(reader));
	}

	/** Without git: the copies of `owner`'s files that an agent was sent, by their hash (folders.ts), and where each is. */
	filesSent(owner: MemberId, reader: MemberId): { state: string; dir: string }[] {
		return this.copies
			.filter((c) => c.by === owner && c.to.includes(reader) && c.what.startsWith("files "))
			.map((c) => c.what.slice("files ".length))
			.map((state) => ({ state, dir: join(this.host.runDir, copyPath(owner, state)) }));
	}

	/**
	 * Without git: why a member's files as they are now, which the run's tree has too (tasks/<n>/artifacts),
	 * are not for `reader`; undefined when they are. A copy that it was sent is in a place of its own.
	 */
	closedTo(owner: MemberId, reader: string): string | undefined {
		if (reader === owner || reader === USER || this.host.gone().includes(owner)) return undefined;
		return `these are the files that @${owner} works on, for @${owner} and the user only: ask @${owner} on the board for a copy`;
	}

	/** What an agent sees of its teammates' work, as a file (../ns.ts). */
	text(id: MemberId): string | undefined {
		return this.written.get(id);
	}

	private seenBy(id: MemberId): Namespace {
		return {
			agent: id,
			copies: this.copies.filter((c) => c.to.includes(id)),
			spaces: [...this.spaces].flatMap(([name, { agreed }]) => {
				const post = agreed.get(id);
				return post ? [{ name, post, with: [...agreed.keys()].filter((x) => x !== id) }] : [];
			}),
			gone: this.host.gone().filter((x) => x !== id),
		};
	}

	/** Members stop and come back: the work of one that is gone is open while it is. */
	look(): void {
		const gone = this.host.gone().join(" ");
		if (gone === this.goneThen) return;
		this.goneThen = gone;
		this.update();
	}

	/** Write what has changed in the agents' namespaces. In one step each: a guard that reads one finds it whole. */
	private update(): void {
		for (const id of this.agents) {
			const text = nsText(this.seenBy(id));
			if (this.written.get(id) === text) continue;
			const file = nsFile(this.host.runDir, id);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(`${file}.new`, text);
			renameSync(`${file}.new`, file);
			this.written.set(id, text);
		}
	}

	/** The run is over: the copies are of files that are still where they were made. */
	end(): void {
		rmSync(join(this.host.runDir, "copies"), { recursive: true, force: true });
	}
}
