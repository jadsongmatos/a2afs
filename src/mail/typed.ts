// What the user types in their Pi session with an agent's name first: "@worker-1 use only the standard
// library". It goes to that agent, as a post of the user's, and this session's model does not run for
// it. Whatever else they type is general: it is for this session's own agent, and no other gets it.
//
// In a run, the post is made on its board, as any other. Without one, an agent that is up has it on
// the board of the run it is in, and one that is not has it in its mailbox (maildir.ts).
//
// An agent may be in the runs of several projects. What the user types in a folder is for its run there;
// when it has none there, and is in several elsewhere, the user says which one they mean.
import { BoardFiles } from "../board/files.ts";
import { type AgentUp, agentsUp, handOver, noOneUp, placeName, placesUp, plainReason } from "../board/outside.ts";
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

/** Where each agent is up that the user writes to, by name. One that is not up is not in it. */
export type Places = ReadonlyMap<string, AgentUp[]>;

/** Where those of `ids` that are up would have a text typed in `folder`: in their runs there, or else in all that they are in. */
export function placesFor(ids: string[], registry: Registry, folder: string): Places {
	const up = placesUp(registry);
	return new Map(
		ids.flatMap((id) => {
			const at = up.get(id) ?? [];
			const here = at.filter((a) => a.folder === folder);
			return at.length ? [[id, here.length ? here : at] as const] : [];
		}),
	);
}

/**
 * Where each agent is to have a text: in the one run that it is in, or else in the one that the user
 * says. `ask` puts that question, once for all the agents that are in the run they say, and is left out
 * where nobody can answer it. `latest` has the run they last said for an agent, its address: it is
 * first in the list, and kept there. The answer is why the text is not sent, in words, when no run is said.
 */
export async function whichRuns(
	places: Places,
	latest: Map<string, string>,
	ask?: (question: string, runs: string[]) => Promise<string | undefined>,
): Promise<Places | string> {
	const said = new Map([...places].filter(([, at]) => at.length === 1));
	for (;;) {
		const open = [...places].filter(([id]) => !said.has(id));
		if (!open.length) return said;
		const ids = open.map(([id]) => id);
		const all = open.flatMap(([, at]) => at);
		const last = ids.map((id) => latest.get(id)).find((addr) => all.some((a) => a.addr === addr));
		const runs = new Map(
			all
				.toSorted((a, b) => Number(b.addr === last) - Number(a.addr === last))
				.map((a) => {
					const there = open.filter(([, at]) => at.some((x) => x.addr === a.addr)).map(([id]) => id);
					return [`${placeName(a, all)}${ids.length > 1 ? ` · ${names(there)}` : ""}`, a.addr];
				}),
		);
		const are = `${names(ids)} ${ids.length === 1 ? "is" : "are"} in ${runs.size} runs now`;
		if (!ask)
			return `Not sent: ${are}, in ${[...runs.keys()].join(" and in ")}. Write from the folder of the run you mean, or in its own Pi.`;
		const addr = runs.get((await ask(`${are}. Which one is this for?`, [...runs.keys()])) ?? "");
		if (!addr) return `Not sent: ${are}, and you did not say which one it is for.`;
		for (const [id, at] of open) {
			const there = at.filter((a) => a.addr === addr);
			if (!there.length) continue;
			said.set(id, there);
			latest.set(id, addr);
		}
	}
}

/** What became of a text for each agent it was for, in words, and those that did not get it. */
export interface Sent {
	notes: string[];
	failed: string[];
}

/**
 * Send a text of the user's to agents of this host or of another computer, from a session that has no
 * run. Each that is up has it in every place that `up` has for it: where it is in the session's folder,
 * unless the caller says.
 */
export async function sendTyped(
	typed: string,
	to: string[],
	o: { registry: Registry; folder: string; up?: Places; env?: NodeJS.ProcessEnv },
): Promise<Sent> {
	const { registry, folder, env = process.env, up = placesFor(to, registry, folder) } = o;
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

	const here = to.filter((id) => !up.get(id)?.some((a) => a.sys));
	if (!here.length) return sent;
	const now = Date.now();
	const event = user.sign(
		postTemplate(
			{ kind: "message", text, to: here, created_at: Math.floor(now / 1000) },
			(x) => up.get(x)?.[0]?.pubkey ?? makeKey(x, env),
			() => undefined,
		),
	);
	const { id, pubkey, created_at, tags, sig } = event;
	const nostr = { id, pubkey, created_at, tags, sig };
	const mail = (ids: string[]) => {
		const left: string[] = [];
		for (const x of ids)
			try {
				deliver(x, { ts: now, from: USER, to: here, kind: "message", text, folder, nostr }, env);
				left.push(x);
			} catch (err) {
				lost([x], plainReason(err));
			}
		if (left.length === 1)
			sent.notes.push(`@${left[0]} is not up now: this waits in its mailbox until it next joins a run.`);
		else if (left.length)
			sent.notes.push(`${names(left)} are not up now: this waits in their mailboxes until they next join a run.`);
	};
	const at = new Map<string, AgentUp[]>();
	for (const a of here.flatMap((x) => up.get(x) ?? [])) at.set(a.addr, [...(at.get(a.addr) ?? []), a]);
	const has = new Set<string>();
	const gone: string[] = [];
	for (const [addr, agents] of at) {
		const ids = agents.map((a) => a.id);
		try {
			await handOver(addr, { event, to: agents.map((a) => a.pubkey) }, user);
			for (const x of ids) has.add(x);
			const [have, its] = ids.length === 1 ? ["has", "its"] : ["have", "their"];
			const a = agents[0]!;
			const board =
				a.folder && a.folder !== folder ? `the board of ${its} run in ${placeName(a)}` : `${its} run's board`;
			sent.notes.push(`${names(ids)} ${have} it on ${board}.`);
		} catch (err) {
			if (noOneUp(err)) gone.push(...ids);
			else lost(ids, plainReason(err));
		}
	}
	// One whose run ended just now, and that has it in no other.
	mail([...new Set([...here.filter((x) => !up.has(x)), ...gone.filter((x) => !has.has(x))])]);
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
