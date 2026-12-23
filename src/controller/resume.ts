// Turns the model's API cut short. Pi retries a failed request a few times by itself (about 14 s
// in all); once it gives up, the turn ends with the error. The controller then resumes the turn in
// the same session after growing waits (policy resumeDelaysS), unless waiting cannot fix the error.
// A member whose Pi process ends by itself comes back the same way: after the wait, the controller
// starts the process again in the same session, and its turn goes on.

/** Why an error will not go away by waiting: the API refused the key, or the account has nothing left. */
export type LastingError = "auth" | "quota";

/** Quota, budget or billing exhausted: words providers use for it, in any status. */
const QUOTA =
	/insufficient_quota|exceeded your current quota|quota exceeded|out of budget|billing|credit balance|payment required/i;
/**
 * A limit that frees up soon: the error says when to try again, or counts by the minute. Gemini and
 * others word it like an exhausted quota ("check your plan and billing"), so this decides first.
 */
const SOON = /\b(?:retry|try again) (?:in|after)\b|retryDelay|per[ _-]?min/i;
/** A refused or missing key. Narrow on purpose: a transient error read as lasting stops a member for good. */
const AUTH = /invalid[ _-]?api[ _-]?key|incorrect api key|api key not valid|no api key|unauthori[sz]ed|authentication/i;
/** Statuses that mean "try again later", whatever their text says. */
const TRANSIENT = new Set([408, 409, 425, 429]);

/** The HTTP status an error starts with ("503: {...}", "Error 401 ..."), if any. */
function statusOf(error: string): number | undefined {
	const s = /^\D{0,20}?\b([1-5]\d\d)\b/.exec(error)?.[1];
	return s ? Number(s) : undefined;
}

/**
 * A model API error that waiting will not fix, or undefined when it may go away: a 401 or 403, an
 * invalid or missing key, or an exhausted quota (402, insufficient_quota and the like, even sent
 * as a 429, but not a limit by the minute). Anything else is resumed: a wrong guess then costs a few
 * failed resumes, not a member.
 */
export function lastingError(error: string): LastingError | undefined {
	const status = statusOf(error);
	if (status === 401 || status === 403) return "auth";
	if (status === 402 || (QUOTA.test(error) && !SOON.test(error))) return "quota";
	const transient = status !== undefined && (status >= 500 || TRANSIENT.has(status));
	return !transient && AUTH.test(error) ? "auth" : undefined;
}

/**
 * The error in one short line, for the board and the screen: its status and the API's own message
 * when it sent JSON ("503 Service temporarily unavailable"), else its text without markup.
 */
export function shortError(error: string, max = 100): string {
	const status = statusOf(error);
	const message = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(error)?.[1];
	const text = message ? `${status ?? ""} ${message}` : error.replace(/<[^>]*>/g, " ");
	const line = text.replace(/\s+/g, " ").trim() || "model error";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** How the text of every process that ended by itself starts, which tells it from an API's error. */
export const ENDED = "its process ended";

/**
 * What became of a member's process, where an API error would give its text: how it ended (its exit
 * code, or the signal that ended it), and the error it wrote last, if it wrote one.
 */
export function endedText(how: number | string | null, stderr: string): string {
	const lines = stderr
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	// Node ends what it writes with a stack or its version: the line that starts with the error says more.
	const why = lines.findLast((l) => /^(?:fatal )?\w*error\b/i.test(l)) ?? (how === null ? lines.at(-1) : undefined);
	const text = `${ENDED} (${typeof how === "number" ? `code ${how}` : (how ?? "it did not start")}`;
	return why ? `${text}: ${shortError(why, 97 - text.length)})` : `${text})`;
}

/** A wait in plain words: "30 s", "1 min", "1 min 30 s"; under a second, in ms. */
export function waitText(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s} s`;
	return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
}

/** A wall time as hh:mm:ss, local. */
export function clockTime(ts: number): string {
	const d = new Date(ts);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}
