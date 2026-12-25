// `pi --agent <name>` in real Pi with the extension: the user's own session is that agent, with what it has
// of its own, and takes part in a run as it.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeHome } from "../src/home.ts";
import { publicKeyOf } from "../src/identity.ts";
import type { BoardEntry } from "../src/types.ts";
import { type Script, StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const FLAGS = [
	...["--no-session", "--no-extensions", "-e", resolve("src/index.ts")],
	...["--provider", "huggingface", "--model", "Qwen/Qwen3.8-27B:wafer"],
];

let script: Script = () => ({ text: "ok" });
const stub = new StubModel((r) => script(r));
let home: string;
let cwd: string;
let env: Record<string, string>;
const agents = () => join(home, ".pi", "agent", "agents");

beforeAll(async () => {
	const url = await stub.start();
	home = mkdtempSync(join(tmpdir(), "swarm-as-home-"));
	cwd = mkdtempSync(join(tmpdir(), "swarm-as-repo-"));
	env = { PATH: process.env.PATH!, ...stubAgentEnv(home, url) };
	execFileSync("git", ["init", "-q"], { cwd });
	const as = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
	execFileSync("git", [...as, "commit", "-qm", "init", "--allow-empty"], { cwd });
	for (const [k, v] of [
		["user.name", "t"],
		["user.email", "t@example.com"],
	])
		execFileSync("git", ["config", k!, v!], { cwd });
});
afterAll(async () => {
	await stub.stop();
	for (const dir of [home, cwd]) rmSync(dir, { recursive: true, force: true });
});

/** Run `pi -p` in the folder with a text on its input, as from a pipe: how it ended, and what it wrote. */
async function ask(text: string, ...flags: string[]) {
	const args = [CLI, ...FLAGS, "-p", ...flags];
	const child = spawn(process.execPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
	child.stdin.end(text);
	let out = "";
	let err = "";
	child.stdout.on("data", (d) => {
		out += d;
	});
	child.stderr.on("data", (d) => {
		err += d;
	});
	const code = await new Promise((done) => child.once("close", done));
	return { code, out, err };
}

describe("pi --agent, in real Pi", () => {
	it("gives `pi -p` that agent's SOUL.md, memory and mailbox, and asks no model for an agent that is not there", async () => {
		const own = makeHome("worker-1", env);
		writeFileSync(join(own, "SOUL.md"), "You read every number twice.\n");
		writeFileSync(join(own, "memory.md"), "- The rows start at line 3.\n");
		expect(await ask("@worker-1 the file is now tab-separated")).toMatchObject({ code: 0 });
		expect(stub.requests).toEqual([]);

		const said = await ask("", "--agent", "worker-1", "where do the rows start?");
		expect(said).toMatchObject({ code: 0, err: "" });
		expect(said.out).toContain("ok");
		expect(stub.requests).toHaveLength(1);
		const [r] = stub.requests;
		expect(r!.system).toContain(
			"You are @worker-1, and this is the user's own Pi session, which they opened as you: what the user types without naming an agent is for you.",
		);
		expect(r!.system).toContain("You read every number twice.");
		expect(r!.system).toContain("- The rows start at line 3.");
		expect(r!.system).not.toContain("@coordinator");
		expect(r!.tools.map((t) => t.name)).toContain("remember");
		expect(JSON.stringify(r!.messages)).toContain("the file is now tab-separated");
		expect(JSON.stringify(r!.messages)).toContain("where do the rows start?");
		// The letter is taken: the next session does not have it again.
		const box = join(home, ".pi", "agent", "mail", "worker-1");
		expect([readdirSync(join(box, "new")).length, readdirSync(join(box, "cur")).length]).toEqual([0, 1]);

		// Without the flag it is the folder's default agent, which knows nothing of worker-1's.
		await ask("where do the rows start?");
		expect(stub.requests).toHaveLength(2);
		expect(JSON.stringify(stub.requests[1])).not.toMatch(/number twice|start at line 3|tab-separated/);

		const nobody = await ask("where do the rows start?", "--agent", "nobody");
		expect(nobody).toMatchObject({ code: 1, out: "" });
		expect(nobody.err).toContain(
			"Nothing was asked: there is no agent @nobody on this computer yet, which has @worker-1. Open Pi with its screen to make it: pi --agent nobody",
		);
		expect(stub.requests).toHaveLength(2);
		expect(existsSync(join(agents(), "nobody"))).toBe(false);
	}, 60_000);

	it("makes the agent when the user says so, and has it take part in a run without a coordinator under its own name", async () => {
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(join(home, ".pi", "agent", "swarm.json"), JSON.stringify({ coordinator: false }));
		const members = [{ id: "worker-1", role: "worker", brief: "Write reader.py" }];
		script = (r) => {
			if (r.member === "ana") {
				if (r.lastUser.includes("Plan a swarm") && r.step === 0)
					return { tool: "swarm_plan", args: { id: "as", goal: "Add reader.py", members } };
				if (r.lastUser.includes("Board posts for you (@ana)") && r.step === 0)
					return { tool: "post_message", args: { text: "@worker-1 tabs, please" } };
				return { text: "ok" };
			}
			const seen = JSON.stringify(r.messages);
			if (r.step === 0) return { tool: "read_board" };
			if (!seen.includes("tabs or spaces?")) return { tool: "post_message", args: { text: "@ana tabs or spaces?" } };
			if (!seen.includes("tabs, please")) return { tool: "swarm_wait" };
			if (!seen.includes("reader is in")) {
				const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
				const land = `echo 'x = 1' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${branch} && echo reader is in`;
				return { tool: "bash", args: { command: land } };
			}
			if (!seen.includes("reads the rows")) {
				const task = Number(/Your brief is board post #(\d+)/.exec(r.system)?.[1] ?? 1);
				return { tool: "post_message", args: { text: "reader.py reads the rows.", kind: "result", ref: task } };
			}
			return { tool: "swarm_wait" };
		};
		const from = stub.requests.length;
		const child = spawn(process.execPath, [CLI, "--mode", "rpc", ...FLAGS, "--agent", "ana"], {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const say = (o: object) => child.stdin.write(`${JSON.stringify(o)}\n`);
		const asked: string[] = [];
		const footers: string[] = [];
		let shown = "";
		let err = "";
		child.stderr.on("data", (d) => {
			err += d;
		});
		let buf = "";
		child.stdout.on("data", (d) => {
			buf += d;
			const lines = buf.split("\n");
			buf = lines.pop()!;
			for (const line of lines) {
				const rec = JSON.parse(line);
				if (rec.type === "message_end" && rec.message?.customType === "swarm") shown += `${rec.message.content}\n`;
				if (rec.method === "setStatus" && rec.statusKey === "swarm-agent") footers.push(rec.statusText);
				if (rec.method === "select") {
					asked.push(rec.title);
					say({ type: "extension_ui_response", id: rec.id, value: rec.options[0] });
				}
			}
		});
		const runs = join(cwd, ".pi", "swarms");
		const file = (name: string) =>
			(existsSync(runs) ? readdirSync(runs) : []).map((r) => join(runs, r, name)).find((f) => existsSync(f));
		try {
			say({ type: "prompt", message: "/swarm Add reader.py" });
			for (const end = Date.now() + 80_000; !file("results.json") || !shown.includes("reads the rows"); ) {
				if (Date.now() > end || child.exitCode !== null)
					throw new Error(
						`no end of the run; ${err.slice(-900)}; ${JSON.stringify(stub.requests.slice(from).map((r) => [r.member, r.step]))}`,
					);
				await new Promise((r) => setTimeout(r, 100));
			}
			expect(asked[0]).toMatch(/^There is no agent @ana on this computer yet.*\. Make it\?$/);
			expect(asked[1]).toMatch(/^Start swarm as\?/);
			expect(footers.at(-1)).toContain("@ana");
			// Its folder is as any other agent's, with a key of its own.
			const key = publicKeyOf("ana", env)!;
			expect(readdirSync(join(agents(), "ana"))).toEqual(expect.arrayContaining(["contacts", "key", "pubkey"]));

			const mine = stub.requests.slice(from).filter((r) => r.member === "ana");
			expect(mine[0]!.lastUser).toContain("You are @ana yourself, in this session, so no member may have that id.");
			expect(JSON.stringify(mine.at(-1)!.messages)).toContain(
				"You are @ana on its board, the agent of the user's own session, and the others there are @worker-1 (worker).",
			);
			expect(mine.at(-1)!.lastUser).toContain("@ana tabs or spaces?");
			expect(JSON.parse(readFileSync(file("plan.json")!, "utf8"))).toMatchObject({
				noCoordinator: true,
				session: "ana",
			});
			const posts: BoardEntry[] = readFileSync(file("board.jsonl")!, "utf8")
				.trimEnd()
				.split("\n")
				.map((l) => JSON.parse(l));
			const answer = posts.find((e) => e.from === "ana")!;
			expect(answer).toMatchObject({ to: ["worker-1"], text: "@worker-1 tabs, please", nostr: { pubkey: key } });
			const results = JSON.parse(readFileSync(file("results.json")!, "utf8"));
			expect(results.outcome).toBe("done");
			// Two replies: the turn that worker-1's question started. What the user asked is theirs.
			expect(results.members.ana.costUsd).toBeCloseTo(2 * 0.00025, 9);
		} finally {
			child.stdin.end();
			child.kill("SIGTERM");
			await new Promise((r) => (child.exitCode === null ? child.once("exit", r) : r(0)));
		}
	}, 110_000);
});
