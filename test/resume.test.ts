// Telling a model API error that waiting can fix from one it cannot, and saying it in short.
import { describe, expect, it } from "vitest";
import { endedText, lastingError, shortError, waitText } from "../src/controller/resume.ts";

// Error texts as Pi reports them (stopReason "error"), from runs against a failing local server.
const json = (status: number, message: string, extra = "") =>
	`${status}: {"message":"${message}","type":"server_error","code":${status}${extra}}`;

describe("lastingError", () => {
	it("does not resume a refused key or an exhausted quota", () => {
		expect(lastingError(json(401, "Invalid API key"))).toBe("auth");
		expect(lastingError(json(403, "Forbidden"))).toBe("auth");
		expect(lastingError("No API key found for the provider")).toBe("auth");
		expect(lastingError(json(402, "Payment required"))).toBe("quota");
		// OpenAI sends an exhausted quota as a 429, which is otherwise a rate limit.
		expect(lastingError(json(429, "You exceeded your current quota", ',"error":"insufficient_quota"'))).toBe("quota");
		expect(lastingError("Your credit balance is too low")).toBe("quota");
	});

	it("resumes the rest: rate limits, server errors, dropped connections", () => {
		for (const error of [
			json(429, "Too many requests"),
			json(503, "Service temporarily unavailable"),
			json(500, "Internal server error"),
			"502 <html><body>502 Bad Gateway</body></html>",
			"terminated: read ECONNRESET",
			"Connection error.: connect ECONNREFUSED 127.0.0.1:37727",
			"Stream ended without finish_reason",
			"Server requested 120s retry delay (max: 60s). 429 Too many requests",
			// A transient status wins over words about keys.
			json(503, "Authentication service unavailable"),
			// Limits by the minute that talk of quota and billing, as Gemini's and OpenAI's do.
			json(429, "You exceeded your current quota, please check your plan and billing details. Please retry in 34.07s."),
			json(429, "Rate limit reached on tokens per min (TPM). Add a payment method at example.com/account/billing"),
			json(429, "Quota exceeded for quota metric 'Requests per minute'"),
		])
			expect(lastingError(error), error).toBeUndefined();
	});
});

describe("shortError", () => {
	it("keeps the status and the API's message, in one short line", () => {
		expect(shortError(json(503, "Service temporarily unavailable"))).toBe("503 Service temporarily unavailable");
		expect(shortError("502 <html><body>502 Bad Gateway</body></html>")).toBe("502 502 Bad Gateway");
		expect(shortError("terminated:\n  read ECONNRESET")).toBe("terminated: read ECONNRESET");
		expect(shortError("x".repeat(300))).toHaveLength(100);
		expect(shortError("")).toBe("model error");
	});
});

describe("endedText", () => {
	it("says how a process ended, with the error it wrote, not the stack or the warnings around it", () => {
		expect(endedText("SIGKILL", "")).toBe("its process ended (SIGKILL)");
		const thrown =
			"file:///x.js:3\n    throw new TypeError('no')\n    ^\n\nTypeError: no\n    at x (y:1)\n\nNode.js v24.1.0\n";
		expect(endedText(1, thrown)).toBe("its process ended (code 1: TypeError: no)");
		expect(endedText("SIGKILL", "(node:1) ExperimentalWarning: SQLite is new\n")).toBe("its process ended (SIGKILL)");
		expect(endedText(null, "\nspawn pi ENOENT")).toBe("its process ended (it did not start: spawn pi ENOENT)");
	});

	it("is one short line, which stays whole on its way to the board", () => {
		const heap = "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory";
		const text = endedText(
			"SIGABRT",
			`<--- Last few GCs --->\n${heap}\n----- Native stack trace -----\n 1: 0xb76db1 node`,
		);
		expect(text).toMatch(/^its process ended \(SIGABRT: FATAL ERROR: Reached heap limit Allocation failed .+…\)$/);
		expect(text).toHaveLength(100);
		expect(shortError(text)).toBe(text);
	});
});

describe("waitText", () => {
	it("says a wait in plain words", () => {
		expect([30_000, 60_000, 120_000, 90_000, 50].map(waitText)).toEqual([
			"30 s",
			"1 min",
			"2 min",
			"1 min 30 s",
			"50 ms",
		]);
	});
});
