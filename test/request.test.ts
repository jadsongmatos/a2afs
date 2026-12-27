import { describe, expect, it } from "vitest";
import { REQUEST_MAX, requestText, shorten, UserRequest, withBrief } from "../src/request.ts";

describe("what the user asked for, in their own words", () => {
	it("is what they typed, and is over once it was answered", () => {
		const r = new UserRequest();
		expect(r.text).toBeUndefined();
		r.typed("  What does table.py do?\n");
		expect(r.text).toBe("What does table.py do?");
		r.answered("It reads a table.");
		expect(r.text).toBeUndefined();
		r.typed("Write report.py");
		expect(r.text).toBe("Write report.py");
		// A run has it now.
		r.clear();
		expect(r.text).toBeUndefined();
	});

	it("goes on over the agent's own question, with the question and the answer", () => {
		const r = new UserRequest();
		r.typed("Write roman.py");
		r.answered("I looked at the folder.\n\nIt has no tests.\n\nLower case too?\n\nI plan it once you say.");
		r.typed("yes, both");
		expect(r.text).toBe("User: Write roman.py\n\nAgent: Lower case too?\n\nI plan it once you say.\n\nUser: yes, both");
		// Asked twice before the user answers, only the last question counts.
		r.answered("Roman numbers up to what?");
		r.answered("Up to 3999?");
		r.typed("3999");
		expect(r.text).toMatch(/User: yes, both\n\nAgent: Up to 3999\?\n\nUser: 3999$/);
		// A question that is not at the end, or a link with a question mark, asks nothing.
		for (const reply of [
			"Which one?\n\nThe first.\n\nSo I did that.\n\nIt is done.",
			"See https://example.com/?a=b.",
		]) {
			r.answered(reply);
			expect(r.text, reply).toBeUndefined();
			r.typed("Write it");
		}
	});

	it("goes on when the user does not start the plan, which it says, until a run has it", () => {
		const r = new UserRequest();
		r.typed("Write roman.py");
		r.declined();
		r.answered("");
		r.typed("What would worker-2 do?");
		r.answered("It writes the tests.");
		r.typed("ok, go");
		expect(r.text).toBe(
			"User: Write roman.py\n\n(The user did not start the plan that was made of this.)\n\nUser: What would worker-2 do?\n\nUser: ok, go",
		);
		r.clear();
		r.typed("Now the docs");
		r.answered("Done.");
		expect(r.text).toBeUndefined();
	});

	it("has a skill or a prompt template as Pi writes it out, and nothing else of a prompt", () => {
		const r = new UserRequest();
		r.typed("/feature json");
		r.prompt("Add a --json flag to report.py");
		expect(r.text).toBe("Add a --json flag to report.py");
		// The next prompt is another one: the extension's own, say.
		r.prompt("You have not called swarm_plan");
		expect(r.text).toBe("Add a --json flag to report.py");
		r.clear();
		r.typed("Write a.py");
		r.prompt("something else");
		expect(r.text).toBe("Write a.py");
		r.clear();
		// The goal of /swarm <goal> is no template, also when it begins with a path.
		r.typed("/srv/app needs a README", false);
		r.prompt("Plan a swarm for this goal: /srv/app needs a README");
		expect(r.text).toBe("/srv/app needs a README");
	});

	it("says the same thing once, and nothing for an empty text", () => {
		const r = new UserRequest();
		r.typed("  ");
		expect(r.text).toBeUndefined();
		// Such as /swarm <goal>, run again after the model proposed no plan.
		r.typed("Write a.py");
		r.typed("Write a.py");
		expect(r.text).toBe("Write a.py");
		// A process takes no argument with this character in it, and the words go to each member's in one.
		r.clear();
		r.typed("Write\0 b.py");
		expect(r.text).toBe("Write b.py");
	});

	it("keeps the beginning and the end of a long text, and says what is missing", () => {
		const long = `BEGIN ${"x".repeat(REQUEST_MAX)} END`;
		const r = new UserRequest();
		r.typed(long);
		const text = r.text!;
		expect(text).toMatch(/^BEGIN x+\n\n\[… 10 characters are left out here …\]\n\nx+ END$/);
		expect(text.length).toBeLessThan(REQUEST_MAX + 100);
		expect(shorten("short")).toBe("short");
		expect(shorten("x".repeat(REQUEST_MAX))).toHaveLength(REQUEST_MAX);
	});

	it("goes to workers and verifiers, each told what to do with it, and not back to the session's own agent", () => {
		expect(requestText("Write a.py", "worker")).toContain("<user_request>\nWrite a.py\n</user_request>");
		expect(requestText("Write a.py", "worker")).toContain("Your brief says which part of it is yours");
		expect(requestText("Write a.py", "verifier")).toContain("check the work against the user's own words");
		for (const role of ["coordinator", "session", "monitor"] as const) expect(requestText("Write a.py", role)).toBe("");
		expect(requestText(undefined, "worker")).toBe("");
	});

	it("has a brief that the user changed in the plan, which is their word too", () => {
		expect(withBrief("Use tabs", "worker-1", "Use spaces")).toBe(
			"Use tabs\n\n(In the plan, the user then changed the brief of @worker-1 to: Use spaces)",
		);
	});
});
