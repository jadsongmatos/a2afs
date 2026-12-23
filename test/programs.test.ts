// When Pi closes, nothing else keeps running: what agents' commands left in the background ends too.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Programs, SESSION_MARK } from "../src/programs.ts";
import { type Script, StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

const runs = (pid: number) => {
	try {
		process.kill(pid, 0);
		// One that ended, and that nobody has asked about yet, runs no more.
		return process.platform !== "linux" || !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return false;
	}
};
const until = async (ok: () => boolean, ms = 10_000) => {
	for (const end = Date.now() + ms; !ok(); ) {
		if (Date.now() > end) return false;
		await new Promise((r) => setTimeout(r, 50));
	}
	return true;
};

/** Every pid that a test's programs wrote down, killed after it whatever happened. */
const pids: number[] = [];
afterEach(() => {
	for (const p of pids.splice(0))
		try {
			process.kill(p, "SIGKILL");
		} catch {}
});

/** Runs `command` as an agent's command of the session, or as someone else's; each program in it does `note <name>`. */
async function command(session: string | undefined, script: string, names: string[]): Promise<Record<string, number>> {
	const dir = mkdtempSync(join(tmpdir(), "swarm-programs-"));
	const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dir };
	if (session) env[SESSION_MARK] = session;
	// $1 is the program's name; the pid it writes is the one it goes on with.
	writeFileSync(join(dir, "p"), `echo $$ > ${dir}/$1.part && mv ${dir}/$1.part ${dir}/$1.pid\nshift\nexec "$@"\n`);
	spawn("bash", ["-c", script.replaceAll("RUN", `bash ${dir}/p`)], { env, stdio: "ignore", detached: true });
	const file = (n: string) => join(dir, `${n}.pid`);
	expect(await until(() => names.every((n) => existsSync(file(n))))).toBe(true);
	const out = Object.fromEntries(names.map((n) => [n, Number(readFileSync(file(n), "utf8"))]));
	pids.push(...Object.values(out));
	return out;
}

describe("programs that agents leave running", () => {
	it("ends those of the session, wherever they went, and no one else's", async () => {
		const programs = new Programs();
		programs.watch("ours");
		const ours = await command(
			"ours",
			`RUN back sleep 1000 &
			nohup bash -c 'RUN nohup sleep 1000 & wait' > /dev/null 2>&1 &
			(setsid bash -c 'RUN away sleep 1000' &)
			bash -c 'env -i PATH=$PATH RUN clean sleep 1000 & wait' &`,
			["back", "nohup", "away", "clean"],
		);
		const others = {
			...(await command("another", "RUN session sleep 1000 &", ["session"])),
			...(await command(undefined, `RUN user tail -f /dev/null /dev/${SESSION_MARK}=ours &`, ["user"])),
		};
		expect(Object.values(ours).every(runs)).toBe(true);
		await programs.end();
		expect(Object.entries(ours).filter(([, pid]) => runs(pid))).toEqual([]);
		expect(Object.entries(others).filter(([, pid]) => !runs(pid))).toEqual([]);
	}, 20_000);

	it("asks each to end, and kills one that has not within the grace", async () => {
		const programs = new Programs({ graceTenths: 8 });
		programs.watch("s");
		const dir = mkdtempSync(join(tmpdir(), "swarm-programs-out-"));
		const p = await command(
			"s",
			`RUN polite bash -c 'trap "echo asked > ${dir}/polite; exit" TERM; while :; do sleep 0.05; done' &
			RUN deaf bash -c 'trap "" TERM; echo > ${dir}/deaf; while :; do sleep 0.05; done' &`,
			["polite", "deaf"],
		);
		expect(await until(() => existsSync(join(dir, "deaf")))).toBe(true);
		const t0 = Date.now();
		await programs.end();
		expect(Date.now() - t0).toBeGreaterThan(700);
		expect(readFileSync(join(dir, "polite"), "utf8")).toBe("asked\n");
		expect([runs(p.polite!), runs(p.deaf!)]).toEqual([false, false]);
	}, 20_000);

	it("has nothing to end, or no watch, and says so at once", async () => {
		const programs = new Programs();
		await programs.end();
		programs.watch("idle");
		const t0 = Date.now();
		await programs.end();
		expect(Date.now() - t0).toBeLessThan(1500);
	});
});

// The user's own session and a member each leave programs running, and the member is in the middle of
// a command. Then Pi closes, in good order or not. Each program is a tail with a number of its own.
let number = Math.floor(Math.random() * 1e9);
const program = (n: number) => `tail -f /dev/null /dev/${n}`;
const going = (n: number) => spawnSync("pgrep", ["-f", `^${program(n)}$`]).status === 0;

describe.concurrent("a real Pi with a swarm", () => {
	it.each([
		["its input ends", undefined],
		["it is asked to end", "SIGTERM"],
		["it is killed", "SIGKILL"],
	] as const)(
		"leaves nothing running when %s",
		async (_how, signal) => {
			const dir = mkdtempSync(join(tmpdir(), "swarm-closing-"));
			const cwd = join(dir, "project");
			mkdirSync(cwd);
			const [back, away, now, usersBack, usersAway] = Array.from({ length: 5 }, () => number++) as number[];
			const leave = (a: number, b: number) =>
				`nohup ${program(a)} > /dev/null 2>&1 & (setsid ${program(b)} > /dev/null 2>&1 &)`;
			const script: Script = (r) => {
				if (r.member === "coordinator") {
					if (r.lastUser.includes("Plan a swarm") && r.step === 0)
						return {
							tool: "swarm_plan",
							args: {
								id: "closing",
								goal: "Write a.txt",
								members: [
									{ id: "worker-1", role: "worker", brief: "Write a.txt" },
									{ id: "verifier", role: "verifier", brief: "Check it" },
								],
							},
						};
					if (r.lastUser.includes("leave some") && r.step === 0)
						return { tool: "bash", args: { command: leave(usersBack!, usersAway!) } };
					return { text: "ok" };
				}
				if (r.member === "worker-1" && r.step === 0) return { tool: "bash", args: { command: leave(back!, away!) } };
				if (r.member === "worker-1" && r.step === 1) return { tool: "bash", args: { command: program(now!) } };
				return { tool: "swarm_wait" };
			};
			const stub = new StubModel(script);
			const url = await stub.start();
			const args = ["--mode", "rpc", "--no-session", "--no-extensions", "-e", resolve("src/index.ts")];
			const pi = spawn(
				process.execPath,
				[CLI, ...args, "--provider", "huggingface", "--model", "Qwen/Qwen3.8-27B:wafer"],
				{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(dir, url) }, stdio: ["pipe", "pipe", "ignore"] },
			);
			const say = (o: object) => pi.stdin.write(`${JSON.stringify(o)}\n`);
			let settled = 0;
			let buf = "";
			pi.stdout.on("data", (d) => {
				buf += d;
				for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
					const ev = JSON.parse(buf.slice(0, i));
					buf = buf.slice(i + 1);
					if (ev.type === "agent_settled") settled++;
					if (ev.type === "extension_ui_request" && ev.method === "select")
						say({ type: "extension_ui_response", id: ev.id, value: ev.options[0] });
				}
			});
			const members = [back!, away!, now!];
			const all = [...members, usersBack!, usersAway!];
			try {
				say({ id: "1", type: "prompt", message: "/swarm Write a.txt" });
				await until(() => settled > 0 && members.every(going), 20_000);
				expect(members.filter((n) => !going(n))).toEqual([]);
				say({ id: "2", type: "prompt", message: "leave some" });
				await until(() => all.every(going));
				expect(all.filter((n) => !going(n))).toEqual([]);
				if (signal) pi.kill(signal);
				else pi.stdin.end();
				await until(() => !all.some(going));
				expect(all.filter(going)).toEqual([]);
				expect(await until(() => pi.exitCode !== null || pi.signalCode !== null)).toBe(true);
			} finally {
				pi.kill("SIGKILL");
				for (const n of all) spawnSync("pkill", ["-KILL", "-f", `^${program(n)}$`]);
				await stub.stop();
			}
		},
		60_000,
	);
});
