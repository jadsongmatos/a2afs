// Work that the user just asks for, with no /swarm, in real Pi with the extension: the session's agent
// plans a swarm for it, and does the work itself only when the user says so.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Script, StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const FLAGS = [
	...["--no-session", "--no-extensions", "-e", resolve("src/index.ts")],
	...["--provider", "huggingface", "--model", "Qwen/Qwen3.8-27B:wafer"],
];
const members = [{ id: "worker-1", role: "worker", brief: "Write reader.py" }];

// The session's agent begins as many models do: it writes the file at once. Told that this is a swarm's
// work, it plans one.
const script: Script = (r) => {
	if (r.member === "worker-1") {
		const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
		const land = `echo 'x = 1' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${branch} && echo landed`;
		return r.step === 0 ? { tool: "bash", args: { command: land } } : { tool: "swarm_wait" };
	}
	const file = /^Add (\w+\.py)$/.exec(r.lastUser)?.[1];
	if (!file) return { text: "ok" };
	const here = JSON.stringify(r.messages).includes("wants this work done in this session");
	if (r.step === 0 || (r.step === 2 && here)) return { tool: "write", args: { path: file, content: "x = 1\n" } };
	if (r.step === 1 && r.tools.some((t) => t.name === "swarm_plan"))
		return { tool: "swarm_plan", args: { id: file.slice(0, -3), goal: r.lastUser, members } };
	return { text: "ok" };
};

const stub = new StubModel(script);
let home: string;
let cwd: string;
let env: Record<string, string>;

beforeAll(async () => {
	const url = await stub.start();
	home = mkdtempSync(join(tmpdir(), "swarm-always-home-"));
	cwd = mkdtempSync(join(tmpdir(), "swarm-always-repo-"));
	env = { PATH: process.env.PATH!, ...stubAgentEnv(home, url) };
	execFileSync("git", ["init", "-q"], { cwd });
	for (const [k, v] of [
		["user.name", "t"],
		["user.email", "t@example.com"],
	])
		execFileSync("git", ["config", k!, v!], { cwd });
	execFileSync("git", ["commit", "-qm", "init", "--allow-empty"], { cwd });
});
afterAll(async () => {
	await stub.stop();
	for (const dir of [home, cwd]) rmSync(dir, { recursive: true, force: true });
});

/** Pi, open in the folder over RPC. `answers`: what the user chooses in each dialog, by its first words. */
function openPi(answers: string[], more: string[] = []) {
	const child = spawn(process.execPath, [CLI, "--mode", "rpc", ...FLAGS, ...more], {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const say = (o: object) => child.stdin.write(`${JSON.stringify(o)}\n`);
	const asked: { title: string; options: string[] }[] = [];
	const refused: string[] = [];
	let settled = 0;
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
			if (rec.type === "agent_settled") settled++;
			if (rec.type === "tool_execution_end" && rec.toolName === "write" && rec.isError)
				refused.push(rec.result.content[0].text);
			if (rec.method === "select") {
				asked.push({ title: rec.title, options: rec.options });
				const value = rec.options.find((o: string) => o.startsWith(answers[asked.length - 1]!));
				say({ type: "extension_ui_response", id: rec.id, value });
			}
		}
	});
	return {
		asked,
		refused,
		settled: () => settled,
		type: (message: string) => say({ type: "prompt", message }),
		until: async (what: string, done: () => boolean) => {
			for (const end = Date.now() + 80_000; !done(); ) {
				if (Date.now() > end || child.exitCode !== null)
					throw new Error(
						`${what} did not come; ${err.slice(-900)}; ${JSON.stringify(stub.requests.map((r) => [r.member, r.step, r.lastUser.slice(0, 60)]))}`,
					);
				await new Promise((r) => setTimeout(r, 50));
			}
		},
		close: async () => {
			child.stdin.end();
			child.kill("SIGTERM");
			await new Promise((r) => (child.exitCode === null ? child.once("exit", r) : r(0)));
		},
	};
}

describe("what the user asks for without /swarm, in real Pi", () => {
	it("is a swarm's work once they start it, their own agent's when they say so, and a question needs neither", async () => {
		const { asked, refused, settled, type, until, close } = openPi(["Start", "Do it in this session"]);
		const runs = join(cwd, ".pi", "swarms");
		const results = () =>
			(existsSync(runs) ? readdirSync(runs) : [])
				.map((r) => join(runs, r, "results.json"))
				.filter((f) => existsSync(f));
		try {
			type("What is in this folder?");
			await until("the answer", () => settled() === 1);
			const first = stub.requests[0]!;
			expect(first.system).toContain("The user works with swarms");
			expect(first.system).toContain("You can write to other agents only while a swarm runs.");
			expect(first.tools.map((t) => t.name)).toContain("swarm_plan");
			expect(asked).toEqual([]);

			type("Add reader.py");
			await until("the member's work", () => stub.requests.some((r) => r.member === "worker-1" && r.step === 1));
			expect(refused).toEqual([expect.stringMatching(/^Refused: a swarm does the work on this project's files/)]);
			expect(asked[0]!.title).toBe("Start swarm reader?");
			// The member did it, in a checkout of its own: nothing was written here.
			const branches = execFileSync("git", ["branch", "--list", "swarm/*/main"], { cwd, encoding: "utf8" });
			const show = ["show", `${branches.replace(/[*+\s]/g, "")}:reader.py`];
			expect(execFileSync("git", show, { cwd, encoding: "utf8" })).toBe("x = 1\n");
			expect(existsSync(join(cwd, "reader.py"))).toBe(false);
			await until("the end of the turn", () => settled() === 2);
			type("/swarm stop");
			await until("the end of the run", () => results().length > 0);

			type("Add writer.py");
			await until("the work here", () => existsSync(join(cwd, "writer.py")) && settled() === 3);
			expect(refused).toHaveLength(2);
			expect(asked[1]!.title).toBe("Start swarm writer?");
			expect(asked[1]!.options).toContain("Do it in this session, without a swarm");
			expect(results()).toHaveLength(1);
		} finally {
			await close();
		}
	}, 110_000);

	it("is their own agent's in a Pi that has no tool to plan a swarm", async () => {
		const { asked, refused, settled, type, until, close } = openPi([], ["--tools", "read,write"]);
		try {
			const before = stub.requests.length;
			type("Add plain.py");
			await until("the end of the turn", () => settled() >= 1);
			expect(existsSync(join(cwd, "plain.py"))).toBe(true);
			expect([asked, refused]).toEqual([[], []]);
			const { system, tools } = stub.requests[before]!;
			expect(tools.map((t) => t.name)).toEqual(["read", "write"]);
			expect(system).not.toContain("The user works with swarms");
		} finally {
			await close();
		}
	}, 110_000);
});
