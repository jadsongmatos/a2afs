// A model's reply that stops in the middle: the API sent some of it and then nothing, with the
// connection still open, so no error comes. Pi has one limit for every silence (httpIdleTimeoutMs, 5
// minutes by default), and then it asks again inside the same turn, which can hang again; an API that
// sends empty keep-alive lines never reaches that limit. Meanwhile the turn holds one of the few turn
// slots. The watch here ends such a turn after a limit of its own (policy modelSilenceS), and the turn
// then resumes later, like one that failed on an API error (resume.ts).
import { ENDED, waitText } from "./resume.ts";

/** The parts of a Pi event read here: the same in a member's `pi --mode rpc` and in Pi's extension API. */
interface PiEvent {
	type: string;
	message?: unknown;
	assistantMessageEvent?: unknown;
}

/** The longest wait a timer can take: a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A timer this late tells that this whole process stood still: Pi was suspended, or the computer slept. */
const LATE_MS = 1000;

/**
 * Watches one agent's replies, and ends its turn when one goes silent in the middle.
 *
 * It counts only between two pieces of the same reply. Every other quiet is left alone:
 * - Before the first piece, the request may stand in the API's queue, for minutes. That silence says
 *   nothing about whether the answer will come, and asking again would lose the place in the queue, so
 *   it stays with Pi's own limit. Pi's `message_start` is no piece: it comes with the API's headers.
 * - When the model starts to think, many APIs hide what it thinks: nothing comes until it is done.
 * - Tools, Pi's waits before it tries a failed request again, and compaction all come after the
 *   reply's `message_end`.
 */
export class SilenceWatch {
	private readonly limitS: () => number;
	private readonly end: () => boolean;
	private readonly now: () => number;
	private timer: NodeJS.Timeout | undefined;
	/** When the timer should fire, on the monotonic clock. */
	private due = 0;
	/** Set once the watch has ended the turn: what happened, for `settled`. */
	private silent: string | undefined;

	/**
	 * `limitS` is the longest silence, in seconds (0: no limit). `end` ends the agent's turn; it
	 * returns false when there is no turn of a swarm's to end, and then nothing happens.
	 */
	constructor(limitS: () => number, end: () => boolean, now: () => number = () => performance.now()) {
		this.limitS = limitS;
		this.end = end;
		this.now = now;
	}

	/** Give it every event of the agent's Pi: it picks those it needs. */
	see(e: PiEvent): void {
		if (e.type === "message_update") {
			const piece = (e.assistantMessageEvent as { type?: string } | undefined)?.type;
			if (piece === "thinking_start") this.rest();
			else this.moved();
		} else if (e.type === "message_end" && (e.message as { role?: string } | undefined)?.role === "assistant") {
			this.rest();
		}
	}

	/**
	 * The turn settled, `aborted` or not, or its session is gone. When the watch ended the turn, returns
	 * what happened, to report as the API error the turn never got. Otherwise undefined: the user aborted
	 * it, or it ended by itself.
	 */
	settled(aborted: boolean): string | undefined {
		this.rest();
		const silent = aborted ? this.silent : undefined;
		this.silent = undefined;
		return silent;
	}

	/** The reply moved: its next piece must come within the limit. */
	private moved(): void {
		const limitMs = this.limitMs();
		if (!(limitMs > 0)) return;
		this.due = this.now() + limitMs;
		if (this.timer) this.timer.refresh();
		else this.timer = setTimeout(() => this.quiet(), limitMs).unref();
	}

	private rest(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	private quiet(): void {
		this.timer = undefined;
		// While this process stood still, pieces may have come that it has not read yet: count again.
		if (this.now() - this.due > LATE_MS) {
			this.moved();
			return;
		}
		this.silent = silenceText(this.limitMs());
		if (!this.end()) this.silent = undefined;
	}

	private limitMs(): number {
		return Math.min(this.limitS() * 1000, MAX_TIMER_MS);
	}
}

/** How the text of every silence starts, which tells it from an API's error. */
const STOPPED = "the model stopped answering";

/** A silence of `ms`, where an API error would give its text. */
export const silenceText = (ms: number): string => `${STOPPED} (nothing for ${waitText(ms)} in the middle of a reply)`;

/**
 * The words for why a turn failed, for each place that says it: an API error, a model that went
 * silent, or the end of the member's process.
 */
export interface FailureWords {
	/** In the agent's row while the turn waits to resume. */
	row: string;
	/** In its row once it is not resumed any more. */
	halted: string;
	/** What failed, after "its". */
	what: string;
	/** What swarmfs does about it, after "swarmfs" and "swarmfs does not". */
	does: [string, string];
	/** One such try, and what makes the next one needed. */
	attempt: string;
	again: string;
	/** Why the agent is still at work, for a refused finish. */
	working: string;
	/** What the resumed turn is told. */
	note: string;
}

const RESUME = {
	does: ["resumes it", "resume it"],
	attempt: "resume",
	again: "it failed again",
} satisfies Partial<FailureWords>;
const START = {
	does: ["starts it again", "start it again"],
	attempt: "start",
	again: "it ended again",
} satisfies Partial<FailureWords>;

export function failureWords(error: string): FailureWords {
	const note = (why: string) =>
		`Your last turn stopped early because ${why}. This resumes it: carry on from where you stopped.`;
	if (error.startsWith(ENDED)) {
		const what = error.replace(/^its /, "");
		return {
			...START,
			row: "process ended",
			halted: `${what}, not started again`,
			what,
			working: error,
			note: `Your ${what} in the middle of your last turn, and swarmfs started it again in the same session. A command that was running then may have stopped half-way, or still be running: check that first, then carry on from where you stopped.`,
		};
	}
	if (error.startsWith(STOPPED))
		return {
			...RESUME,
			row: "model stopped answering",
			halted: "model stopped answering, not resumed",
			what: `turn failed because ${error}`,
			working: error,
			// Some APIs send a tool call only once it is whole, so writing a long file is a long silence too.
			note: `${note(error)} If you were writing a long file, write it in smaller parts.`,
		};
	return {
		...RESUME,
		row: "API error",
		halted: `API error, not resumed: ${error}`,
		what: `turn failed on a model API error (${error})`,
		working: `the model's API cut its turn short, ${error}`,
		note: note(`the model's API failed (${error})`),
	};
}
