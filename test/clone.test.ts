// An agent made as another one is (src/clone.ts), for an agent that works in one project only.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloneAgent, cloneName, cloneText } from "../src/clone.ts";
import { homeOf, loadMemory, loadSoul, mailboxOf, makeHome, remember } from "../src/home.ts";
import { makeKey, publicKeyOf, signerOf } from "../src/identity.ts";
import { agentDir, Registry } from "../src/registry.ts";
import { Names } from "../src/remote/names.ts";
import { type Host, newHost } from "./helpers/run.ts";

let h: Host;
beforeEach(() => {
	h = newHost();
});
afterEach(() => h.remove());

const SITE = "/home/me/site";
const DAY = new Date("2027-01-01T12:00:00Z");
const file = (id: string, name: string) => join(homeOf(id, h.env), name);
/** An agent of this computer, with a SOUL.md if it is given one, and two notes. */
function agent(id: string, soul?: string): void {
	makeHome(id, h.env);
	makeKey(id, h.env);
	if (soul) writeFileSync(file(id, "SOUL.md"), soul);
	remember(id, "The user likes tabs", undefined, h.env, DAY);
	remember(id, "The links are checked by make links", "/home/me/docs", h.env, DAY);
}
const NOTE = (of: string, copies = "its SOUL.md and its notes") =>
	`- 2027-01-01 in ${SITE}: You were made here as a clone of @${of}, with a copy of ${copies}. The notes above are @${of}'s: that work was not yours. You are another agent, with a name and a key of your own.\n`;

describe("a clone of an agent", () => {
	it("starts with what the other is and knows, and is another agent", () => {
		agent("ana", "You are Ana. You write plain HTML.\n");
		writeFileSync(file("ana", "contacts"), "name=bruno\n");
		mkdirSync(mailboxOf("ana", h.env), { recursive: true });
		const before = readFileSync(file("ana", "memory.md"), "utf8");
		const { home } = cloneAgent("ana", "ana-site", SITE, h.env, DAY);
		expect(home).toBe(homeOf("ana-site", h.env));
		expect(loadSoul("ana-site", "worker", h.env)).toMatchObject({
			own: true,
			text: "You are Ana. You write plain HTML.",
		});
		expect(readFileSync(file("ana-site", "memory.md"), "utf8")).toBe(before + NOTE("ana"));
		// Its key is its own, and signs for it. It has met nobody, and has no mail.
		const keys = ["ana", "ana-site"].map((id) => publicKeyOf(id, h.env));
		expect(keys[1]).toMatch(/^[0-9a-f]{64}$/);
		expect(keys[1]).not.toBe(keys[0]);
		expect(signerOf("ana-site", h.env).pubkey).toBe(keys[1]);
		expect(existsSync(file("ana-site", "contacts"))).toBe(false);
		expect(existsSync(mailboxOf("ana-site", h.env))).toBe(false);
		expect(statSync(home).mode & 0o777).toBe(0o700);

		// From then on, what one notes or is changed into is not the other's.
		expect(readFileSync(file("ana", "memory.md"), "utf8")).toBe(before);
		remember("ana-site", "The page is in index.html", SITE, h.env, DAY);
		writeFileSync(file("ana-site", "SOUL.md"), "You are Ana of the site.\n");
		expect(readFileSync(file("ana", "memory.md"), "utf8")).toBe(before);
		expect(loadSoul("ana", "worker", h.env).text).toBe("You are Ana. You write plain HTML.");
	});

	it("has no SOUL.md when the other has none, and a copy where the other's is a link", () => {
		agent("worker-1");
		cloneAgent("worker-1", "worker-1-site", SITE, h.env, DAY);
		expect(loadSoul("worker-1-site", "worker", h.env).own).toBe(false);
		expect(loadMemory("worker-1-site", h.env)!.text.split("\n")).toHaveLength(3);
		expect(`${loadMemory("worker-1-site", h.env)!.text}\n`).toContain(NOTE("worker-1", "its notes"));
		// An agent that kept no note yet has none to give.
		makeHome("verifier", h.env);
		const { text } = cloneText(["verifier"], SITE, h.env);
		expect(text).toMatch(
			/^Made @verifier-site, a clone of @verifier\. It is another agent from now on\. Like @verifier, it has no/,
		);
		expect(loadMemory("verifier-site", h.env)!.text).toMatch(
			/^- \S+ in \/home\/me\/site: You were made here as a clone of @verifier\. You are another agent, with a name and a key of your own\.$/,
		);

		const kept = join(h.dir, "ana-soul.md");
		writeFileSync(kept, "You are Ana.\n");
		agent("ana");
		symlinkSync(kept, file("ana", "SOUL.md"));
		cloneAgent("ana", "ana-site", SITE, h.env, DAY);
		writeFileSync(file("ana-site", "SOUL.md"), "You are Ana of the site.\n");
		expect(readFileSync(kept, "utf8")).toBe("You are Ana.\n");
	});

	it("is called after the agent and the folder, unless the user gives it a name", () => {
		expect(cloneName("ana", "/home/me/My Site")).toBe("ana-my-site");
		expect(cloneName("worker-1", "/")).toBe("worker-1");
		expect(cloneName("worker-1", `/home/me/${"x".repeat(40)}`)).toBe(`worker-1-${"x".repeat(23)}`);
		agent("ana");
		expect(cloneText(["@Ana"], SITE, h.env)).toMatchObject({
			type: "info",
			text: expect.stringMatching(/^Made @ana-site, a clone of @ana, with a copy of its notes\. /),
		});
		expect(cloneText(["ana", "@bia"], SITE, h.env).text).toMatch(
			/^Made @bia, a clone of @ana, with a copy of its notes\. /,
		);
		expect(existsSync(homeOf("bia", h.env))).toBe(true);
	});

	it("is not made of what is no agent here, or under a name that is taken, and leaves nothing then", async () => {
		agent("ana");
		agent("bruno");
		for (const id of ["coordinator", "user", "default"]) {
			makeHome(id, h.env);
			makeKey(id, h.env);
		}
		// An agent of another computer, which has a name here.
		const names = Names.forHost(Registry.forAgentDir(agentDir(h.env)), h.env);
		names.nameOf("lab", "tester", "ab".repeat(32));
		const said = (...words: string[]) => cloneText(words, SITE, h.env);
		const no = (why: string) => ({ type: "warning", text: `No clone was made: ${why}.` });
		expect(said()).toMatchObject({
			type: "info",
			text: expect.stringMatching(/^Usage: \/swarm clone <agent> \[<new name>\]/),
		});
		expect(said("nobody")).toEqual(no("there is no agent @nobody on this computer, which has @ana, @bruno"));
		expect(said("coordinator")).toEqual(no("there is no agent @coordinator on this computer, which has @ana, @bruno"));
		expect(said("../ana")).toEqual(no("there is no agent @../ana on this computer, which has @ana, @bruno"));
		expect(said("default")).toEqual(
			no("each folder has a default agent of its own already, and this one's is in .pi/agents/default/"),
		);
		expect(said("tester")).toEqual(
			no("@tester is an agent of another computer, lab, and its SOUL.md and notes are there"),
		);
		expect(said("ana", "bruno")).toEqual(no("there is an agent @bruno on this computer already"));
		expect(said("ana", "ana")).toEqual(no("there is an agent @ana on this computer already"));
		expect(said("ana", "user")).toEqual(no("@user is a name that swarmfs uses itself"));
		expect(said("ana", "all")).toEqual(no("@all is a name that swarmfs uses itself"));
		expect(said("ana", "tester")).toEqual(no("@tester is an agent of another computer, lab"));
		expect(said("ana", "my_ana")).toEqual(
			no('"my_ana" is no agent\'s name, which has only lowercase letters, digits and inner hyphens, 32 at most'),
		);
		// The name that it would have had is taken: the user says another.
		said("ana");
		expect(said("ana")).toEqual(
			no("there is an agent @ana-site on this computer already. Give the clone a name: /swarm clone ana <new name>"),
		);

		// Its notes cannot be read: there is half a clone at no time.
		rmSync(file("bruno", "memory.md"));
		mkdirSync(file("bruno", "memory.md"));
		expect(said("bruno").type).toBe("warning");
		expect(existsSync(homeOf("bruno-site", h.env))).toBe(false);
	});

	it("can be cloned in turn, and knows whose both works were", () => {
		agent("ana");
		cloneAgent("ana", "ana-site", SITE, h.env, DAY);
		cloneAgent("ana-site", "ana-shop", SITE, h.env, DAY);
		const notes = readFileSync(file("ana-shop", "memory.md"), "utf8");
		expect(notes.endsWith(`${NOTE("ana", "its notes")}${NOTE("ana-site", "its notes")}`)).toBe(true);
	});
});
