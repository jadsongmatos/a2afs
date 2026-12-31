// A member that says the same thing over and over (src/repeats.ts). Real members are held to it in
// test/controller.test.ts.
import { describe, expect, it } from "vitest";
import { repeats } from "../src/repeats.ts";

describe("what a member says over and over", () => {
	const REFUSED = /^Post not sent: #\d+ and #\d+ say the same, and you have done nothing since\./;
	const member = () => {
		const said = repeats();
		let seq = 0;
		return {
			said,
			posts: (post: Parameters<typeof said.check>[0]) => {
				said.check(post);
				said.sent(post, ++seq);
				return seq;
			},
		};
	};

	it("is refused the third time in a row, also when it is numbered", () => {
		const { posts, said } = member();
		// As a small model did, once every few seconds, for as long as its run went on.
		posts({ text: "The table is in" });
		posts({ text: "PLACEHOLDER" });
		posts({ text: "PLACEHOLDER2" });
		for (const text of ["PLACEHOLDER3", " PLACEHOLDER\n"])
			expect(() => posts({ text }), text).toThrow(
				"Post not sent: #2 and #3 say the same, and you have done nothing since. Say what is new, or go on with your work. With nothing left to do, call swarm_wait.",
			);
		// Anything new may be said, and then that again.
		expect(posts({ text: "The report is in" })).toBe(4);
		expect([posts({ text: "PLACEHOLDER3" }), posts({ text: "PLACEHOLDER4" })]).toEqual([5, 6]);
		expect(() => posts({ text: "PLACEHOLDER5" })).toThrow(REFUSED);
		// Once it has done something else, the same words are news.
		said.did();
		expect(posts({ text: "PLACEHOLDER5" })).toBe(7);
	});

	it("is not what goes to someone else, or says another number to them", () => {
		const { posts } = member();
		const done = { text: "Part 1 is done", to: ["coordinator"] };
		for (const part of [1, 2, 3]) posts({ ...done, text: `Part ${part} is done` });
		for (const part of [1, 2, 3]) posts({ text: `@coordinator part ${part} is done` });
		for (const to of ["worker-1", "worker-2", "worker-3"]) posts({ text: "Here is a copy", to: [to], copy: true });
		for (const more of [{ ref: 4 }, { ref: 5 }, { kind: "result" }, { kind: "result", review: "good" }])
			posts({ ...done, ...more });
		// The order of the fields is the model's, and says nothing.
		posts({ kind: "brief", to: ["worker-1"], text: "Take the docs" });
		posts({ text: "Take  the docs", to: ["worker-1"], kind: "brief" });
		expect(() => posts({ to: ["worker-1"], kind: "brief", text: "Take the docs" })).toThrow(REFUSED);
	});
});
