import { describe, expect, it } from "vitest";
import { RpcChild, type RpcEvent } from "../src/controller/rpc.ts";

/** Run `script` in a shell as a member's Pi would run, and gather what comes of it. */
function run(script: string, command = "/bin/sh") {
	const events: RpcEvent[] = [];
	const ends: [number | string | null, string, number][] = [];
	const child = new RpcChild({
		command,
		args: ["-c", script],
		cwd: process.cwd(),
		env: process.env,
		onEvent: (e) => events.push(e),
		onExit: (how, stderr) => ends.push([how, stderr.trim(), events.length]),
	});
	child.start();
	return { child, events, ends };
}
const until = async (cond: () => boolean) => {
	for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50));
	expect(cond()).toBe(true);
};

describe("RpcChild", () => {
	it("says how its process ended: its exit code, the signal that ended it, or that it did not start", async () => {
		const code = run("echo 'Error: no' >&2; exit 7");
		const signal = run("kill -9 $$");
		const none = run("", "/nowhere/pi");
		await until(() => [code, signal, none].every((r) => r.ends.length === 1));
		expect(code.ends[0]!.slice(0, 2)).toEqual([7, "Error: no"]);
		expect(signal.ends[0]![0]).toBe("SIGKILL");
		expect(none.ends[0]!.slice(0, 2)).toEqual([null, "spawn /nowhere/pi ENOENT"]);
		await expect(none.child.send({ type: "get_state" })).rejects.toThrow("pi is not running");
	});

	it("drops what is read after its process ended: its end has been dealt with by then", async () => {
		// Something the process started still holds its output, and writes to it later.
		const r = run(`echo '{"type":"first"}'; (sleep 0.5; echo '{"type":"agent_settled"}') & sleep 0.2; exit 1`);
		await until(() => r.ends.length === 1);
		expect(r.events.map((e) => e.type)).toEqual(["first"]);
		await new Promise((done) => setTimeout(done, 700));
		expect(r.events.map((e) => e.type)).toEqual(["first"]);
		expect(r.ends).toHaveLength(1);
	});
});
