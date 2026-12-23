// What a run that is going does about the keys that the user revokes meanwhile (../keys/revoked.ts), from
// any Pi of this host or by hand in the file. Its board takes no post by such a key, and its files let no
// one in with it, from the moment the file says so. The rest is here: the run looks at the file every
// second, ends the connections that the key has open, and then
//
//	a member     is stopped, since nobody would hear it any more. What it did and posted stays, and the
//	             coordinator is told, who can ask another agent
//	any other    ends the run, with the reason. The coordinator, the user, the system and the monitor
//	             sign in this process, and no run goes on without one of them
//
// An agent gets a new key between runs (../keys/changes.ts), so a member does not come back to this one.
import { publicKeyOf } from "../identity.ts";
import { onDay, RevokedKeys } from "../keys/revoked.ts";
import { agentDir } from "../registry.ts";
import type { MemberId } from "../types.ts";

/** What this needs of the run. */
export interface RevokedHost {
	readonly env: NodeJS.ProcessEnv;
	/** The run's authors, with their keys. */
	keys(): ReadonlyMap<MemberId, string>;
	/** End the connections that one of them has open with the run's files. */
	hangUp(id: MemberId): void;
	/** Stop a member, and say `text` on the board to the coordinator. */
	stop(id: MemberId, text: string): Promise<unknown>;
	/** End the run, which cannot go on. */
	end(why: string): Promise<unknown>;
	isMember(id: MemberId): boolean;
	/** Something the user must know. */
	notice(text: string): void;
	/** How often to look at the file, in milliseconds. */
	readonly lookMs?: number;
}

/** Throws, with what the user can do, when they have revoked the key of one of these agents: it has no part in a run. */
export function mayTakePart(ids: Iterable<MemberId>, env: NodeJS.ProcessEnv): void {
	const revoked = RevokedKeys.forAgentDir(agentDir(env));
	for (const id of ids) {
		const pubkey = publicKeyOf(id, env);
		const why = pubkey && revoked.why(pubkey);
		if (!why) continue;
		const next = revoked.of(pubkey) ? `. To give it a new one: /swarm new-key ${id}` : "";
		throw new Error(`@${id} cannot take part in a run, since ${why}${next}`);
	}
}

export class RevokedInRun {
	private readonly revoked: RevokedKeys;
	/** Those whose key the run has seen revoked, and dealt with. */
	private gone = new Set<MemberId>();
	/** That the file cannot be read, as the user was told. */
	private unread: string | undefined;
	private timer: NodeJS.Timeout | undefined;

	constructor(private run: RevokedHost) {
		this.revoked = RevokedKeys.forAgentDir(agentDir(run.env));
	}

	/** Why nothing by a key counts here now, for the board and for whoever signs in (../identity.ts). */
	get refused() {
		return this.revoked.why;
	}

	/** Why an author of the run is not believed any more, or undefined. */
	why(id: MemberId): string | undefined {
		const pubkey = this.run.keys().get(id);
		return pubkey && this.revoked.why(pubkey);
	}

	/** Throws when an author of the run is not believed any more: no connection of its begins, whenever it signed in. */
	check(id: MemberId): void {
		const why = this.why(id);
		if (why) throw new Error(`@${id} is not let in: ${why}`);
	}

	/** The run is up: follow the file until it ends. */
	start(): void {
		this.timer = setInterval(() => this.look(), this.run.lookMs ?? 1000);
		this.timer.unref();
		this.look();
	}

	end(): void {
		clearInterval(this.timer);
	}

	/** Look at the file now, as the user's command does in their own session. */
	look(): void {
		const { unread } = this.revoked;
		if (unread && unread !== this.unread)
			this.run.notice(`The run goes on, but it takes no post until this is put right: ${unread}.`);
		this.unread = unread;
		for (const [id, pubkey] of this.run.keys()) {
			const r = this.revoked.of(pubkey);
			if (!r) this.gone.delete(id);
			else if (!this.gone.has(id)) this.lose(id, onDay(r.at));
		}
	}

	private lose(id: MemberId, on: string): void {
		this.gone.add(id);
		this.run.hangUp(id);
		const trouble = (err: Error) => this.run.notice(`${id}'s key was revoked${on}, and then: ${err.message}`);
		if (!this.run.isMember(id)) {
			const next = `no run goes on without it: /swarm new-key ${id} makes a new one`;
			void this.run.end(`the key of ${id} was revoked${on}, and ${next}`).catch(trouble);
			return;
		}
		const what = `the run takes no post and no connection with it any more, so ${id} is stopped. What it did and posted until now stays`;
		this.run.notice(`You revoked the key of ${id}${on}: ${what}.`);
		void this.run.stop(id, `The user revoked the key of ${id}${on}: ${what}.`).catch(trouble);
	}
}
