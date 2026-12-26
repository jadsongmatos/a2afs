// What a member says that its commands print (src/printed.ts). A real member is held to it in
// test/controller.test.ts.
import { describe, expect, it } from "vitest";
import { commandsPrinted } from "../src/printed.ts";

describe("a result that names a command which printed nothing", () => {
	const NONE = "(no output)";
	/** What a member ran, as [command, output] pairs, and whether it may then post this. */
	const having = (...calls: [string, string][]) => {
		const printed = commandsPrinted();
		for (const [call, output] of calls) printed.ended(call, output);
		return {
			printed,
			post:
				(text: string, more: { kind?: string; review?: string } = {}) =>
				() =>
					printed.check({ kind: "result", text, ...more }),
		};
	};
	const SILENT: [string, string] = ["python3 roman.py 1994", NONE];
	/** The sign-off of a small model that had seen the right answer in another way. */
	const SIGN_OFF =
		"@coordinator Sign-off: all checks pass. Verified: (1) python3 roman.py 1994 → MCMXCIV, (2) all tests pass";

	it("is refused once, with what its author can do", () => {
		const { post, printed } = having(SILENT, [
			'python3 -c "from roman import to_roman; print(to_roman(1994))"',
			"MCMXCIV",
		]);
		expect(post(SIGN_OFF)).toThrow(
			"Post not sent: `python3 roman.py 1994` printed nothing when you last ran it. If it has to print something, the work fails there, whatever a check of your own printed: if it is yours, fix it, and otherwise post a result with review fault to whoever made it, with the command and what it has to print. If it is right that nothing is printed, post this again.",
		);
		expect(post(SIGN_OFF, { review: "good" })).not.toThrow();
		// To run it again, with nothing printed again, is no news.
		printed.ended(...SILENT);
		expect(post(SIGN_OFF)).not.toThrow();
		// Once it has printed something, it is news.
		printed.ended("python3 roman.py 1994", "MCMXCIV");
		expect(post(SIGN_OFF)).not.toThrow();
		printed.ended(...SILENT);
		expect(post(SIGN_OFF)).toThrow("printed nothing");
	});

	it("is no work for a verifier, which made none of it", () => {
		const printed = commandsPrinted(true);
		printed.ended(...SILENT);
		expect(() => printed.check({ kind: "result", text: SIGN_OFF })).toThrow(
			"whatever a check of your own printed: post a result with review fault to whoever made it, with the command and what it has to print, and leave the fix to them. If it is right",
		);
	});

	it("is told of each of them at once", () => {
		const { post } = having(["python3 roman.py 1994; python3 roman.py IV", NONE]);
		expect(post("`python3 roman.py 1994` prints MCMXCIV and `python3 roman.py IV` prints 4")).toThrow(
			"Post not sent: `python3 roman.py 1994` and `python3 roman.py IV` printed nothing when you last ran them. If they have to print something,",
		);
	});

	it("is taken when it says so itself, or claims nothing of the command", () => {
		const { post } = having(SILENT, ["make", NONE], ["python3 roman.py", NONE]);
		expect(post("@worker-1 python3 roman.py 1994 prints nothing", { review: "fault" })).not.toThrow();
		for (const kind of ["message", "brief", undefined])
			expect(post(SIGN_OFF, { ...(kind ? { kind } : { kind: "" }) })).not.toThrow();
		// Another command, one that only begins alike, a word that is a command too.
		for (const text of [
			"python3 roman.py 19945 works",
			"python3 roman.py 1994.txt works",
			"my-python3 roman.py 1994",
			"it is built with make",
		])
			expect(post(text), text).not.toThrow();
		expect(post("python3 roman.py 1994.")).toThrow("`python3 roman.py 1994` printed nothing");
	});

	it("finds the command however it is written, and the one that is meant", () => {
		for (const [ran, text] of [
			["cd /w && python3  roman.py '1994' 2>&1", "`python3 roman.py 1994` prints MCMXCIV"],
			["PYTHONPATH=. timeout -k 1 20 python3 roman.py 1994", 'python3 roman.py  "1994" is right'],
		] as const)
			expect(having([ran, NONE]).post(text), ran).toThrow("`python3 roman.py 1994` printed nothing");
		// Without an argument it prints nothing, and with one it does: the text names the second.
		const { post } = having(["python3 roman.py", NONE], ["python3 roman.py MCMXCIV", "1994"]);
		expect(post("python3 roman.py MCMXCIV prints 1994")).not.toThrow();
	});

	it("goes only by what a call shows of a command", () => {
		const text = "python3 roman.py 1994 prints MCMXCIV";
		// Into a file or a pipe, and in the background, what it printed is elsewhere.
		for (const ran of [
			"python3 roman.py 1994 > out",
			"python3 roman.py 1994 | grep -q MCM",
			"python3 roman.py 1994 &",
			"(python3 roman.py 1994)",
			"# python3 roman.py 1994",
			"",
		])
			expect(having([ran, NONE]).post(text), ran).not.toThrow();
		// One that failed printed nothing either. Of several, nobody can tell which failed, and the rest may not have run.
		const FAILED = `${NONE}\n\nCommand exited with code 1`;
		expect(having(["python3 roman.py 1994", FAILED]).post(text)).toThrow("printed nothing");
		expect(having(["python3 -m unittest -q && python3 roman.py 1994", FAILED]).post(text)).not.toThrow();
		expect(having(SILENT, ["python3 -m unittest -q && python3 roman.py 1994", FAILED]).post(text)).toThrow(
			"printed nothing",
		);
	});

	it("knows what the call itself said around the command", () => {
		const text = "python3 roman.py 1994 prints MCMXCIV";
		const ran = 'echo "--- roman"; python3 roman.py 1994; echo "exit code: $?"';
		expect(having([ran, "--- roman\nexit code: 0"]).post(text)).toThrow("printed nothing");
		expect(having([ran, "--- roman\nMCMXCIV\nexit code: 0"]).post(text)).not.toThrow();
		expect(having(["python3 roman.py 1994 || echo failed", "failed"]).post(text)).toThrow("printed nothing");
		expect(having(["python3 roman.py 1994 || echo failed", "MCMXCIV"]).post(text)).not.toThrow();
		expect(having(["python3 roman.py 1994; echo", ""]).post(text)).toThrow("printed nothing");
		// Which of several commands printed something, nobody can tell, whatever was known of them before.
		expect(having(SILENT, ["python3 roman.py 1994; python3 -m unittest", "OK"]).post(text)).not.toThrow();
	});

	it("takes silence for good news from those that say only what is wrong, or what they found", () => {
		const quiet = [
			"mkdir -p out",
			"git push -q . HEAD:main",
			"npx tsc --noEmit",
			"python3 -m py_compile roman.py",
			"npm run -s lint",
			"grep -rn TODO src",
			"[ -f roman.py ]",
		];
		expect(having(...quiet.map((c): [string, string] => [c, NONE])).post(quiet.join(", "))).not.toThrow();
	});
});
