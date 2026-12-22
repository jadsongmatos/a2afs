// The agents of another computer (src/remote), used as this host's own: two hosts in one process, each
// with an agent folder of its own, connected through 127.0.0.1. test/remote-link.test.ts has the
// connection itself, and test/remote-names.test.ts the hosts file and the names.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeKey } from "../src/identity.ts";
import { Remote } from "../src/remote/service.ts";
import type { BoardEntry } from "../src/types.ts";
import { newHost, type Run, startRun, until } from "./helpers/run.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** The waits of the connections, short. */
const FAST = { tickMs: 20, answerMs: 2000, againMs: 100, quiet: 40, dialMs: 20, dialMostMs: 100 };

type Computer = ReturnType<typeof computer>;

/** A computer: an agent folder, its user's key, and the connections its hosts file says. */
function computer() {
	const h = newHost();
	cleanups.push(() => h.remove());
	const notices: string[] = [];
	const told: BoardEntry[] = [];
	const make = () => {
		const r = new Remote({
			env: h.env,
			notify: (text) => notices.push(text),
			userPost: (e) => told.push(e),
			lookup: async (name) => {
				throw new Error(`no test asks the DNS, such as for ${name}`);
			},
			times: FAST,
		});
		cleanups.push(() => r.stop());
		return r;
	};
	return {
		...h,
		notices,
		told,
		key: makeKey("user", h.env),
		remote: make(),
		/** Another Pi session of the same user. */
		session: make,
		accept: (text: string) => writeFileSync(join(h.dir, "ndb", "hosts"), text, { mode: 0o600 }),
		names: () => h.registry.entries().map((e) => e[0]![0]!.val),
		async run(ids: string[], opts: Parameters<typeof startRun>[2] = {}): Promise<Run> {
			const r = await startRun(h, ids, opts);
			cleanups.push(() => r.end());
			return r;
		},
	};
}

/** Two computers whose users accept each other: `b` listens and offers its agents, and `a` dials it. */
async function connected(a: Computer, b: Computer, offers = { a: "", b: "\toffer=*\n" }): Promise<void> {
	b.accept(`listen=tcp!127.0.0.1!0\n\nsys=home pubkey=${a.key}\n${offers.b}`);
	await b.remote.start();
	a.accept(`sys=lab pubkey=${b.key} addr=${b.remote.listening}\n${offers.a}`);
	await a.remote.start();
}

describe("the agents of an accepted computer", () => {
	it("are found, read and written to as this host's own", async () => {
		const [a, b] = [computer(), computer()];
		const there = await b.run(["coordinator", "tester"], { status: () => "running the tests" });
		await connected(a, b);
		await until(() => a.names().includes("tester"));
		const here = await a.run(["worker-1"]);
		console.log(
			a.registry
				.entries()
				.map((e) => e.map((l) => l.map((p) => `${p.attr}=${p.val}`).join(" ")).join("\n\t"))
				.join("\n"),
		);
		const c = await here.dial();
		console.log(await c.ask("cs", "a2a!tester"));
		console.log(await c.readText("agents/tester/status"));
		const { entry } = await here.member("worker-1").post({ to: ["tester"], text: "please test the parser" });
		const got = await there.postBy("worker-1");
		console.log(got);
		await there.member("tester").post({ to: ["worker-1"], ref: got.seq, text: "it passes" });
		console.log(await here.postBy("tester"), entry.seq);
		console.log(a.notices, b.notices, a.remote.text(), "\n\n", b.remote.text());
	});
});
