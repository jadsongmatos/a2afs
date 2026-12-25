// What the user types in their own Pi while a swarm runs, in real Pi (RPC mode) with the extension:
// a text that names an agent first goes to that agent alone, and any other to the session's own model.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { BoardEntry } from "../src/types.ts";
import { until as soon } from "./helpers/run.ts";
import { type Script, StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

const members = [
	{ id: "worker-1", role: "worker", brief: "Write reader.py" },
	{ id: "verifier", role: "verifier", brief: "Check it" },
];
/**
 * Both members read the board and park. A question typed to worker-1 it answers to the user, whether
 * that wakes it or comes when it is about to park, in the same turn.
 */
const script: Script = (r) => {
	if (r.member === "coordinator") {
		if (r.lastUser.includes("Plan a swarm") && r.step === 0)
			return { tool: "swarm_plan", args: { id: "typing", goal: "Add reader.py", members } };
		return { text: "ok" };
	}
	if (r.step === 0) return { tool: "read_board" };
	const asked = JSON.stringify(r.messages.slice(-2)).includes("which encoding");
	if (r.member === "worker-1" && asked) return { tool: "post_message", args: { text: "@user utf-8, always" } };
	return { tool: "swarm_wait" };
};

describe("what the user types while a swarm runs, in real Pi", () => {
	it("goes to the agent it names first and to no one else; what names none goes to the session's own", async () => {
		const stub = new StubModel(script);
		const url = await stub.start();
		const home = mkdtempSync(join(tmpdir(), "swarm-typing-home-"));
		const cwd = mkdtempSync(join(tmpdir(), "swarm-typing-repo-"));
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync(
			"git",
			["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "i", "--allow-empty"],
			{
				cwd,
			},
		);
		writeFileSync(join(cwd, "notes.md"), "NOTES-MARK\n");
		const flags = ["--mode", "rpc", "--no-session", "--no-extensions", "-e", resolve("src/index.ts")];
		const model = ["--provider", "huggingface", "--model", "Qwen/Qwen3.8-27B:wafer"];
		const child = spawn(process.execPath, [CLI, ...flags, ...model], {
			cwd,
			env: { PATH: process.env.PATH, ...stubAgentEnv(home, url) },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let settled = 0;
		let shown = "";
		let buf = "";
		const say = (o: object) => child.stdin.write(`${JSON.stringify(o)}\n`);
		child.stdout.on("data", (d) => {
			buf += d;
			const lines = buf.split("\n");
			buf = lines.pop()!;
			for (const line of lines) {
				const rec = JSON.parse(line);
				if (rec.type === "agent_settled") settled++;
				if (rec.type === "message_end" && rec.message?.customType === "swarm") shown += rec.message.content;
				if (rec.type === "extension_ui_request" && rec.method === "select")
					say({ type: "extension_ui_response", id: rec.id, value: rec.options[0] });
			}
		});
		const type = (message: string) => say({ type: "prompt", message });
		const of = (id: string) => stub.requests.filter((r) => r.member === id);
		const runs = join(cwd, ".pi", "swarms");
		const board = (): BoardEntry[] => {
			const files = existsSync(runs) ? readdirSync(runs).map((run) => join(runs, run, "board.jsonl")) : [];
			const file = files.find((f) => existsSync(f));
			return file
				? readFileSync(file, "utf8")
						.trimEnd()
						.split("\n")
						.map((l) => JSON.parse(l))
				: [];
		};
		const byUser = () => board().filter((e) => e.from === "user");
		const until = async (check: () => unknown, what: string) => {
			for (let i = 0; i < 4 && !check(); i++) await soon(check, what).catch(() => {});
			expect(check(), what).toBeTruthy();
		};
		try {
			type("/swarm Add reader.py");
			await until(
				() => settled === 1 && of("worker-1").length >= 2 && of("verifier").length >= 2,
				"both members parked",
			);
			const before = { coordinator: of("coordinator").length, verifier: of("verifier").length };

			type("@worker-1 which encoding do you read? Tell @verifier too.");
			await until(() => shown.includes("utf-8, always"), "worker-1's answer in the session");
			expect(byUser()).toMatchObject([
				{ to: ["worker-1"], text: "@worker-1 which encoding do you read? Tell @verifier too." },
			]);
			expect(byUser()[0]).not.toHaveProperty("wake");
			// Neither the session's own model nor the agent named later in the text had a turn for it.
			expect({ coordinator: of("coordinator").length, verifier: of("verifier").length }).toEqual(before);

			// The answer is in the user's mailbox, and no longer news once the user goes on.
			const mail = join(home, ".pi", "agent", "mail", "user");
			expect(readdirSync(join(mail, "new"))).toHaveLength(1);
			const posts = board().length;
			type("and what does @worker-1 do with a BOM?");
			await until(() => of("coordinator").length > before.coordinator && settled === 2, "the session's own turn");
			expect(of("coordinator").at(-1)!.lastUser).toContain("what does @worker-1 do with a BOM?");
			expect(board()).toHaveLength(posts);
			expect(readdirSync(join(mail, "new"))).toEqual([]);
			expect(readFileSync(join(mail, "cur", readdirSync(join(mail, "cur"))[0]!), "utf8")).toMatch(
				/^Date: .*\nFrom: worker-1\nTo: user\nKind: message\nFolder: .*\n\n@user utf-8, always\n$/s,
			);
			expect({ verifier: of("verifier").length }).toEqual({ verifier: before.verifier });

			// @all is one post, and a turn for each: the members and the session's own agent.
			const everyone = ["coordinator", "worker-1", "verifier"];
			type("@all the spec is final");
			const has = (id: string) => JSON.stringify(of(id).at(-1)!.messages).includes("the spec is final");
			await until(() => everyone.every(has), "a turn with the text for everyone");
			expect(byUser().slice(1)).toMatchObject([{ to: everyone, text: "@all the spec is final" }]);
		} finally {
			child.stdin.end();
			child.kill("SIGTERM");
			await new Promise((r) => (child.exitCode === null ? child.once("exit", r) : r(0)));
			await stub.stop();
			for (const dir of [home, cwd]) rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);
});
