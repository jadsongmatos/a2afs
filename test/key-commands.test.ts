// The user's commands about keys, /swarm revoke and /swarm new-key (src/keys/session.ts), as a session of
// the user's gives them: what each asks first, and what the answer changes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadContacts, meetTeam } from "../src/contacts.ts";
import { homesHere, makeHome } from "../src/home.ts";
import { makeKey, publicKeyOf } from "../src/identity.ts";
import { giveKey, latestKey } from "../src/keys/changes.ts";
import { onDay, revokedPath } from "../src/keys/revoked.ts";
import { keyCommands } from "../src/keys/session.ts";
import { hostsPath, namesPath } from "../src/remote/hosts.ts";
import type { SwarmPlan, SwarmSnapshot } from "../src/types.ts";
import { type Host, newHost, type Run, startRun } from "./helpers/run.ts";

const K = (c: string) => c.repeat(64);
const NO = "No, leave it as it is";
const TODAY = onDay(new Date().toISOString());

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const f of cleanups.splice(0).reverse()) await f();
});

const agent = (h: Host, id: string): string => {
	makeHome(id, h.env);
	return makeKey(id, h.env);
};

/** A session of the user's on a host with the agent ada, who answers each question with the answer that has `say` in it. */
function session(opts: { hasUI?: boolean; run?: () => SwarmSnapshot | undefined } = {}) {
	const h = newHost();
	cleanups.push(() => h.remove());
	const asked: { question: string; answers: string[] }[] = [];
	const notes: string[] = [];
	const shown: { title: string; text: string }[] = [];
	const looks: string[] = [];
	const s = { say: "Yes", meanwhile: async (): Promise<unknown> => undefined };
	let draw: ((entry: unknown, options: unknown, theme: unknown) => { render(width: number): string[] }) | undefined;
	const theme = { fg: (_: string, t: string) => t, bold: (t: string) => t };
	const own = () => {
		const now = opts.run?.();
		return now && { snapshot: () => now, revoked: { look: () => void looks.push(now.plan.id) } };
	};
	const keys = keyCommands(
		{
			registerEntryRenderer: (_type: string, f: never) => {
				draw = f;
			},
			appendEntry: (type: string, data: { title: string; text: string }) => {
				expect(type).toBe("swarm-keys");
				shown.push(data);
			},
		} as never,
		own,
		h.env,
	);
	const ctx = {
		hasUI: opts.hasUI ?? true,
		ui: {
			notify: (m: string) => notes.push(m),
			select: async (question: string, answers: string[], o: unknown) => {
				expect(o).toEqual({ blockedKind: "permission" });
				asked.push({ question, answers });
				await s.meanwhile();
				return answers.find((a) => a.startsWith(s.say));
			},
		},
	} as never;
	return {
		...h,
		h,
		/** What the user answers from now on, and what else happens while they think. */
		s,
		asked,
		notes,
		shown,
		looks,
		draw: (width: number) => draw!({ data: shown.at(-1) }, {}, theme).render(width),
		revoke: (who = "") => keys.revoke(who, ctx),
		newKey: (who = "") => keys.newKey(who, ctx),
	};
}
const start = async (h: Host, ids: string[]): Promise<Run> => {
	const r = await startRun(h, ids);
	cleanups.push(() => r.end());
	return r;
};

describe("/swarm revoke", () => {
	it("asks first, with what follows, and the first answer changes nothing", async () => {
		const u = session();
		const key = agent(u.h, "ada");
		for (const say of ["No", "nothing: the question was closed"]) {
			u.s.say = say;
			await u.revoke("@ada");
			expect(u.registry.revoked.of(key)).toBeUndefined();
		}
		expect(u.notes).toEqual([]);
		expect(u.asked[0]!.answers).toEqual([NO, "Yes, revoke it"]);
		expect(u.asked[0]!.question).toMatch(
			/^Revoke the key of @ada\?\n\nFrom then on nothing that is signed with it counts/,
		);
		expect(u.asked[0]!.question).toContain("- a run that it is in stops it;");
		expect(u.asked[0]!.question).toContain("If nobody else has its key, /swarm new-key ada alone is enough");

		u.s.say = "Yes";
		await u.revoke("Ada");
		expect(u.registry.revoked.of(key)).toMatchObject({ pubkey: key, name: "ada" });
		expect(u.notes).toEqual([
			"The key of @ada is revoked: nothing that is signed with it counts on this computer. /swarm new-key ada makes a new one.",
		]);
		// Once is enough: it is not asked again.
		await u.revoke("ada");
		expect(u.asked).toHaveLength(3);
		expect(u.notes.at(-1)).toBe(`The key of @ada is revoked already${TODAY}.`);
	});

	it("has this session's own run look at once", async () => {
		const now = { phase: "running", plan: { id: "csv", members: [] } } as unknown as SwarmSnapshot;
		const u = session({ run: () => now });
		agent(u.h, "ada");
		u.s.say = "No";
		await u.revoke("ada");
		expect(u.looks).toEqual([]);
		u.s.say = "Yes";
		await u.revoke("ada");
		expect(u.looks).toEqual(["csv"]);
	});

	it("takes a computer's name, an agent's of another computer, a key that an agent had, and a key alone", async () => {
		const u = session();
		writeFileSync(hostsPath(u.dir), `sys=lab pubkey=${K("b")}\n\taddr=tcp!lab!5640\n`);
		writeFileSync(namesPath(u.dir), `name=eva agent=eva sys=lab pubkey=${K("e")}\n`);
		const old = agent(u.h, "ada");
		const { pubkey } = giveKey("ada", u.env);

		await u.revoke("lab");
		expect(u.asked.at(-1)!.question).toMatch(/^Revoke the key of the computer lab\?\n\n- the connection with lab ends/);
		expect(u.registry.revoked.of(K("b"))).toMatchObject({ sys: "lab" });

		await u.revoke("eva");
		expect(u.asked.at(-1)!.question).toMatch(/^Revoke the key of @eva\?/);
		expect(u.asked.at(-1)!.question).toMatch(/It is an agent of another computer, whose user can give it a new key\.$/);
		expect(u.notes.at(-1)).not.toContain("new-key");

		// Its old key: what that said of the new one counts no more, and the new one is as good as it was.
		expect(latestKey(old, u.env)).toBe(pubkey);
		await u.revoke(old);
		expect(u.asked.at(-1)!.question).toMatch(/^Revoke a key that @ada had before\?\n\nNo run changes/);
		expect(latestKey(old, u.env)).toBe(old);
		expect(u.registry.revoked.why(pubkey)).toBeUndefined();
		expect(u.notes.at(-1)).toBe(
			"A key that @ada had before is revoked: nothing that is signed with it counts on this computer.",
		);

		await u.revoke(K("c").toUpperCase());
		expect(u.asked.at(-1)!.question).toContain(
			`Revoke this key?\n${K("c")}\nNo agent and no computer known here has it.`,
		);
		expect(u.registry.revoked.of(K("c"))).toMatchObject({ pubkey: K("c") });
	});

	it("says what the user's own key and the coordinator's take with them", async () => {
		const u = session();
		writeFileSync(hostsPath(u.dir), `sys=lab pubkey=${K("b")}\n\taddr=tcp!lab!5640\n`);
		agent(u.h, "user");
		agent(u.h, "coordinator");
		await u.revoke("user");
		expect(u.asked[0]!.question).toBe(
			[
				"Revoke your own key?",
				"",
				"Every run on this computer signs with it, so:",
				"- those that are going end, and none starts. What was done until then stays;",
				"- no other computer is connected, and nobody takes what you write as yours;",
				"- then /swarm new-key user makes a new one.",
				"The computers of others accept it until their users take it out of their hosts files, so tell them at once: lab.",
			].join("\n"),
		);
		expect(u.notes.at(-1)).toMatch(/^Your own key is revoked: .* \/swarm new-key user makes a new one\.$/);
		await u.revoke("coordinator");
		expect(u.asked[1]!.question).toMatch(
			/^Revoke the key of @coordinator\?\n\nEvery run with a coordinator on this computer signs with it, so:\n- those that are going end/,
		);
		expect(u.asked[1]!.question).not.toContain("lab");
		// The agent of the user's own session is in the others.
		agent(u.h, "default");
		await u.revoke("default");
		expect(u.asked[2]!.question).toMatch(
			/^Revoke the key of @default\?\n\nEvery run without a coordinator on this computer signs with it, so:\n- those that are going end/,
		);
	});

	it("shows what is revoked when it is given nobody, and how to take one back", async () => {
		const u = session();
		agent(u.h, "ada");
		await u.revoke();
		expect(u.shown.at(-1)!.text).toMatch(/^No key is revoked on this computer\.\n\nIf someone else may have/);
		await u.revoke("ada");
		await u.revoke();
		const { title, text } = u.shown.at(-1)!;
		expect(title).toContain("revoked keys · ");
		expect(text).toContain(
			`Nothing that is signed with one of these counts on this computer:\n- The key of @ada${TODAY} (${publicKeyOf("ada", u.env)!.slice(0, 8)}…)`,
		);
		expect(text).toContain("To take one back, take its line out of ");
		// It fits the screen, whatever its width.
		expect(u.draw(40).every((l) => l.length <= 40)).toBe(true);
		expect(u.draw(400).join("\n")).toContain("- The key of @ada");

		// Someone's own line may be wrong: that is said here, and what is right in the file counts.
		writeFileSync(revokedPath(u.dir), `pubkey=123\npubkey=${K("d")}\n`);
		await u.revoke();
		expect(u.shown.at(-1)!.text).toContain("To put right:\n- pubkey=123… is not 64 hex digits, so it revokes nothing");
		expect(u.shown.at(-1)!.text).toContain("- This key (dddddddd…)");
	});

	it("revokes nothing for a name that nobody has", async () => {
		const u = session();
		// @all is everyone, and no one's name.
		for (const name of ["adaa", "all"]) await u.revoke(name);
		expect(u.asked).toEqual([]);
		expect(u.notes).toEqual(
			["adaa", "all"].map(
				(name) =>
					`Nothing is revoked: no agent and no computer here is called ${name}. It takes an agent's name, that of a computer in your hosts file, or a key of 64 hex digits.`,
			),
		);
		expect(existsSync(revokedPath(u.dir))).toBe(false);
	});
});

describe("/swarm new-key", () => {
	it("asks first, and the agents that know the agent still do", async () => {
		const u = session();
		const old = agent(u.h, "ada");
		agent(u.h, "bob");
		meetTeam("bob", "run-1", new Map([["ada", old]]), u.env);
		u.s.say = "No";
		await u.newKey("ada");
		expect(publicKeyOf("ada", u.env)).toBe(old);
		expect(u.asked[0]!.answers).toEqual([NO, "Yes, make a new key"]);
		expect(u.asked[0]!.question).toMatch(
			/^Give @ada a new key\?\n\nThe old key signs that the new one is its agent's too/,
		);
		expect(u.asked[0]!.question).toContain("revoke it first: /swarm revoke ada.");

		u.s.say = "Yes";
		await u.newKey("@Ada");
		const pubkey = publicKeyOf("ada", u.env)!;
		expect(pubkey).not.toBe(old);
		expect(u.notes).toEqual(["@ada has a new key. The agents that knew it know it still."]);
		expect(loadContacts("bob", u.env)).toMatchObject([{ name: "ada", pubkey, runs: 1 }]);
	});

	it("vouches for nothing once the old key is revoked, and says so", async () => {
		const u = session();
		const old = agent(u.h, "ada");
		await u.revoke("ada");
		await u.newKey("ada");
		expect(u.asked[1]!.question).toContain(
			`The old one was revoked${TODAY}, so nothing shows the others that the new one is of the same agent: they will not know it.`,
		);
		expect(u.notes.at(-1)).toBe("@ada has a new key.");
		const pubkey = publicKeyOf("ada", u.env)!;
		expect(latestKey(old, u.env)).toBe(old);
		expect(u.registry.revoked.why(pubkey)).toBeUndefined();
	});

	it("shows the user what to send to those who accept this computer, whose key is the user's", async () => {
		const u = session();
		const old = agent(u.h, "user");
		await u.newKey("user");
		expect(u.asked[0]!.question).toMatch(
			/^Give yourself a new key\?.*It is this computer's key too, and no other computer accepts a new one by itself\.$/s,
		);
		let pubkey = publicKeyOf("user", u.env)!;
		expect(u.shown.at(-1)).toEqual({
			title: "your new key",
			text: `This computer has a new key: ${pubkey}\n\nYour hosts file has no other computer, so there is nobody to tell.`,
		});
		expect(pubkey).not.toBe(old);

		writeFileSync(hostsPath(u.dir), `sys=lab pubkey=${K("b")}\nsys=attic pubkey=${K("a")}\n`);
		await u.newKey("user");
		expect(u.asked[1]!.question).toContain("lab, attic will not connect until their users change your entry");
		const was = pubkey;
		pubkey = publicKeyOf("user", u.env)!;
		expect(u.shown.at(-1)!.text).toContain("You have lab, attic in yours.");
		expect(u.shown.at(-1)!.text).toContain(
			`In the entry that has\n    pubkey=${was}\nput this in its place:\n    pubkey=${pubkey}`,
		);
	});

	it("waits for the end of a run that knows the agent by its key, one that starts while the user thinks too", async () => {
		const u = session();
		const [r, elsewhere] = [await start(u.h, ["ada", "bob"]), agent(u.h, "eva")];
		await u.newKey("ada");
		await u.newKey("user");
		expect(u.asked).toEqual([]);
		expect(u.notes[0]).toMatch(
			/^@ada is in a run that is going: \S+\. It keeps its key until that run is over, .*: \/swarm revoke ada stops it there at once/,
		);
		expect(u.notes[1]).toMatch(/^Every run on this computer signs with your key, and one is going: \S+\./);
		expect(u.notes[1]).toContain("/swarm revoke user ends the runs at once");
		// A run that eva is not in changes nothing for it, and neither for a coordinator that the run has not.
		agent(u.h, "coordinator");
		await u.newKey("coordinator");
		await u.newKey("eva");
		expect(publicKeyOf("eva", u.env)).not.toBe(elsewhere);
		expect(u.notes.slice(2)).toEqual([
			"@coordinator has a new key. The agents that knew it know it still.",
			"@eva has a new key. The agents that knew it know it still.",
		]);
		const key = publicKeyOf("ada", u.env);
		await r.end();
		u.s.meanwhile = () => start(u.h, ["ada"]);
		await u.newKey("ada");
		expect(u.asked.at(-1)!.question).toMatch(/^Give @ada a new key\?/);
		expect(publicKeyOf("ada", u.env)).toBe(key);
		expect(u.notes.at(-1)).toMatch(/^@ada is in a run that is going/);
	});

	it("waits for this session's own run too, before the registry has it", async () => {
		const plan = { id: "csv", members: [{ id: "coordinator" }, { id: "ada" }] } as unknown as SwarmPlan;
		const u = session({ run: () => ({ phase: "planned", plan }) as unknown as SwarmSnapshot });
		for (const id of ["ada", "coordinator", "user", "eva"]) {
			agent(u.h, id);
			await u.newKey(id);
		}
		expect(u.asked).toHaveLength(1);
		expect(u.asked[0]!.question).toMatch(/^Give @eva a new key\?/);
		expect(u.notes[0]).toContain("@ada is in a run that is going: csv.");
		expect(u.notes[1]).toContain(
			"Every run with a coordinator on this computer signs with the key of @coordinator, and one is going: csv.",
		);
		expect(u.notes[2]).toContain("Every run on this computer signs with your key, and one is going: csv.");
	});

	it("is for the agents of this computer", async () => {
		const u = session();
		writeFileSync(namesPath(u.dir), `name=eva agent=eva sys=lab pubkey=${K("e")}\n`);
		await u.newKey();
		await u.newKey("eva");
		await u.newKey("nobody");
		expect(u.asked).toEqual([]);
		expect(u.notes[0]).toMatch(/^Usage: \/swarm new-key <agent>/);
		expect(u.notes.slice(1)).toEqual([
			"@eva is an agent of another computer: its user gives it a new key there.",
			"There is no key to change: no agent of this computer is called nobody.",
		]);
		// Those that every computer has get a key when it is first needed, and not from here.
		for (const [say, notes] of [
			[u.newKey, "There is no key to change"],
			[u.revoke, "Nothing is revoked"],
		] as const) {
			await say("user");
			await say("monitor");
			expect(u.notes.slice(-2)).toEqual([
				`${notes}: you have no key on this computer yet: it is made when a run first needs it.`,
				`${notes}: @monitor has no key on this computer yet: it is made when a run first needs it.`,
			]);
		}
		expect(homesHere(u.env)).toEqual([]);
	});
});

it("neither does anything without a screen, where any program could give the command", async () => {
	const u = session({ hasUI: false });
	const key = agent(u.h, "ada");
	const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const code = process.exitCode;
	try {
		await u.revoke("ada");
		await u.newKey("ada");
		await u.revoke();
		expect(err.mock.calls.map(([t]) => t)).toEqual(
			["revoke", "new-key", "revoke"].map(
				(c) => `/swarm ${c} needs Pi's screen, where it asks you first: nothing was changed.\n`,
			),
		);
		expect(process.exitCode).toBe(1);
	} finally {
		process.exitCode = code;
		err.mockRestore();
	}
	expect([u.asked, u.notes, u.shown]).toEqual([[], [], []]);
	expect(publicKeyOf("ada", u.env)).toBe(key);
	expect(existsSync(revokedPath(u.dir))).toBe(false);
	expect(readFileSync(join(u.dir, "agents", "ada", "pubkey"), "utf8").trim()).toBe(key);
});
