// What the user types in their Pi session with an agent's name first: "@worker-1 use only the standard
// library". It goes to that agent, as a post of the user's, and this session's model does not run for
// it. Whatever else they type is general: it is for this session's own agent, and no other gets it.
//
// In a run, the post is made on its board, as any other. Without one, an agent that is up has it on
// the board of the run it is in, and one that is not has it in its mailbox (maildir.ts).
import { BoardFiles } from "../board/files.ts";
import { type AgentUp, agentsUp, handOver, noOneUp, plainReason } from "../board/outside.ts";
import { OUTSIDE_MAX } from "../board/store.ts";
import { homesHere } from "../home.ts";
import { cleanText, makeKey, postTemplate, signerOf } from "../identity.ts";
import { YOU } from "../keys/revoked.ts";
import { RESERVED } from "../plan.ts";
import type { Registry } from "../registry.ts";
import { USER } from "../types.ts";
import { deliver, isAgent } from "./maildir.ts";

/** The agents that a text names first, before its other words: none when it begins with anything else, or has nothing else. */
export function addressees(text: string, known: (id: string) => boolean): string[] {
	const name = /\s*@([a-z0-9-]+)[,:;.!?]?(?=\s|$)/iy;
	const to: string[] = [];
	let end = 0;
	for (;;) {
		const id = name.exec(text)?.[1]?.toLowerCase();
		if (!id || !known(id)) break;
		if (!to.includes(id)) to.push(id);
		end = name.lastIndex;
	}
	return text.slice(end).trim() ? to : [];
}

/** What became of a text for each agent it was for, in words, and those that did not get it. */
export interface Sent {
	notes: string[];
	failed: string[];
}

/** Send a text of the user's to agents of this host or of another computer, from a session that has no run. */
export async function sendTyped(
	typed: string,
	to: string[],
	o: { registry: Registry; folder: string; env?: NodeJS.ProcessEnv },
): Promise<Sent> {
	const { registry, folder, env = process.env } = o;
	const sent: Sent = { notes: [], failed: [] };
	const text = cleanText(typed).trim();
	const lost = (ids: string[], why: string) => {
		sent.failed.push(...ids);
		sent.notes.push(`${names(ids)} did not get it: ${why}`);
	};
	if (text.length > OUTSIDE_MAX) {
		lost(to, `it is ${text.length} characters, and a message has at most ${OUTSIDE_MAX}`);
		return sent;
	}
	makeKey(USER, env);
	const user = signerOf(USER, env);
	const revoked = registry.revoked.why(user.pubkey, YOU);
	if (revoked) {
		lost(to, `${revoked}, so nobody takes it as yours. /swarm new-key ${USER} makes a new one`);
		return sent;
	}
	const up = new Map(agentsUp(registry).map((a) => [a.id, a]));

	// To another computer the way a shell sends it: written to the agent's own address on this one.
	for (const a of to.flatMap((id) => up.get(id) ?? []).filter((x) => x.sys)) {
		const files = new BoardFiles(a.addr, USER, user);
		try {
			await files.post({ text, to: [a.tenant] });
			sent.notes.push(`@${a.id} has it on its run's board.`);
		} catch (err) {
			lost([a.id], plainReason(err));
		} finally {
			files.close();
		}
	}

	const here = to.filter((id) => !up.get(id)?.sys);
	if (!here.length) return sent;
	const now = Date.now();
	const event = user.sign(
		postTemplate(
			{ kind: "message", text, to: here, created_at: Math.floor(now / 1000) },
			(x) => up.get(x)?.pubkey ?? makeKey(x, env),
			() => undefined,
		),
	);
	const { id, pubkey, created_at, tags, sig } = event;
	const nostr = { id, pubkey, created_at, tags, sig };
	const mail = (ids: string[]) => {
		const has: string[] = [];
		for (const x of ids)
			try {
				deliver(x, { ts: now, from: USER, to: here, kind: "message", text, folder, nostr }, env);
				has.push(x);
			} catch (err) {
				lost([x], plainReason(err));
			}
		if (has.length === 1)
			sent.notes.push(`@${has[0]} is not up now: this waits in its mailbox until it next joins a run.`);
		else if (has.length)
			sent.notes.push(`${names(has)} are not up now: this waits in their mailboxes until they next join a run.`);
	};
	const at = new Map<string, AgentUp[]>();
	for (const a of here.flatMap((x) => up.get(x) ?? [])) at.set(a.addr, [...(at.get(a.addr) ?? []), a]);
	for (const [addr, agents] of at) {
		const ids = agents.map((a) => a.id);
		try {
			await handOver(addr, { event, to: agents.map((a) => a.pubkey) }, user);
			sent.notes.push(`${names(ids)} ${ids.length === 1 ? "has it on its" : "have it on their"} run's board.`);
		} catch (err) {
			if (noOneUp(err)) mail(ids);
			else lost(ids, plainReason(err));
		}
	}
	mail(here.filter((x) => !up.has(x)));
	return sent;
}

const names = (ids: string[]): string => ids.map((id) => `@${id}`).join(", ");

/** The agents that the user can write to, of this host and of other computers, and whether each is up. */
export function reachable(registry: Registry, env: NodeJS.ProcessEnv = process.env): Map<string, boolean> {
	const out = new Map<string, boolean>();
	try {
		for (const a of agentsUp(registry)) if (!RESERVED.has(a.id)) out.set(a.id, true);
	} catch {
		// A registry that cannot be read: this host's own agents are known all the same.
	}
	for (const id of homesHere(env)) if (!out.has(id) && isAgent(id, env)) out.set(id, false);
	return out;
}
