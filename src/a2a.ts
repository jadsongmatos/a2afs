// The A2A objects the swarm names, with the field names of the A2A 1.0 data model
// (specification/a2a.proto in a2aproject/A2A; JSON uses its lowerCamelCase names and the enum names).
// Inside the swarm they travel as text: an AgentCard is an ndb entry (card.ts) and a message is
// mail-style headers and a body (message.ts). JSON is only for talking A2A to others.

/** The A2A version these shapes follow. */
export const A2A_VERSION = "1.0";

/**
 * An agent's name on this host: the key of its ndb entry (`agent=`), the folder it is served at
 * and the 9P attach name (A2A's `tenant`) that reaches it. Lowercase letters, digits and inner
 * hyphens, at most 32 characters: what a swarm member's id already is, and a DNS label too.
 */
export type AgentId = string;

const AGENT_ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export function isAgentId(s: string): s is AgentId {
	return AGENT_ID.test(s);
}

export function checkAgentId(s: string): AgentId {
	if (!isAgentId(s))
		throw new Error(
			`Bad agent name ${JSON.stringify(s)}: use lowercase letters, digits and inner hyphens, at most 32 characters`,
		);
	return s;
}

export interface AgentInterface {
	/** Where the interface answers. A 9P interface gives a dial string as a URL (see dialToUrl). */
	url: string;
	/** JSONRPC, GRPC and HTTP+JSON are the bindings A2A defines; the swarm's own is 9P2000. */
	protocolBinding: string;
	protocolVersion: string;
	/** Which agent of the server; for 9P, the attach name. */
	tenant?: string;
}

export interface AgentProvider {
	organization: string;
	url: string;
}

export interface AgentCapabilities {
	streaming?: boolean;
	pushNotifications?: boolean;
	extendedAgentCard?: boolean;
}

export interface AgentSkill {
	id: string;
	name: string;
	description: string;
	tags: string[];
	examples?: string[];
	/** Media types the skill takes; without them, the card's defaults. */
	inputModes?: string[];
	outputModes?: string[];
}

export interface AgentCard {
	name: string;
	description: string;
	/** Ordered: the first is preferred. */
	supportedInterfaces: AgentInterface[];
	provider?: AgentProvider;
	version: string;
	documentationUrl?: string;
	capabilities: AgentCapabilities;
	defaultInputModes: string[];
	defaultOutputModes: string[];
	skills: AgentSkill[];
	iconUrl?: string;
	/**
	 * Not A2A's: the agent's Nostr public key (identity.ts), 64 hex digits. Every post the agent
	 * makes is signed with it.
	 */
	pubkey?: string;
}

export type Role = "ROLE_USER" | "ROLE_AGENT";

/** Exactly one of text, raw (base64 in JSON), url or data. */
export interface Part {
	text?: string;
	raw?: string;
	url?: string;
	data?: unknown;
	filename?: string;
	mediaType?: string;
	metadata?: Record<string, unknown>;
}

export interface Message {
	messageId: string;
	role: Role;
	parts: Part[];
	contextId?: string;
	taskId?: string;
	referenceTaskIds?: string[];
	metadata?: Record<string, unknown>;
	extensions?: string[];
}

/**
 * A task's state by its short name, the one files show (`input-required`); toJsonState gives the
 * enum name JSON carries (`TASK_STATE_INPUT_REQUIRED`).
 */
export const TASK_STATES = [
	"submitted",
	"working",
	"input-required",
	"auth-required",
	"completed",
	"canceled",
	"failed",
	"rejected",
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const isTaskState = (s: string): s is TaskState => (TASK_STATES as readonly string[]).includes(s);

/** No more work happens in a task in one of these states. */
export const isTerminal = (s: TaskState): boolean =>
	s === "completed" || s === "canceled" || s === "failed" || s === "rejected";

/** The task waits for its client. */
export const isInterrupted = (s: TaskState): boolean => s === "input-required" || s === "auth-required";

export const toJsonState = (s: TaskState): string => `TASK_STATE_${s.toUpperCase().replace("-", "_")}`;

export function fromJsonState(s: string): TaskState {
	const short = s
		.replace(/^TASK_STATE_/, "")
		.toLowerCase()
		.replace("_", "-");
	if (!isTaskState(short)) throw new Error(`Unknown task state ${s}`);
	return short;
}

export interface TaskStatus {
	state: TaskState;
	message?: Message;
	/** ISO 8601. */
	timestamp?: string;
}

export interface Artifact {
	artifactId: string;
	name?: string;
	description?: string;
	parts: Part[];
	metadata?: Record<string, unknown>;
	extensions?: string[];
}

export interface Task {
	id: string;
	contextId?: string;
	status: TaskStatus;
	artifacts?: Artifact[];
	history?: Message[];
	metadata?: Record<string, unknown>;
}

/** A task as A2A JSON: the same object, with the state's enum name. */
export function taskToJson(task: Task): Record<string, unknown> {
	return { ...task, status: { ...task.status, state: toJsonState(task.status.state) } };
}

/**
 * A Plan 9 dial string as a URL, for an AgentInterface: `unix!/path` is `unix:///path` and
 * `tcp!host!port` is `tcp://host:port`. Anything else is taken to be a URL already.
 */
export function dialToUrl(dial: string): string {
	const [net, addr, port, ...rest] = dial.split("!");
	if (net === "unix" && addr?.startsWith("/") && port === undefined) return `unix://${addr}`;
	if (net === "tcp" && addr && port && !rest.length) return `tcp://${addr.includes(":") ? `[${addr}]` : addr}:${port}`;
	return dial;
}

/** The dial string a URL from dialToUrl came from; other URLs are returned as they are. */
export function urlToDial(url: string): string {
	const unix = /^unix:\/\/(\/.*)$/.exec(url);
	if (unix) return `unix!${unix[1]}`;
	const tcp = /^tcp:\/\/(?:\[([^\]]+)\]|([^:/]+)):(\d+)$/.exec(url);
	if (tcp) return `tcp!${tcp[1] ?? tcp[2]}!${tcp[3]}`;
	return url;
}
