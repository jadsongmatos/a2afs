// The watch for a model that goes silent in the middle of a reply: which quiet it ends a turn for,
// which it leaves alone, and what the board, the screen and the agent are told.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastingError, shortError } from "../src/controller/resume.ts";
import { failureWords, SilenceWatch, silenceText } from "../src/controller/silence.ts";

/** Pi's events of one reply, as a member's RPC stream and the extension API send them. */
const start = { type: "message_start", message: { role: "assistant" } };
const piece = (type: string) => ({ type: "message_update", assistantMessageEvent: { type } });
const end = (stopReason = "toolUse") => ({ type: "message_end", message: { role: "assistant", stopReason } });

describe("SilenceWatch", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** A watch with a limit of 60 s (or `limitS`), and how often it ended the turn. */
	function watch(limitS = 60, ends = true) {
		const seen = { ended: 0, limitS };
		const w = new SilenceWatch(
			() => seen.limitS,
			() => {
				seen.ended++;
				return ends;
			},
		);
		return { w, seen, feed: (...events: object[]) => events.forEach((e) => void w.see(e as never)) };
	}
	const pass = (s: number) => vi.advanceTimersByTime(s * 1000);

	it("ends the turn once a reply has sent nothing for the limit, and says for how long", () => {
		const { w, seen, feed } = watch();
		feed(start, piece("text_start"), piece("text_delta"));
		pass(59.9);
		expect(seen.ended).toBe(0);
		pass(0.1);
		expect(seen.ended).toBe(1);
		// Pi ends the reply and settles the turn, both as aborted.
		feed(end("aborted"));
		expect(w.settled(true)).toBe("the model stopped answering (nothing for 1 min in the middle of a reply)");
		// Said once: the next turn that settles as aborted is one the user aborted.
		expect(w.settled(true)).toBeUndefined();
		pass(600);
		expect(seen.ended).toBe(1);
	});

	it("counts from the last piece: a slow reply that moves goes on, whatever it sends", () => {
		const { seen, feed } = watch();
		feed(start);
		for (const type of ["text_delta", "thinking_delta", "toolcall_delta"]) {
			feed(piece(type.replace("delta", "start")));
			for (let i = 0; i < 20; i++) {
				feed(piece(type));
				pass(50);
			}
			feed(piece(type.replace("delta", "end")));
		}
		expect(seen.ended).toBe(0);
		pass(60);
		expect(seen.ended).toBe(1);
	});

	it("does not judge the wait before the first piece, which Pi's message_start does not end", () => {
		const { seen, feed } = watch();
		pass(3600);
		feed(start);
		pass(3600);
		expect(seen.ended).toBe(0);
	});

	it("does not judge a model that thinks without showing it, until something comes again", () => {
		const { seen, feed } = watch();
		feed(start, piece("thinking_start"));
		pass(3600);
		// Text, and then more hidden thinking in the same reply.
		feed(piece("thinking_end"), piece("text_start"), piece("text_delta"), piece("thinking_start"));
		pass(3600);
		expect(seen.ended).toBe(0);
		feed(piece("thinking_delta"));
		pass(60);
		expect(seen.ended).toBe(1);
	});

	it("does not judge what comes after a reply: tools, Pi's own retry waits, compaction", () => {
		const { seen, feed } = watch();
		feed(start, piece("toolcall_start"), piece("toolcall_delta"), piece("toolcall_end"), end());
		feed({ type: "tool_execution_start", toolName: "bash" });
		pass(3600);
		feed(start, piece("text_delta"), end("error"), { type: "auto_retry_start" });
		pass(3600);
		feed(start, piece("text_delta"), end("stop"), { type: "compaction_start" });
		pass(3600);
		expect(seen.ended).toBe(0);
		// Another message's end in the middle of the reply does not end the count.
		feed(start, piece("text_delta"), { type: "message_end", message: { role: "custom" } });
		pass(60);
		expect(seen.ended).toBe(1);
	});

	it("is off with 0, and a limit too long for a timer does not end the turn at once", () => {
		const { seen, feed } = watch(0);
		feed(start, piece("text_delta"));
		pass(1_000_000);
		seen.limitS = 1e9;
		feed(piece("text_delta"));
		pass(1_000_000);
		expect(seen.ended).toBe(0);
	});

	it("reports nothing for a turn that it did not end", () => {
		const { w, seen, feed } = watch();
		// The user aborted it before the limit.
		feed(start, piece("text_delta"));
		pass(30);
		feed(end("aborted"));
		expect(w.settled(true)).toBeUndefined();
		// The turn ended by itself just before the abort reached Pi.
		feed(start, piece("text_delta"));
		pass(60);
		expect(seen.ended).toBe(1);
		feed(end("stop"));
		expect(w.settled(false)).toBeUndefined();
		expect(w.settled(true)).toBeUndefined();
		// The session went away in the middle of a reply.
		feed(start, piece("text_delta"));
		expect(w.settled(false)).toBeUndefined();
		pass(3600);
		expect(seen.ended).toBe(1);
	});

	it("reports nothing when there was no turn of a swarm's to end", () => {
		const { w, seen, feed } = watch(60, false);
		feed(start, piece("text_delta"));
		pass(60);
		expect(seen.ended).toBe(1);
		expect(w.settled(true)).toBeUndefined();
	});

	it("starts over when its process stood still, since pieces may wait unread", () => {
		let now = 0;
		let ended = 0;
		const w = new SilenceWatch(
			() => 60,
			() => ++ended > 0,
			() => now,
		);
		w.see(start);
		w.see(piece("text_delta"));
		// Pi was suspended (ctrl+z) for an hour: the timer fires as soon as it goes on.
		now += 3_600_000;
		pass(60);
		expect(ended).toBe(0);
		now += 60_000;
		pass(60);
		expect(ended).toBe(1);
	});
});

describe("the words for a failed turn", () => {
	const silent = silenceText(240_000);

	it("say that the model stopped answering and for how long, never that the API failed", () => {
		expect(silent).toBe("the model stopped answering (nothing for 4 min in the middle of a reply)");
		expect(failureWords(silent)).toEqual({
			row: "model stopped answering",
			halted: "model stopped answering, not resumed",
			what: `turn failed because ${silent}`,
			does: ["resumes it", "resume it"],
			attempt: "resume",
			again: "it failed again",
			working: silent,
			note: `Your last turn stopped early because ${silent}. This resumes it: carry on from where you stopped. If you were writing a long file, write it in smaller parts.`,
		});
	});

	it("give an API error by its text", () => {
		expect(failureWords("503 Overloaded")).toEqual({
			row: "API error",
			halted: "API error, not resumed: 503 Overloaded",
			what: "turn failed on a model API error (503 Overloaded)",
			does: ["resumes it", "resume it"],
			attempt: "resume",
			again: "it failed again",
			working: "the model's API cut its turn short, 503 Overloaded",
			note: "Your last turn stopped early because the model's API failed (503 Overloaded). This resumes it: carry on from where you stopped.",
		});
	});

	it("say that a process ended, and tell the member what to check first", () => {
		expect(failureWords("its process ended (SIGKILL)")).toEqual({
			row: "process ended",
			halted: "process ended (SIGKILL), not started again",
			what: "process ended (SIGKILL)",
			does: ["starts it again", "start it again"],
			attempt: "start",
			again: "it ended again",
			working: "its process ended (SIGKILL)",
			note: "Your process ended (SIGKILL) in the middle of your last turn, and swarmfs started it again in the same session. A command that was running then may have stopped half-way, or still be running: check that first, then carry on from where you stopped.",
		});
	});

	it("a silence passes through the resume path whole, as something waiting can fix", () => {
		for (const ms of [240_000, 401_000, 402]) {
			expect(shortError(silenceText(ms))).toBe(silenceText(ms));
			expect(lastingError(silenceText(ms))).toBeUndefined();
		}
	});
});
