// A scripted OpenAI-compatible chat endpoint for tests. Pi's `huggingface` provider is pointed
// at it through models.json, so swarm members run real Pi turns with no paid calls.
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type Call = { tool: string; args?: Record<string, unknown> };

/**
 * A failed request, as a model's API fails one: an HTTP error status with an OpenAI-style JSON
 * error (`fail`), or the connection cut before any reply (`cut`).
 */
export type Failure = { fail: number; message?: string } | { cut: true };

/**
 * One part of a reply sent in pieces (`stream`): some text, some of the model's thinking, a tool call,
 * a pause of so many ms, `hang` (nothing more comes, with the connection open), or `cut` (the
 * connection drops there).
 */
export type Part = { text: string } | { thinking: string } | Call | number | "hang" | "cut";

/**
 * A reply: text, one tool call, several in one batch (Pi runs a batch's calls together), a failure, or
 * `stream`: the headers at once, then each part in turn, as a model's API sends an answer.
 */
export type Step = ({ text: string } | Call | { batch: Call[] } | { stream: Part[] } | Failure) & {
	/** Hold the reply this long, to keep a turn in flight. */
	delayMs?: number;
	/** Hold it until this settles, as an API's queue would. */
	after?: Promise<unknown>;
};

interface ChatMessage {
	role: string;
	content?: unknown;
}

export interface StubRequest {
	/** The system prompt, and the tools offered with their descriptions. */
	system: string;
	tools: { name: string; description: string }[];
	member: string;
	/** Index of this turn for the member: user messages seen so far, minus one. */
	turn: number;
	/** Tool results since the turn's prompt. */
	step: number;
	/** Model replies since the turn's prompt (a batch of tool calls is one). */
	round: number;
	lastUser: string;
	messages: ChatMessage[];
}

export type Script = (req: StubRequest) => Step;

/** Where the files are that a member was sent copies of, the latest of each author, as its messages say it. */
export const copiesSent = (r: StubRequest): Record<string, string> =>
	Object.fromEntries(
		[
			...JSON.stringify(r.messages).matchAll(
				/sends you a copy of its files: (\/[^\s"\\)]*\/copies\/([\w-]+)\/[0-9a-f]{12})/g,
			),
		].map(([, dir, by]) => [by!, dir!]),
	);

const textOf = (c: unknown): string =>
	typeof c === "string" ? c : Array.isArray(c) ? c.map((p: { text?: string }) => p.text ?? "").join("") : "";

export class StubModel {
	private server: Server | undefined;
	readonly requests: StubRequest[] = [];
	url = "";

	constructor(private script: Script) {}

	async start(): Promise<string> {
		this.server = createServer((req, res) => {
			let body = "";
			req.on("data", (d) => {
				body += d;
			});
			req.on("end", () => {
				const json = JSON.parse(body || "{}") as {
					messages?: ChatMessage[];
					model?: string;
					tools?: { function?: { name?: string; description?: string } }[];
				};
				const messages = json.messages ?? [];
				const system = messages
					.filter((m) => m.role === "system" || m.role === "developer")
					.map((m) => textOf(m.content))
					.join("\n");
				const member = /You are @([\w-]+)/.exec(system)?.[1] ?? "coordinator";
				const users = messages.map((m, i) => ({ m, i })).filter((x) => x.m.role === "user");
				const lastUserIdx = users.at(-1)?.i ?? 0;
				const step = messages.slice(lastUserIdx).filter((m) => m.role === "tool").length;
				const round = messages.slice(lastUserIdx).filter((m) => m.role === "assistant").length;
				const r: StubRequest = {
					system,
					tools: (json.tools ?? []).map((t) => ({
						name: t.function?.name ?? "",
						description: t.function?.description ?? "",
					})),
					member,
					turn: Math.max(0, users.length - 1),
					step,
					round,
					lastUser: textOf(users.at(-1)?.m.content),
					messages,
				};
				this.requests.push(r);
				const reply = this.script(r);
				void (reply.after ?? Promise.resolve()).then(() =>
					setTimeout(() => void this.send(res, json.model, reply), reply.delayMs ?? 0),
				);
			});
		});
		await new Promise<void>((r) => this.server?.listen(0, "127.0.0.1", () => r()));
		const port = (this.server.address() as AddressInfo).port;
		this.url = `http://127.0.0.1:${port}/v1`;
		return this.url;
	}

	private async send(res: import("node:http").ServerResponse, model: string | undefined, reply: Step): Promise<void> {
		const json = { model };
		if ("cut" in reply) {
			res.socket?.destroy();
			return;
		}
		if ("fail" in reply) {
			const error = { message: reply.message ?? `stub ${reply.fail}`, type: "stub_error", code: reply.fail };
			res.writeHead(reply.fail, { "content-type": "application/json" });
			res.end(JSON.stringify({ error }));
			return;
		}
		{
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.flushHeaders();
			const chunk = (delta: unknown, finish: string | null = null) =>
				res.write(
					`data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: json.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
				);
			const toolCalls = (calls: Call[]) =>
				calls.map((c, index) => ({
					index,
					id: `call_${this.requests.length}_${index}`,
					type: "function",
					function: { name: c.tool, arguments: JSON.stringify(c.args ?? {}) },
				}));
			if ("stream" in reply) {
				let finish = "stop";
				for (const part of reply.stream) {
					if (part === "hang" || res.destroyed) return;
					if (part === "cut") {
						res.socket?.destroy();
						return;
					}
					if (typeof part === "number") await new Promise((r) => setTimeout(r, part));
					else if ("tool" in part) {
						chunk({ tool_calls: toolCalls([part]) });
						finish = "tool_calls";
					} else chunk("text" in part ? { content: part.text } : { reasoning_content: part.thinking });
				}
				chunk({}, finish);
			} else if ("tool" in reply || "batch" in reply) {
				chunk({ role: "assistant", tool_calls: toolCalls("batch" in reply ? reply.batch : [reply]) });
				chunk({}, "tool_calls");
			} else {
				chunk({ role: "assistant", content: reply.text });
				chunk({}, "stop");
			}
			res.write(
				`data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: json.model, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 } } })}\n\n`,
			);
			res.end("data: [DONE]\n\n");
		}
	}

	count(member: string): number {
		return this.requests.filter((r) => r.member === member).length;
	}

	async stop(): Promise<void> {
		await new Promise<void>((r) => {
			if (!this.server) return r();
			this.server.close(() => r());
			// A reply that hangs would keep its connection, and the server, open.
			this.server.closeAllConnections();
		});
	}
}

/** Write a Pi agent dir whose `huggingface` provider points at the stub. Returns env for Pi. */
export function stubAgentEnv(home: string, url: string): Record<string, string> {
	const dir = `${home}/.pi/agent`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		`${dir}/models.json`,
		JSON.stringify({
			providers: {
				huggingface: {
					baseUrl: url,
					models: [
						{
							id: "Qwen/Qwen3.8-27B:wafer",
							name: "Qwen/Qwen3.8-27B:wafer",
							reasoning: false,
							input: ["text"],
							contextWindow: 262144,
							maxTokens: 32768,
							cost: { input: 0.06, output: 1.96, cacheRead: 0.03, cacheWrite: 0.12 },
						},
					],
				},
			},
		}),
	);
	return { HOME: home, PI_CODING_AGENT_DIR: dir, HF_TOKEN: "stub-token", PI_OFFLINE: "1" };
}
